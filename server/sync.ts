// Push a file to a linked Notion page or Google Doc.
//
// Before any push, the remote is re-read and compared with what it looked
// like right after our last push. If someone edited it since, the preview
// says so (and shows their changes) before anything is overwritten.
//
// Notion: the Markdown API (Notion-Version 2026-03-11), replace_content.
// Child pages and databases on the page are kept (allow_deleting_content is
// never set). Google Docs: lab/gdocs/doc_markdown.py (Drive import), whose
// dry run reports blockers such as unresolved comments.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncLink, SyncTarget } from "../shared/types";
import { localImageRefs } from "./assets";
import { firstHeading, toNotionMarkdown } from "./notion-md";
import { DATA_DIR, EDITOR_DIR, REPO_ROOT, readJSON, sha1, writeJSON } from "./store";

const SYNC_PATH = join(DATA_DIR, "sync.json");
type SyncFile = Record<string, SyncLink[]>;

export function linksFor(absPath: string): SyncLink[] {
  return readJSON<SyncFile>(SYNC_PATH, {})[absPath] ?? [];
}

function saveLinks(absPath: string, links: SyncLink[]): void {
  const all = readJSON<SyncFile>(SYNC_PATH, {});
  all[absPath] = links;
  writeJSON(SYNC_PATH, all);
}

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

function notionToken(): string | null {
  for (const f of [".env.local", ".env"]) {
    const p = join(EDITOR_DIR, f);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^\s*(NOTION_API_KEY|NOTION_TOKEN)\s*=\s*"?([^"\n]+)"?/);
      if (m) return m[2].trim();
    }
  }
  return process.env.NOTION_API_KEY ?? process.env.NOTION_TOKEN ?? null;
}

async function notion(
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const token = notionToken();
  if (!token)
    throw new Error("No Notion token: add NOTION_API_KEY to .env in the editor's folder");
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": "2026-03-11",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = String(json.message ?? res.statusText);
    if (res.status === 404) {
      throw new Error(
        `Notion can't see this page. Share it with the Kairos lab integration (page ... menu, Connections). (${msg})`,
      );
    }
    throw new Error(`Notion ${res.status}: ${msg}`);
  }
  return json;
}

