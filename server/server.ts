// Live Markdown server: serves the web app, reads and writes local markdown
// files, keeps local history, stores comments, and relays comments to a
// watching Claude Code session: through the session's inbox socket (inbox.ts),
// or over a WebSocket it opened with the Monitor tool (see
// .claude/skills/editor-watch).
//
// Run: bun run lab/editor/server/server.ts   (http://localhost:3070)
// Local only: binds 127.0.0.1 and rejects cross-origin browser requests.

import type { ServerWebSocket } from "bun";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { Anchor, Author, OrphanedComments, ServerEvent, Thread } from "../shared/types";
import app from "../web/index.html";
import { IMAGE_TYPES, MAX_ASSET_BYTES, resolveAsset, saveAsset } from "./assets";
import * as comments from "./comments";
import { CompanionError, placeOf } from "./companion";
import {
  readInfo,
  recentFiles,
  nearFiles,
  repoMarkdownFiles,
  resolvePath,
  setExternalChangeHandler,
  touchRecent,
  watch,
  writeIfUnchanged,
  displayPath,
  urlPath,
} from "./files";
import { EditNotifier, formatEditsForClaude } from "./edits";
import { diffSize, type EventAbout, EventLog, notice, preview } from "./events";
import { fileCommits, isDirty } from "./git";
import * as history from "./history";
import { originGuard } from "./guard";
import { socketIdentity, Watchers } from "./inbox";
import { anchorForQuote, quotesFrom, renderedText } from "./quoteAnchor";
import { DATA_DIR, EDITOR_DIR, PORT } from "./store";
import { versionText } from "./versions";

// The commands a comment tells Claude to run have to reach this server, so a
// server on another port names it (2026-12-04: a test server on 3071 gave
// commands that would have gone to the one on 3070).
const CLI = `${PORT === 3070 ? "" : `EDITOR_PORT=${PORT} `}bun ${join(EDITOR_DIR, "cli.ts")}`;
const guard = originGuard(PORT);

type WsData = { kind: "editor" } | { kind: "claude"; file: string | null; since: number };
type EditorSocket = ServerWebSocket<{ kind: "editor" }>;
type ClaudeSocket = ServerWebSocket<{ kind: "claude"; file: string | null; since: number }>;
const editors = new Set<EditorSocket>();
const claudes: ClaudeSocket[] = [];
// Sessions that registered their inbox socket instead of holding a Monitor open.
// An inbox message reaches the session labeled as another session's, so it
// opens by saying where it's from.
const watchers = new Watchers(join(DATA_DIR, "watchers.json"), `[Live Markdown at localhost:${PORT}]`);
// Inbox messages show as cards in the session's chat, so they carry one line
// each, and the full text waits here for `cli.ts event` (events.ts).
const events = new EventLog(join(DATA_DIR, "events.json"));

// Whether a session watches this file, by either route.
const watched = (path: string) =>
  claudes.some((c) => !c.data.file || c.data.file === path) || watchers.watching(path).length > 0;

// What the tabs need to say whether their own file is watched: sessions mostly
// watch the files they opened, so one count for every tab would be wrong.
function watchState(): Extract<ServerEvent, { type: "claude" }> {
  const targets = [...claudes.map((c) => c.data.file), ...watchers.all().map((w) => w.file)];
  const files = [...new Set(targets.filter((f): f is string => f !== null))];
  return { type: "claude", all: targets.includes(null), files };
}

// Latest editor context (open file + selection), for `cli.ts context`.
let context: { path: string; display: string; selection: string; at: string } | null = null;

function broadcast(ev: ServerEvent): void {
  const msg = JSON.stringify(ev);
  for (const ws of editors) ws.send(msg);
}

function broadcastThreads(path: string): void {
  broadcast({ type: "threads", path, threads: comments.threadsFor(path) });
}

// The sent and seen marks. Only inbox notices have them: a Monitor gets the
// full text at once, with nothing to say whether Claude read it.
function deliveriesFor(path: string) {
  return events.deliveries(path, watchers.watching(path)[0]?.since);
}

