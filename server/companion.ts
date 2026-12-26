// A doc's companion file, <name>.history.html beside it: an HTML page that is
// both the record (shared/companion.ts) and the way to read it (web/viewer/).
// This module finds, reads and writes that file. What goes in it is up to
// comments.ts (threads) and history.ts (edits).
//
// The file can change under the server (a pull, a branch switch), so it's
// re-read whenever its size or modification time isn't the one last seen.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { eventLine, FORMAT, type LogEvent, normalize, parseEvents } from "../shared/companion";
import { repoRootOf } from "./files";
import { VIEWER_CSS, VIEWER_JS, VIEWER_VERSION } from "./viewer";

/** The file can't be used as asked. The message is for the user. */
export class CompanionError extends Error {}

const SUFFIX = ".history.html";

/** PLAN.md -> PLAN.history.html. A .markdown file keeps its ending, so the two can't collide. */
export const companionPath = (doc: string) => doc.replace(/\.md$/i, "") + SUFFIX;

/** The doc a companion file belongs to, whether or not it's still there. */
export function docOf(file: string): string {
  const stem = file.slice(0, -SUFFIX.length);
  if (/\.markdown$/i.test(stem)) return stem;
  return [".md", ".MD", ".Md"].map((x) => stem + x).find((p) => existsSync(p)) ?? `${stem}.md`;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export type Place = {
  root: string;
  /** The doc's path in its repo, with forward slashes */
  path: string;
  /** Its companion file */
  file: string;
  /** Where its comments were kept before companion files */
  json: string;
};

export const SIDECAR_DIR = ".comments";

/** Null for a doc outside a git repo, which has no companion file. */
export function placeOf(doc: string, rootOf = repoRootOf): Place | null {
  const root = rootOf(doc);
  if (!root) return null;
  const rel = relative(real(root), real(doc));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return {
    root,
    path: rel.split(sep).join("/"),
    file: join(root, companionPath(rel)),
    json: join(root, SIDECAR_DIR, `${rel}.json`),
  };
}

/** Changes whenever the file does; "" when it isn't there. */
export function stampOf(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "";
  }
}

export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

type Read = { stamp: string; events: LogEvent[]; bad: string[]; format: number; text: string };

const DATA_OPEN = /<script type="application\/json" data-format="(\d+)">/;
const DATA_END = "\nnull\n]\n</script>\n";
const cache = new Map<string, Read>();

/** The file's data, or null when there's no companion file there. */
export function readCompanion(file: string): Read | null {
  const stamp = stampOf(file);
  const had = cache.get(file);
  if (had && had.stamp === stamp) return had;
  cache.delete(file);
  if (!stamp) return null;
  const text = readFileSync(file, "utf8");
  const open = text.match(DATA_OPEN);
  if (!open) return null;
  const read = { stamp, ...parseEvents(text), format: Number(open[1]), text };
  cache.set(file, read);
  return read;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The style and the script are one line each. When two branches' files carry
// different viewers, a union merge then leaves both, whole, and the page still
// works until the server next writes it.
function page(name: string, lines: string[]): string {
  return `<!DOCTYPE html>
<!-- Live Markdown companion file: comments and changes for the markdown file beside it. To read it, download it and open it in a browser. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(name)}: comments and history</title>
<style data-viewer="${VIEWER_VERSION}">${VIEWER_CSS}</style>
</head>
<body>
<noscript>This page needs JavaScript to show its comments and history.</noscript>
<script type="application/json" data-format="${FORMAT}">
[
${lines.join("\n")}${DATA_END}<script data-viewer="${VIEWER_VERSION}">${VIEWER_JS}</script>
</body>
</html>
`;
}

/** The page around the data, kept as it is when a newer version wrote it. */
function rendered(name: string, was: Read | null, lines: string[]): string {
  const viewers = [...(was?.text ?? "").matchAll(/<s(?:tyle|cript) data-viewer="(\d+)">/g)];
  const newer = viewers.length === 2 && viewers.every((m) => Number(m[1]) > VIEWER_VERSION);
  const open = was?.text.match(DATA_OPEN);
  const end = was?.text.indexOf(DATA_END) ?? -1;
  if (!was || !newer || !open || end < 0) return page(name, lines);
  const start = open.index! + open[0].length;
  return `${was.text.slice(0, start)}\n[\n${lines.join("\n")}${was.text.slice(end)}`;
}

// Git combines two branches' files by itself only when the repo says it may.
function allowUnionMerge(root: string, file: string): void {
  const r = Bun.spawnSync(["git", "check-attr", "merge", "--", relative(root, file)], { cwd: root });
  if (!r.success || r.stdout.toString().trim().endsWith(": union")) return;
  const attrs = join(root, ".gitattributes");
  const had = existsSync(attrs) ? readFileSync(attrs, "utf8") : "";
  appendFileSync(attrs, `${had && !had.endsWith("\n") ? "\n" : ""}*${SUFFIX} merge=union\n`);
}

/**
 * Rewrites a doc's companion file, creating it if needed. `change` gets the
 * events now in it. Nothing is written when they come back the same.
 */
export function updateCompanion(place: Place, change: (events: LogEvent[]) => LogEvent[]): void {
  const { file, root } = place;
  const was = readCompanion(file);
  if (!was && existsSync(file))
    throw new CompanionError(
      `${basename(file)} is there already and isn't a companion file, so it was left alone. Move it to comment on this doc.`,
    );
  if (was && was.format > FORMAT)
    throw new CompanionError(
      `${basename(file)} was written by a newer version of Live Markdown. Update to change it.`,
    );
  const events = change(was?.events ?? []);
  if (was && JSON.stringify(events) === JSON.stringify(was.events)) return;
  writeAtomic(
    file,
    rendered(basename(place.path), was, [...normalize(events).map(eventLine), ...(was?.bad ?? []).map((l) => (l.endsWith(",") ? l : `${l},`))]),
  );
  if (!was) allowUnionMerge(root, file);
}

/** The companion files in a repo, committed or not. */
export function companionsIn(root: string): string[] {
  const r = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `*${SUFFIX}`],
    { cwd: root },
  );
  if (!r.success) return [];
  return [...new Set(r.stdout.toString().split("\0"))]
    .filter(Boolean)
    .map((p) => join(root, p))
    .filter((p) => readCompanion(p) !== null);
}