export function notionPageId(url: string): string | null {
  const m =
    url.replace(/-/g, "").match(/([0-9a-f]{32})(?:[?#].*)?$/i) ??
    url.replace(/-/g, "").match(/([0-9a-f]{32})/i);
  return m ? m[1].toLowerCase() : null;
}

function pageTitle(page: Record<string, unknown>): string {
  const props = (page.properties ?? {}) as Record<
    string,
    { type?: string; title?: { plain_text: string }[] }
  >;
  for (const p of Object.values(props))
    if (p.type === "title") return (p.title ?? []).map((t) => t.plain_text).join("");
  return "Untitled";
}

async function notionRemote(id: string): Promise<string> {
  const r = await notion("GET", `pages/${id}/markdown`);
  return String(r.markdown ?? "");
}

// ---------------------------------------------------------------------------
// Google Docs (via lab/gdocs/doc_markdown.py)
// ---------------------------------------------------------------------------

function gdocId(url: string): string | null {
  return url.match(/\/d\/([\w-]{20,})/)?.[1] ?? (/^[\w-]{20,}$/.test(url) ? url : null);
}

const GDOCS_MISSING = "Google Docs push isn't included in the standalone editor";
const hasGdocsTooling = () => existsSync(join(REPO_ROOT, "lab", "gdocs", "doc_markdown.py"));

async function runDocMarkdown(args: string[]): Promise<{ code: number; out: string }> {
  if (!hasGdocsTooling()) return { code: 1, out: GDOCS_MISSING };
  const proc = Bun.spawn(["uv", "run", "lab/gdocs/doc_markdown.py", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out: (out + (err ? `\n${err}` : "")).trim() };
}

async function gdocMeta(
  id: string,
): Promise<{ name: string; webViewLink: string; mimeType: string }> {
  if (!hasGdocsTooling()) throw new Error(GDOCS_MISSING);
  const code = [
    "import json, sys",
    "sys.path.insert(0, 'lab')",
    "from lib.google_client import GoogleClient",
    "print(json.dumps(GoogleClient().file(sys.argv[1], fields='id,name,webViewLink,mimeType')))",
  ].join("\n");
  const proc = Bun.spawn(["uv", "run", "python", "-c", code, id], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if ((await proc.exited) !== 0)
    throw new Error(`Couldn't read that Google Doc: ${err.trim().split("\n").pop()}`);
  return JSON.parse(out.trim().split("\n").pop()!);
}

async function gdocRemote(id: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "editor-gdoc-"));
  const out = join(dir, "doc.md");
  const r = await runDocMarkdown(["export", id, "--out", out]);
  if (r.code !== 0 || !existsSync(out))
    throw new Error(`Google Doc export failed: ${r.out.split("\n").pop()}`);
  return readFileSync(out, "utf8");
}

function stripFrontmatter(src: string): string {
  return src.replace(/^---\n[\s\S]*?\n---\n+/, "");
}

// ---------------------------------------------------------------------------
// Link / preview / push
// ---------------------------------------------------------------------------

export async function link(absPath: string, target: SyncTarget, url: string): Promise<SyncLink> {
  let entry: SyncLink;
  if (target === "notion") {
    const id = notionPageId(url);
    if (!id) throw new Error("That doesn't look like a Notion page link");
    const page = await notion("GET", `pages/${id}`);
    entry = { target, id, url: String(page.url ?? url), title: pageTitle(page) };
  } else {
    const id = gdocId(url);
    if (!id) throw new Error("That doesn't look like a Google Doc link");
    const meta = await gdocMeta(id);
    if (meta.mimeType !== "application/vnd.google-apps.document")
      throw new Error(`"${meta.name}" isn't a Google Doc`);
    entry = { target, id, url: meta.webViewLink, title: meta.name };
  }
  const links = linksFor(absPath).filter((l) => l.target !== target);
  links.push(entry);
  saveLinks(absPath, links);
  return entry;
}

export function unlink(absPath: string, target: SyncTarget): void {
  saveLinks(
    absPath,
    linksFor(absPath).filter((l) => l.target !== target),
  );
}

export type Preview = {
  link: SyncLink;
  remoteNow: string;
  /** What the remote looked like right after our last push */
  remoteAtLastPush: string | null;
  remoteChanged: boolean;
  outgoing: string;
  /** Google Docs dry-run report (blockers such as unresolved comments) */
  report?: string;
  blocked?: boolean;
};

function linkOf(absPath: string, target: SyncTarget): SyncLink {
  const l = linksFor(absPath).find((x) => x.target === target);
  if (!l) throw new Error(`No ${target === "notion" ? "Notion page" : "Google Doc"} linked yet`);
  return l;
}

export async function preview(absPath: string, target: SyncTarget, text: string): Promise<Preview> {
  const l = linkOf(absPath, target);
  if (target === "notion") {
    const remoteNow = await notionRemote(l.id);
    const at = l.lastPush?.remote ?? null;
    return {
      link: l,
      remoteNow,
      remoteAtLastPush: at,
      remoteChanged: at !== null && at.trim() !== remoteNow.trim(),
      outgoing: toNotionMarkdown(text, l.title),
    };
  }
  const remoteNow = await gdocRemote(l.id);
  const at = l.lastPush?.remote ?? null;
  const outgoing = stripFrontmatter(text);
  const dir = mkdtempSync(join(tmpdir(), "editor-gdoc-"));
  const file = join(dir, "push.md");
  writeFileSync(file, outgoing);
  const dry = await runDocMarkdown(["replace", l.id, file, "--no-backup"]);
  return {
    link: l,
    remoteNow,
    remoteAtLastPush: at,
    remoteChanged: at !== null && at.trim() !== remoteNow.trim(),
    outgoing,
    report: dry.out,
    blocked: dry.code !== 0,
  };
}

export async function push(
  absPath: string,
  target: SyncTarget,
  text: string,
  opts: { force?: boolean; snapshot?: string },
): Promise<SyncLink> {
  const l = linkOf(absPath, target);
  if (target === "notion") {
    // Notion can't fetch a file from this machine, so a local image would
    // arrive broken. Uploading through Notion's file API isn't built yet.
    const images = localImageRefs(text);
    if (images.length) {
      throw new Error(
        `This doc has ${images.length} local image${images.length === 1 ? "" : "s"} (${images.slice(0, 3).join(", ")}), which the Notion push can't upload yet. Add them in Notion by hand.`,
      );
    }
    const outgoing = toNotionMarkdown(text, l.title);
    await notion("PATCH", `pages/${l.id}/markdown`, {
      type: "replace_content",
      replace_content: { new_str: outgoing },
    });
    const remote = await notionRemote(l.id);
    l.lastPush = {
      at: new Date().toISOString(),
      localHash: sha1(text),
      snapshot: opts.snapshot,
      remote,
    };
  } else {
    const dir = mkdtempSync(join(tmpdir(), "editor-gdoc-"));
    const file = join(dir, "push.md");
    writeFileSync(file, stripFrontmatter(text));
    // Back up only when someone else edited the doc since our last push:
    // otherwise its content is exactly our last push, already in history.
    const remoteNow = await gdocRemote(l.id);
    const edited = !l.lastPush || l.lastPush.remote.trim() !== remoteNow.trim();
    const args = [
      "replace",
      l.id,
      file,
      "--live-mode",
      ...(edited ? [] : ["--no-backup"]),
      ...(opts.force ? ["--force"] : []),
    ];
    const r = await runDocMarkdown(args);
    if (r.code !== 0) throw new Error(r.out.split("\n").slice(-4).join("\n"));
    const remote = await gdocRemote(l.id);
    l.lastPush = {
      at: new Date().toISOString(),
      localHash: sha1(text),
      snapshot: opts.snapshot,
      remote,
    };
  }
  const links = linksFor(absPath).map((x) => (x.target === target ? l : x));
  saveLinks(absPath, links);
  return l;
}

export { firstHeading };
