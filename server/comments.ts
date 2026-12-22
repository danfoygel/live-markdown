// Comment threads, stored per file. A thread is anchored to rendered text
// (exact quote plus surrounding context), so it survives edits around it.
// The server doesn't track positions; the editor re-anchors on every change.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Anchor, Thread, ThreadState } from "../shared/types";
import { DATA_DIR, fileKey, randomId, readJSON, writeJSON } from "./store";

type CommentsFile = { path: string; threads: Thread[] };

const COMMENTS_DIR = join(DATA_DIR, "comments");
const byPath = new Map<string, CommentsFile>();
const threadPath = new Map<string, string>();

function fileFor(absPath: string): string {
  return join(COMMENTS_DIR, `${fileKey(absPath)}.json`);
}

function load(absPath: string): CommentsFile {
  let f = byPath.get(absPath);
  if (!f) {
    f = readJSON<CommentsFile>(fileFor(absPath), { path: absPath, threads: [] });
    byPath.set(absPath, f);
    for (const t of f.threads) threadPath.set(t.id, absPath);
  }
  return f;
}

// Index every stored file at startup so CLI calls by thread id work before
// the file has been opened in this server run.
try {
  for (const name of readdirSync(COMMENTS_DIR)) {
    const f = readJSON<CommentsFile | null>(join(COMMENTS_DIR, name), null);
    if (f?.path) load(f.path);
  }
} catch {}

function persist(absPath: string): void {
  writeJSON(fileFor(absPath), load(absPath));
}

export function threadsFor(absPath: string): Thread[] {
  return load(absPath).threads;
}

export function allThreads(): Thread[] {
  return [...byPath.values()].flatMap((f) => f.threads);
}

export function getThread(id: string): Thread | undefined {
  const p = threadPath.get(id);
  return p ? load(p).threads.find((t) => t.id === id) : undefined;
}

export function createThread(
  absPath: string,
  anchor: Anchor,
  body: string,
  baseSnapshot?: string,
  author: "you" | "claude" = "you",
): Thread {
  const now = new Date().toISOString();
  const t: Thread = {
    id: randomId("t"),
    path: absPath,
    anchor,
    messages: [{ id: randomId("m"), author, body, ts: now }],
    // A thread Claude starts waits on the user, as if Claude had replied.
    state: author === "you" ? "waiting" : "replied",
    baseSnapshot,
    createdAt: now,
    updatedAt: now,
  };
  load(absPath).threads.push(t);
  threadPath.set(t.id, absPath);
  persist(absPath);
  return t;
}

export function addMessage(
  id: string,
  author: "you" | "claude",
  body: string,
  baseSnapshot?: string,
): Thread | undefined {
  const t = getThread(id);
  if (!t) return undefined;
  const now = new Date().toISOString();
  t.messages.push({ id: randomId("m"), author, body, ts: now });
  t.updatedAt = now;
  if (author === "you") {
    t.state = "waiting";
    t.done = false;
    if (baseSnapshot) t.baseSnapshot = baseSnapshot;
  } else {
    t.state = "replied";
  }
  persist(t.path);
  return t;
}

/** Claude's check-mark reaction: the request is done, without a reply. */
export function markDone(id: string): Thread | undefined {
  const t = getThread(id);
  if (!t) return undefined;
  t.done = true;
  if (t.state !== "resolved") t.state = "replied";
  t.updatedAt = new Date().toISOString();
  persist(t.path);
  return t;
}

export function setState(id: string, state: ThreadState): Thread | undefined {
  const t = getThread(id);
  if (!t) return undefined;
  t.state = state;
  t.updatedAt = new Date().toISOString();
  persist(t.path);
  return t;
}

export function updateAnchor(id: string, anchor: Anchor): void {
  const t = getThread(id);
  if (!t) return;
  t.anchor = anchor;
  persist(t.path);
}

export function deleteThread(id: string): Thread | undefined {
  const t = getThread(id);
  if (!t) return undefined;
  const f = load(t.path);
  f.threads = f.threads.filter((x) => x.id !== id);
  threadPath.delete(id);
  persist(t.path);
  return t;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

// What the comment is on. Comments made in the diff view can cover text the
// diff showed as removed, which isn't in the file anymore.
function anchorLines(a: Anchor): string[] {
  const from = a.removedFrom ? ` (it was in ${a.removedFrom})` : "";
  if (!a.exact) {
    return [
      `Anchored to removed text, no longer in the file${from}: "${clip(a.removed ?? "", 300)}"`,
      `Removed from: "...${clip(a.prefix, 80)}[[here]]${clip(a.suffix, 80)}..."`,
    ];
  }
  const lines = [
    `Anchored to: "${clip(a.exact, 300)}"`,
    `Context: "...${clip(a.prefix, 80)}[[${clip(a.exact, 120)}]]${clip(a.suffix, 80)}..."`,
  ];
  if (a.removed)
    lines.push(`The selection also covered removed text${from}: "${clip(a.removed, 300)}"`);
  return lines;
}

/** The text a watching Claude session receives for a thread needing a reply. */
// The Monitor tool truncates long events, so the new message and the
// instructions come first, and earlier messages are clipped (the full thread
// is one `show` away). Earned 2026-09-27: a reply at the end of a long thread
// was cut off before it reached Claude.
export function formatForClaude(t: Thread, display: string, cli: string): string {
  const last = t.messages[t.messages.length - 1];
  const isNew = t.messages.length === 1;
  const lines = [
    `[editor] ${isNew ? "New comment" : "New reply"} from the user on ${display} (thread ${t.id})`,
    `${isNew ? "Comment" : "Reply"}: ${clip(last.body, 1500)}`,
    `File: ${t.path}`,
    ...anchorLines(t.anchor),
    `To handle: make any requested edit directly in the file. If that fully did what was asked, react with \`${cli} done ${t.id}\` (a check mark, no reply). Otherwise, or to answer a question, reply with \`${cli} reply ${t.id} "YOUR REPLY"\`. When you're confident you did what the comment wanted, also resolve it (\`${cli} resolve ${t.id}\`, or \`--resolve\` on the reply). Leave it open after a question, a judgment call, or anything you're unsure of.`,
  ];
  if (!isNew) {
    const earlier = t.messages.slice(0, -1);
    lines.push(
      `Earlier in the thread (${earlier.length} message${earlier.length === 1 ? "" : "s"}, clipped; full text: \`${cli} show ${t.id}\`):`,
    );
    for (const m of earlier.slice(-4)) {
      lines.push(
        `  ${m.author === "you" ? "User" : "Claude"}: ${clip(m.body.replace(/\s+/g, " "), 240)}`,
      );
    }
  }
  return lines.join("\n");
}

/** The text a watching Claude session receives for "How's the doc looking overall?" (⌘⇧O). */
// Not a thread: a read of the whole doc is too long for a margin card, so the
// answer goes in the session's chat, and nothing is stored here.
export function formatAskForClaude(path: string, display: string): string {
  return [
    `[editor] The user asked how ${display} is looking overall (the editor's ⌘⇧O shortcut, not a comment thread)`,
    `Question: How's the doc looking overall?`,
    `File: ${path}`,
    `To handle: read the whole file as it is now and answer in this chat, with no thread to reply to. Give your overall read in a line or two, then the few changes that would help most, numbered, each quoting the text it's about and what you'd change it to. Don't edit the file yet. If there are changes worth making, ask which ones to make (the AskUserQuestion tool, multi-select), then make the ones they pick.`,
  ].join("\n");
}
