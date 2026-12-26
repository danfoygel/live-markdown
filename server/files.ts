// File access and change detection. The markdown file on disk is the source
// of truth; the server remembers the last content it saw (or wrote) for each
// open file, so any other change is recognized as an external edit (almost
// always Claude).

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { FileInfo } from "../shared/types";
import { DATA_DIR, REPO_ROOT, readJSON, sha1, writeJSON } from "./store";

const ALLOWED = /\.(md|markdown)$/i;

export function resolvePath(input: string): string | null {
  if (!input) return null;
  const expanded = input.startsWith("~/") ? join(process.env.HOME ?? "", input.slice(2)) : input;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(REPO_ROOT, expanded);
  if (!ALLOWED.test(abs)) return null;
  return abs;
}

const repoRoots = new Map<string, string | null>();

export function repoRootOf(absPath: string): string | null {
  const dir = dirname(absPath);
  if (repoRoots.has(dir)) return repoRoots.get(dir)!;
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    cwd: existsSync(dir) ? dir : REPO_ROOT,
  });
  const root = r.success ? r.stdout.toString().trim() : null;
  repoRoots.set(dir, root);
  return root;
}

export function displayPath(absPath: string): string {
  const root = repoRootOf(absPath);
  if (root && resolve(root) === resolve(REPO_ROOT)) return relative(root, absPath);
  if (root) return `${basename(root)}/${relative(root, absPath)}`;
  const home = process.env.HOME ?? "";
  return home && absPath.startsWith(home) ? `~${absPath.slice(home.length)}` : absPath;
}

// The ?path= in an opened file's URL: its display path when that resolves back to
// the file, else the absolute path. A file in another checkout (a worktree under
// .claude/worktrees/, another repo) displays as `<folder>/...`, which resolves
// against the main checkout and names no file.
export function urlPath(absPath: string): string {
  const shown = displayPath(absPath);
  return resolvePath(shown) === absPath ? shown : absPath;
}

export function readInfo(absPath: string): FileInfo {
  const text = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
  return {
    path: absPath,
    display: displayPath(absPath),
    text,
    hash: sha1(text),
    repoRoot: repoRootOf(absPath),
  };
}

// ---------------------------------------------------------------------------
// Watching. Polling the mtime is simpler and more reliable than fs.watch on
// macOS, where editors (and Claude's Edit tool) may replace files by rename.
// ---------------------------------------------------------------------------

type Watched = { hash: string; mtime: number; size: number };
const watched = new Map<string, Watched>();
type ChangeHandler = (path: string, text: string, hash: string) => void;
let onExternalChange: ChangeHandler = () => {};

export function setExternalChangeHandler(fn: ChangeHandler): void {
  onExternalChange = fn;
}

function statOf(p: string): { mtime: number; size: number } {
  try {
    const s = statSync(p);
    return { mtime: s.mtimeMs, size: s.size };
  } catch {
    return { mtime: 0, size: -1 };
  }
}

export function watch(absPath: string, hash: string): void {
  if (!watched.has(absPath)) watched.set(absPath, { hash, ...statOf(absPath) });
}

export function knownHash(absPath: string): string | undefined {
  return watched.get(absPath)?.hash;
}

/**
 * Reports a change on disk now rather than at the next poll, so that what's
 * about to read or write the file doesn't take it in unnoticed.
 */
export function checkNow(p: string): void {
  const w = watched.get(p);
  if (!w) return;
  const s = statOf(p);
  if (s.mtime === w.mtime && s.size === w.size) return;
  w.mtime = s.mtime;
  w.size = s.size;
  if (s.size < 0) return;
  const text = readFileSync(p, "utf8");
  const hash = sha1(text);
  if (hash === w.hash) return;
  w.hash = hash;
  onExternalChange(p, text, hash);
}

setInterval(() => {
  for (const p of watched.keys()) checkNow(p);
}, 250);

/** Writes the editor's version. Returns the new hash, or null on a conflict. */
export function writeIfUnchanged(
  absPath: string,
  text: string,
  baseHash: string,
): { hash: string } | { conflict: FileInfo } {
  const current = readInfo(absPath);
  if (existsSync(absPath) && current.hash !== baseHash) return { conflict: current };
  writeFileSync(absPath, text);
  const hash = sha1(text);
  watched.set(absPath, { hash, ...statOf(absPath) });
  return { hash };
}

// ---------------------------------------------------------------------------
// Recent files and repo listing for the file picker.
// ---------------------------------------------------------------------------

const RECENT_PATH = join(DATA_DIR, "recent.json");

export function touchRecent(absPath: string): void {
  const recent = readJSON<{ path: string; at: string }[]>(RECENT_PATH, []).filter(
    (r) => r.path !== absPath,
  );
  recent.unshift({ path: absPath, at: new Date().toISOString() });
  writeJSON(RECENT_PATH, recent.slice(0, 50));
}

export function recentFiles(): { path: string; display: string; at: string }[] {
  return readJSON<{ path: string; at: string }[]>(RECENT_PATH, [])
    .filter((r) => existsSync(r.path))
    .map((r) => ({ ...r, display: displayPath(r.path) }));
}

export function repoMarkdownFiles(): { path: string; display: string; dirty: boolean }[] {
  const ls = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "*.md", "*.markdown"],
    {
      cwd: REPO_ROOT,
    },
  );
  const st = Bun.spawnSync(["git", "status", "--porcelain", "--", "*.md", "*.markdown"], {
    cwd: REPO_ROOT,
  });
  const dirty = new Set(
    st.stdout
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3).replace(/^"|"$/g, "")),
  );
  return [...new Set(ls.stdout.toString().split("\n").filter(Boolean))].map((rel) => ({
    path: join(REPO_ROOT, rel),
    display: rel,
    dirty: dirty.has(rel),
  }));
}

/** The other markdown files in a file's folder (not its subfolders). */
export function nearFiles(absPath: string): { path: string; display: string }[] {
  const dir = dirname(absPath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => ALLOWED.test(n) && !n.startsWith("."))
    .map((n) => join(dir, n))
    .filter((p) => {
      try {
        return p !== absPath && statSync(p).isFile();
      } catch {
        return false;
      }
    })
    .sort()
    .slice(0, 200)
    .map((p) => ({ path: p, display: displayPath(p) }));
}