function broadcastDeliveries(path: string): void {
  broadcast({ type: "deliveries", path, deliveries: deliveriesFor(path) });
}

function broadcastThreadsFor(threads: Thread[]): void {
  for (const path of new Set(threads.map((t) => t.path))) broadcastThreads(path);
}

function broadcastClaude(): void {
  broadcast(watchState());
}

// Text for Claude goes to a session watching the file, whichever way it
// watches: one watching that file before one watching all files (the session
// that opened a doc has its context), the most recently attached first within
// each. A session whose inbox has gone is dropped and the next one tried.
// Returns whether anyone received it.
//
// With a `summary`, an inbox gets only that and the command for the full text,
// stored as one event however many sessions are tried. A Monitor still gets
// the full text: its events show in a tool's output, not as chat cards.
async function sendToClaude(
  path: string,
  text: string,
  summary?: string,
  about?: EventAbout,
): Promise<boolean> {
  let eventId: string | undefined;
  const inboxText = () => {
    if (!summary) return text;
    eventId ??= events.add(path, text, about).id;
    return notice(summary, eventId, CLI);
  };
  const targets = [
    ...claudes
      .filter((c) => !c.data.file || c.data.file === path)
      .map((c) => ({
        exact: c.data.file === path,
        since: c.data.since,
        send: async () => (c.send(text), true),
      })),
    ...watchers.watching(path).map((w) => ({
      exact: w.file === path,
      since: w.since,
      send: async () => {
        if (await watchers.send(w, inboxText())) {
          if (eventId) events.sent(eventId);
          broadcastDeliveries(path);
          return true;
        }
        if (watchers.remove(w.socket)) broadcastClaude();
        return false;
      },
    })),
  ].sort((a, b) => Number(b.exact) - Number(a.exact) || b.since - a.since);
  for (const t of targets) if (await t.send()) return true;
  return false;
}

// The thread is marked delivered before the send is awaited, so nothing that
// looks for waiting threads meanwhile (a session registering, a Monitor
// attaching) sends it a second time. It goes back to waiting if nobody got it,
// unless a reply has put it there, and been sent, since.
async function deliver(t: Thread): Promise<boolean> {
  const messages = t.messages.length;
  const display = displayPath(t.path);
  const text = comments.formatForClaude(t, display, CLI);
  const last = t.messages[t.messages.length - 1];
  const pending = t.pendingEdit; // cleared by marking it delivered
  const edited = pending?.only && t.messages.find((m) => m.id === pending.edits.at(-1)?.id);
  const summary = edited
    ? `Edited comment on ${display} (${t.id}): ${preview(edited.body)}`
    : `New ${t.messages.length === 1 ? "comment" : "reply"} on ${display} (${t.id}): ${preview(last.body)}`;
  comments.setState(t.id, "delivered");
  const ok = await sendToClaude(t.path, text, summary, { thread: t.id });
  if (!ok) {
    const now = comments.getThread(t.id);
    if (now?.state === "delivered" && now.messages.length === messages)
      comments.undelivered(t.id, pending);
  }
  return ok;
}

// Waiting threads are all queued before any send is awaited, so a session's
// inbox gets them as one message rather than one every gap.
const deliverAll = (threads: Thread[]) => Promise.all(threads.map(deliver));

// The editor merged an edit made on disk into unsaved typing and kept its own
// version of the blocks both had changed (see mergeBlocks). Tells the Claude
// session watching the file what was dropped, so it doesn't assume its edit
// landed. Returns whether anyone received it.
function deliverDropped(path: string, dropped: string[]): Promise<boolean> {
  const n = dropped.length;
  const blocks = `block${n === 1 ? "" : "s"}`;
  return sendToClaude(
    path,
    [
      `[editor] An edit to ${displayPath(path)} was partly lost: the user was typing in the same ${blocks} when it landed on disk, and the editor kept their version of ${n} ${blocks}.`,
      `If it was yours, re-read the file and reapply it on top of their text. The dropped version of each block:`,
      ...dropped.map((t, k) => `--- dropped block ${k + 1} ---\n${t}\n--- end ---`),
    ].join("\n"),
    `Part of an edit to ${displayPath(path)} was lost (${n} ${blocks} kept as the user typed them)`,
  );
}

// The user's direct edits go to the watching session once they pause typing
// (see edits.ts). The editor asks for them to go as soon as the cursor
// leaves the paragraphs they edited (/api/edits/flush); the quiet timer is a
// fallback for staying put. EDITOR_EDIT_QUIET_MS=0 turns this off.
const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
};
const edits = new EditNotifier({
  quietMs: envMs("EDITOR_EDIT_QUIET_MS", 120_000),
  maxWaitMs: envMs("EDITOR_EDIT_MAX_WAIT_MS", 300_000),
  isWatched: (path) => watched(path),
  send: (path, parts) =>
    sendToClaude(
      path,
      formatEditsForClaude(parts, displayPath(path), path, CLI),
      `The user edited ${displayPath(path)} directly (${diffSize(parts)})`,
      { edit: true },
    ),
});

function pendingThreads(file: string | null): Thread[] {
  return comments.allThreads().filter((t) => t.state === "waiting" && (!file || t.path === file));
}

setExternalChangeHandler((path, text, hash) => {
  edits.otherChanged(path, text);
  const author: Author = watched(path) ? "claude" : "external";
  const snap = history.addSnapshot(
    path,
    text,
    hash,
    author,
    author === "claude" ? "Claude edit" : "Edited outside",
  );
  broadcast({ type: "file", path, text, hash, author, snapshot: snap.id });
  broadcast({ type: "history", path });
});

const json = (data: unknown, status = 200) => Response.json(data, { status });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

async function body<T>(req: Request): Promise<T> {
  return (await req.json()) as T;
}

function pathParam(url: URL): string | null {
  return resolvePath(url.searchParams.get("path") ?? "");
}

function openFile(path: string) {
  const info = readInfo(path);
  watch(path, info.hash);
  edits.seen(path, info.text);
  touchRecent(path);
  try {
    // Renamed in git since its comments were made: they move with it.
    comments.followRename(path);
    comments.absorb(path);
  } catch (e) {
    // The doc opens all the same, with the comments left where they are.
    if (!(e instanceof CompanionError)) throw e;
    console.error(`comments of ${path} not moved: ${e.message}`);
  }
  const last = history.latestSnapshot(path);
  if (!last || last.hash !== info.hash) {
    history.addSnapshot(
      path,
      info.text,
      info.hash,
      last ? "external" : "you",
      last ? "Changed while closed" : "Opened",
      true,
    );
  }
  return info;
}

async function api(req: Request, url: URL): Promise<Response> {
  const denied = guard(req);
  if (denied) return denied;
  const p = url.pathname;
  const method = req.method;

  if (p === "/api/status") {
    if (await watchers.prune()) broadcastClaude();
    return json({
      port: PORT,
      listeners: [
        ...claudes.map((c) => ({ file: c.data.file, since: c.data.since, via: "monitor" })),
        ...watchers.all().map((w) => ({
          file: w.file,
          since: w.since,
          via: "inbox",
          label: w.label,
        })),
      ]
        .sort((a, b) => a.since - b.since)
        .map((l) => ({ ...l, since: new Date(l.since).toISOString() })),
      editors: editors.size,
      pending: pendingThreads(null).length,
    });
  }

  if (p === "/api/files") {
    // `near`: the markdown files beside a file, for "Compare with another file".
    const near = url.searchParams.get("near");
    const beside = near ? resolvePath(near) : null;
    return json({
      recent: recentFiles(),
      repo: repoMarkdownFiles(),
      ...(beside ? { near: nearFiles(beside) } : {}),
    });
  }

  // Images referenced by a doc (GET) and images pasted or dropped into one
  // (POST, raw bytes). See assets.ts.
  if (p === "/api/asset" && method === "GET") {
    const doc = resolvePath(url.searchParams.get("doc") ?? "");
    const file = doc ? resolveAsset(doc, url.searchParams.get("src") ?? "") : null;
    if (!file) return bad("not a local image");
    if (!existsSync(file)) return bad(`no such image: ${file}`, 404);
    return new Response(Bun.file(file), {
      headers: {
        "content-type": IMAGE_TYPES[extname(file).toLowerCase()],
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (p === "/api/asset" && method === "POST") {
    const doc = resolvePath(url.searchParams.get("doc") ?? "");
    if (!doc) return bad("not a markdown path");
    if (Number(req.headers.get("content-length") ?? 0) > MAX_ASSET_BYTES) {
      return bad("Images over 25 MB aren't supported", 413);
    }
    const type = (req.headers.get("content-type") ?? "").split(";")[0].trim();
    const bytes = new Uint8Array(await req.arrayBuffer());
    try {
      return json({ src: saveAsset(doc, url.searchParams.get("name") ?? "image", bytes, type) });
    } catch (e) {
      return bad(e instanceof Error ? e.message : String(e));
    }
  }

  if (p === "/api/file" && method === "GET") {
    const path = pathParam(url);
    if (!path) return bad("not a markdown path");
    // A typo shouldn't silently open (and then create) an empty file.
    if (!existsSync(path)) return bad(`no such file: ${path}`, 404);
    return json(openFile(path));
  }

  if (p === "/api/file/save" && method === "POST") {
    const b = await body<{ path: string; text: string; baseHash: string; label?: string }>(req);
    const path = resolvePath(b.path);
    if (!path) return bad("not a markdown path");
    const r = writeIfUnchanged(path, b.text, b.baseHash);
    if ("conflict" in r) return json({ conflict: r.conflict }, 409);
    const snap = history.addSnapshot(path, b.text, r.hash, "you", b.label);
    edits.userSaved(path, b.text);
    broadcast({ type: "history", path });
    return json({ hash: r.hash, snapshot: snap.id });
  }

  // The user moved on from the paragraphs they edited (or left the editor):
  // their pending edits go to Claude now rather than at the fallback timer.
  if (p === "/api/edits/flush" && method === "POST") {
    const b = await body<{ path: string }>(req);
    const path = resolvePath(String(b.path ?? ""));
    if (!path) return bad("not a markdown path");
    history.settle(path);
    return json({ sent: await edits.flush(path) });
  }

  if (p === "/api/merge/dropped" && method === "POST") {
    const b = await body<{ path: string; dropped: string[] }>(req);
    const path = resolvePath(b.path);
    if (!path) return bad("not a markdown path");
    if (!Array.isArray(b.dropped) || !b.dropped.length) return bad("nothing dropped");
    return json({ delivered: await deliverDropped(path, b.dropped.map(String)) });
  }

  // "How's the doc looking overall?" (⌘⇧O): one message to the session
  // watching the file, answered in its chat. Nothing is stored, so with no
  // session watching nothing waits for one, and the editor says so.
  if (p === "/api/ask" && method === "POST") {
    const b = await body<{ path: string }>(req);
    const path = resolvePath(b.path);
    if (!path) return bad("not a markdown path");
    const text = comments.formatAskForClaude(path, displayPath(path));
    const summary = `The user asked how ${displayPath(path)} is looking overall`;
    return json({ delivered: await sendToClaude(path, text, summary) });
  }

  // "Stop watching" in the editor's Claude popover: ends every watch that
  // covers the file, an all-files one included, since a file can't be left out
  // of one. With no file open (the home screen), only all-files ones. The sessions themselves keep running. An inbox session isn't told:
  // a message would start a turn in it. A Monitor sees its connection close,
  // so it's told why.
  if (p === "/api/claude/stop" && method === "POST") {
    const b = await body<{ path?: string }>(req);
    const path = b.path ? resolvePath(b.path) : null;
    if (b.path && !path) return bad("not a markdown path");
    const monitors = claudes.filter((c) => !c.data.file || c.data.file === path);
    for (const c of monitors) {
      c.send("[editor] The user stopped this watch from the editor. Don't reconnect unless they ask.");
      c.close(1000, "stopped by the user");
    }
    const removed = watchers.removeWatching(path);
    if (removed) broadcastClaude();
    return json({ stopped: removed + monitors.length });
  }

  if (p === "/api/open" && method === "POST") {
    const b = await body<{ path: string; create?: boolean }>(req);
    const path = resolvePath(b.path);
    if (!path) return bad("not a markdown path");
    if (!existsSync(path)) {
      if (!b.create) return bad(`no such file: ${path} (pass --create to start a new one)`, 404);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
    const info = openFile(path);
    return json({
      path,
      companion: history.companionOf(path),
      url: `http://localhost:${PORT}/?path=${encodeURIComponent(urlPath(info.path)).replace(/%2F/g, "/")}`,
    });
  }

  if (p === "/api/history") {
    const path = pathParam(url);
    if (!path) return bad("not a markdown path");
    return json({
      snapshots: history.listSnapshots(path),
      commits: fileCommits(path),
      dirty: isDirty(path),
      beforeLastExternal: history.beforeLastExternal(path)?.id ?? null,
      beforeClaudeRound: history.beforeClaudeRound(path)?.id ?? null,
      companion: history.companionOf(path),
    });
  }

  // Whether the doc's companion file keeps history. The user decides, and a yes
  // counts only from the editor page (browsers always send Origin), since it
  // puts everything typed into git. One given to Claude (cli.ts `history`)
  // shows in the editor for the user to confirm.
  if (p === "/api/companion" && method === "GET") {
    const path = pathParam(url);
    if (!path) return bad("not a markdown path");
    return json({ companion: history.companionOf(path) });
  }

  if (p === "/api/companion" && method === "POST") {
    const b = await body<{ path: string; history: boolean; versions?: boolean }>(req);
    const path = resolvePath(String(b.path ?? ""));
    if (!path || !existsSync(path)) return bad("no such markdown file", 404);
    if (typeof b.history !== "boolean") return bad("history must be true or false");
    const c = history.companionOf(path);
    if (!c) return bad("History in a companion file needs a git repo.");
    if (b.history && !req.headers.get("origin")) {
      history.requestHistory(path);
      broadcast({ type: "history", path });
      return json({ companion: history.companionOf(path) });
    }
    if (b.history && c.versions && typeof b.versions !== "boolean")
      return bad("say whether to add the earlier versions");
    history.setHistory(path, b.history, b.versions);
    broadcastThreads(path);
    broadcast({ type: "history", path });
    return json({ companion: history.companionOf(path) });
  }

  // The user dismissed the yes Claude passed on.
  if (p === "/api/companion/dismiss" && method === "POST") {
    const path = resolvePath(String((await body<{ path: string }>(req)).path ?? ""));
    if (!path) return bad("not a markdown path");
    history.dropRequest(path);
    broadcast({ type: "history", path });
    return json({ ok: true });
  }

  // The companion file as a page. It can come from anyone who can push to the
  // repo, so it's sandboxed: its script can't act as the editor.
  if (p === "/api/companion/page" && method === "GET") {
    const path = pathParam(url);
    const file = path && placeOf(path)?.file;
    if (!file || !existsSync(file)) return bad("no companion file", 404);
    return new Response(Bun.file(file), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "sandbox allow-scripts allow-popups",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (p === "/api/version") {
    const path = pathParam(url);
    const ref = url.searchParams.get("ref") ?? "";
    if (!path) return bad("not a markdown path");
    const r = versionText(path, ref);
    return "error" in r ? bad(r.error, r.status) : json(r);
  }

  if (p === "/api/threads" && method === "GET") {
    const path = pathParam(url);
    if (!path) return bad("not a markdown path");
    return json({ threads: comments.threadsFor(path), deliveries: deliveriesFor(path) });
  }

  // Comments files that lost their doc, for re-attaching when git can't tell
  // where the doc went (a plain move). See CommentStore.followRename.
  if (p === "/api/orphans" && method === "GET") {
    const path = pathParam(url);
    if (!path) return bad("not a markdown path");
    const found = comments.orphans(path);
    const text = found.length ? renderedText(readInfo(path).text) : "";
    const orphans: OrphanedComments[] = found.map((o) => ({
      path: o.path,
      threads: o.threads.length,
      history: o.history,
      matches: o.threads.some((t) => quotesFrom(text, t.anchor)),
    }));
    return json({ orphans });
  }

  if (p === "/api/orphans/attach" && method === "POST") {
    const b = await body<{ path: string; from: string; history?: boolean }>(req);
    const path = resolvePath(String(b.path ?? ""));
    if (!path || !existsSync(path)) return bad("no such markdown file", 404);
    // Taking over a full history starts one here, which the user has to confirm
    // in the editor like any other yes (POST /api/companion).
    if (
      comments.companion(path)?.history === null &&
      comments.orphans(path).some((o) => o.path === b.from && o.history) &&
      !(b.history === true && req.headers.get("origin"))
    )
      return bad(`${b.from} kept its full history: confirm in the editor that this file will too`);
    if (!comments.attach(path, String(b.from ?? "")))
      return bad(`no comments left behind by ${b.from}`, 404);
    // Comments nobody had picked up go to the session watching this file.
    if (watched(path)) await deliverAll(pendingThreads(path));
    broadcastThreads(path);
    broadcast({ type: "history", path });
    return json({ threads: comments.threadsFor(path) });
  }

  if (p === "/api/threads/all") {
    return json({
      threads: comments.allThreads().map((t) => ({ ...t, display: displayPath(t.path) })),
    });
  }

  if (p === "/api/threads" && method === "POST") {
    const b = await body<{ path: string; anchor: Anchor; body: string }>(req);
    const path = resolvePath(b.path);
    if (!path || !b.body?.trim()) return bad("path and body required");
    if (!comments.canComment(path)) return bad(comments.NEEDS_REPO);
    history.settle(path);
    const t = comments.createThread(
      path,
      b.anchor,
      b.body.trim(),
      history.latestSnapshot(path)?.id,
    );
    await deliver(t);
    broadcastThreads(path);
    return json({ thread: comments.getThread(t.id) });
  }

  // The full text behind a one-line inbox notice (cli.ts `event`).
  const eventMatch = p.match(/^\/api\/events\/(ev_\w+)$/);
  if (eventMatch && method === "GET") {
    const ev = events.get(eventMatch[1]);
    if (ev && events.seen(ev.id)) broadcastDeliveries(ev.path);
    return ev ? json(ev) : bad(`no event ${eventMatch[1]} (only the latest 200 are kept)`, 404);
  }

  // Claude starts a thread (cli.ts `comment`), anchored to a quote from the
  // file. Nothing is delivered: it waits on the user, and their reply reaches
  // Claude like any reply. Not for browsers, like /api/claude/watch.
  if (p === "/api/threads/claude" && method === "POST") {
    if (req.headers.get("origin")) return bad("not for browsers", 403);
    const b = await body<{ path: string; quote: string; body: string }>(req);
    const path = resolvePath(String(b.path ?? ""));
    if (!path) return bad("not a markdown path");
    if (!existsSync(path)) return bad(`no such file: ${path}`, 404);
    if (!String(b.body ?? "").trim()) return bad("comment body required");
    if (!comments.canComment(path)) return bad(comments.NEEDS_REPO);
    const r = anchorForQuote(readInfo(path).text, String(b.quote ?? ""));
    if ("error" in r) return bad(r.error);
    history.settle(path);
    const t = comments.createThread(
      path,
      r.anchor,
      String(b.body).trim(),
      history.latestSnapshot(path)?.id,
      "claude",
    );
    broadcastThreads(path);
    return json({ thread: t, display: displayPath(path), editorOpen: editors.size > 0 });
  }

  const threadMatch = p.match(/^\/api\/threads\/(t_\w+)(?:\/(reply|edit|state|anchor|done|react))?$/);
  if (threadMatch) {
    const [, id, action] = threadMatch;
    const existing = comments.getThread(id);
    if (!existing)
      return bad(`no thread ${id} (with history off, a resolved thread is removed)`, 404);
    const by = req.headers.get("origin") ? "you" : "claude";
    // Browsers send Origin with a POST, so one without it is Claude's CLI.
    if (method === "POST" && !req.headers.get("origin") && events.seenThread(id))
      broadcastDeliveries(existing.path);
    if (method === "DELETE" && !action) {
      comments.deleteThread(id);
      broadcastThreads(existing.path);
      return json({ ok: true });
    }
    if (action === "reply" && method === "POST") {
      const b = await body<{ body: string; author?: "you" | "claude"; resolve?: boolean }>(req);
      const author = b.author ?? (req.headers.get("origin") ? "you" : "claude");
      if (!b.body?.trim()) return bad("body required");
      const t = comments.addMessage(
        id,
        author,
        b.body.trim(),
        history.latestSnapshot(existing.path)?.id,
      )!;
      if (author === "you") await deliver(t);
      const closed = b.resolve ? comments.setState(id, "resolved", by) : undefined;
      broadcastThreads(existing.path);
      return json({ thread: closed ?? comments.getThread(id) });
    }
    // The user rewrites one of their own messages, and Claude gets the new
    // text. Only from the editor page, like a thumbs-up. The response doesn't
    // wait for the send, which can be held back by the inbox's gap.
    if (action === "edit" && method === "POST") {
      if (!req.headers.get("origin")) return bad("only the editor page can edit a comment", 403);
      const b = await body<{ messageId: string; body: string }>(req);
      const text = String(b.body ?? "").trim();
      if (!text) return bad("body required");
      const r = comments.editMessage(id, String(b.messageId ?? ""), text);
      if (!r) return bad(`no message of the user's ${b.messageId} in ${id}`, 404);
      if (r.changed) void deliver(r.thread).then(() => broadcastThreads(existing.path));
      broadcastThreads(existing.path);
      return json({ thread: comments.getThread(id) });
    }
    // The user's thumbs-up on a message of Claude's: their go-ahead for what
    // it proposed, so it goes to Claude like a reply. Only from the editor
    // page (browsers always send Origin): the CLI can't give one to itself.
    if (action === "react" && method === "POST") {
      if (!req.headers.get("origin")) return bad("only the editor page can react", 403);
      const b = await body<{ messageId: string; on: boolean }>(req);
      const r = comments.react(id, String(b.messageId ?? ""), b.on === true);
      if (!r) return bad(`no message ${b.messageId} in ${id}`, 404);
      if (b.on && r.message.author === "claude") {
        const display = displayPath(existing.path);
        await sendToClaude(
          existing.path,
          comments.formatReactionForClaude(r.thread, r.message, display, CLI),
          `Thumbs-up from the user on your message in ${display} (${id}): ${preview(r.message.body, 60)}`,
          { thread: id },
        );
      }
      broadcastThreads(existing.path);
      return json({ thread: comments.getThread(id) });
    }
    if (action === "done" && method === "POST") {
      comments.markDone(id);
      broadcastThreads(existing.path);
      return json({ thread: comments.getThread(id) });
    }
    if (action === "state" && method === "POST") {
      const b = await body<{ state: Thread["state"] }>(req);
      const t = comments.setState(id, b.state, by);
      broadcastThreads(existing.path);
      return json({ thread: t });
    }
    if (action === "anchor" && method === "POST") {
      const b = await body<{ anchor: Anchor }>(req);
      comments.updateAnchor(id, b.anchor);
      return json({ ok: true });
    }
    if (method === "GET") return json({ thread: existing, display: displayPath(existing.path) });
  }

  // A Claude Code session registers its inbox socket (cli.ts `open` and
  // `watch`), or takes it back (`unwatch`). Not for browsers, like /claude/ws.
  if ((p === "/api/claude/watch" || p === "/api/claude/unwatch") && method === "POST") {
    if (req.headers.get("origin")) return bad("not for browsers", 403);
    const b = await body<{ socket: string; token?: string; file?: string; label?: string }>(req);
    const file = b.file ? resolvePath(b.file) : null;
    if (b.file && !file) return bad("not a markdown path");
    if (p === "/api/claude/unwatch") {
      const removed = watchers.remove(String(b.socket), b.file ? file : undefined);
      if (removed) broadcastClaude();
      return json({ removed });
    }
    const id = socketIdentity(String(b.socket));
    if ("error" in id) return bad(id.error);
    watchers.add({
      socket: b.socket,
      ...id,
      token: b.token ? String(b.token) : undefined,
      file,
      since: Date.now(),
      label: String(b.label ?? "").slice(0, 80),
    });
    broadcastClaude();
    const pending = pendingThreads(file);
    await deliverAll(pending);
    broadcastThreadsFor(pending);
    return json({ file, pending: pending.length });
  }

  if (p === "/api/context") {
    if (method === "POST") {
      const b = await body<{ path: string; selection: string }>(req);
      const path = resolvePath(b.path);
      if (path)
        context = {
          path,
          display: displayPath(path),
          selection: b.selection,
          at: new Date().toISOString(),
        };
      return json({ ok: true });
    }
    return json({ context });
  }

  return bad("not found", 404);
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 240,
  development: process.env.NODE_ENV === "production" ? false : { hmr: true, console: true },
  routes: {
    "/": app,
    "/api/*": async (req) => {
      try {
        return await api(req, new URL(req.url));
      } catch (e) {
        if (e instanceof CompanionError) return bad(e.message);
        throw e;
      }
    },
    "/ws": (req, srv) => {
      const denied = guard(req);
      if (denied) return denied;
      return srv.upgrade(req, { data: { kind: "editor" } satisfies WsData })
        ? undefined
        : bad("upgrade failed");
    },
    "/claude/ws": (req, srv) => {
      // Claude's Monitor tool connects without an Origin; browsers always send one.
      if (req.headers.get("origin")) return bad("not for browsers", 403);
      const url = new URL(req.url);
      const file = url.searchParams.get("file") ? resolvePath(url.searchParams.get("file")!) : null;
      return srv.upgrade(req, {
        data: { kind: "claude", file, since: Date.now() } satisfies WsData,
      })
        ? undefined
        : bad("upgrade failed");
    },
  },
  fetch() {
    return new Response("not found", { status: 404 });
  },
  websocket: {
    data: {} as WsData,
    open(ws) {
      if (ws.data.kind === "editor") {
        editors.add(ws as unknown as EditorSocket);
        ws.send(JSON.stringify(watchState() satisfies ServerEvent));
        return;
      }
      const c = ws as unknown as ClaudeSocket;
      claudes.push(c);
      const pending = pendingThreads(c.data.file);
      c.send(
        [
          `[editor] Connected. Watching comments on ${c.data.file ? displayPath(c.data.file) : "all files"}.`,
          pending.length
            ? `${pending.length} comment(s) already waiting, sent next.`
            : "No comments waiting. New comments and replies arrive as events.",
        ].join(" "),
      );
      void deliverAll(pending);
      broadcastClaude();
    },
    message(ws, msg) {
      if (ws.data.kind === "claude" && String(msg).trim() === "ping") ws.send("pong");
    },
    close(ws) {
      if (ws.data.kind === "editor") editors.delete(ws as unknown as EditorSocket);
      else {
        const i = claudes.indexOf(ws as unknown as ClaudeSocket);
        if (i >= 0) claudes.splice(i, 1);
        broadcastClaude();
      }
    },
  },
});

// A session that ended leaves its registration behind. Nothing says so until a
// post fails, so the "Claude watching" mark is re-checked now and then.
setInterval(async () => {
  if (watchers.all().length && (await watchers.prune())) broadcastClaude();
}, 60_000).unref();

// Typing not recorded yet goes into its doc's history before the server stops.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    history.settleAll();
    process.exit(0);
  });

console.log(`Live Markdown running at http://localhost:${server.port}`);
