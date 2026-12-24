// Comment threads, stored per file. A thread is anchored to rendered text
// (exact quote plus surrounding context), so it survives edits around it.
// The server doesn't track positions; the editor re-anchors on every change.
//
// Threads live in the doc's git repo, beside the doc's own history:
// <repo>/.comments/<path in repo>.json, meant to be committed with the doc.
// The markdown file itself stays clean. A doc outside a repo can't be
// commented on: it has no threads, and starting one is refused.
//
// The repo's file can change under the server (a pull, a branch switch), so
// it's re-read whenever its modification time isn't the one last seen.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  THUMBS_UP,
  type Anchor,
  type CommentMessage,
  type PendingEdit,
  type Thread,
  type ThreadState,
} from "../shared/types";
import { repoRootOf } from "./files";
import { earlierPaths, indexStamp } from "./git";
import { DATA_DIR, REPO_ROOT, randomId, readJSON } from "./store";

/** The JSON stored for one doc. Threads omit `path`: it's the doc's, and absolute. */
type StoredFile = {
  version: 1;
  /** The doc's path in its repo */
  path: string;
  threads: Omit<Thread, "path">[];
};

/** `file` is "" for a doc outside a repo, which has no threads. */
type Loaded = { doc: string; file: string; threads: Thread[]; mtime: number };

/** A comments file whose doc is gone from the repo: moved, renamed or deleted. */
export type Orphan = {
  /** The doc's old path in the repo */
  path: string;
  threads: Omit<Thread, "path">[];
};

const SIDECAR_DIR = ".comments";

export const NEEDS_REPO = "Comments need a git repo, and this file isn't in one.";

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const mtimeOf = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function* jsonFiles(dir: string): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (name.endsWith(".json")) yield p;
    else if (mtimeOf(p) && statSync(p).isDirectory()) yield* jsonFiles(p);
  }
}

export class CommentStore {
  private loaded = new Map<string, Loaded>();
  private threadDoc = new Map<string, string>();
  // Docs git found no orphan for, with what that was based on, so opening one
  // again doesn't search its history again. A deleted doc's comments stay
  // orphaned for good, so there's often an orphan to look for.
  private notRenamed = new Map<string, string>();
  private knownFile: string;
  private known: Set<string>;

  constructor(
    dataDir: string,
    private repoRoot: string | null,
    private rootOf: (doc: string) => string | null = repoRootOf,
  ) {
    this.knownFile = join(dataDir, "comments-known.json");
    this.known = new Set(readJSON<string[]>(this.knownFile, []));
    // Index every stored thread at startup, so CLI calls by thread id work
    // before the file has been opened in this server run: docs seen before,
    // and the threads committed in the main repo.
    for (const doc of this.known) this.load(doc);
    if (repoRoot) {
      const dir = join(repoRoot, SIDECAR_DIR);
      for (const f of jsonFiles(dir)) this.load(join(repoRoot, relative(dir, f).replace(/\.json$/, "")));
    }
  }

  /** Where a doc's threads are stored, and the doc's path as recorded there; null outside a repo. */
  location(doc: string): { file: string; path: string } | null {
    const root = this.rootOf(doc);
    if (!root) return null;
    const rel = relative(real(root), real(doc));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return { file: join(root, SIDECAR_DIR, `${rel}.json`), path: rel.split(sep).join("/") };
  }

  /** Whether threads can be started on this doc: it's in a git repo. */
  canComment(doc: string): boolean {
    return this.location(doc) !== null;
  }

  private load(doc: string): Loaded {
    const file = this.location(doc)?.file ?? "";
    const mtime = file ? mtimeOf(file) : 0;
    const cached = this.loaded.get(doc);
    if (cached && cached.file === file && cached.mtime === mtime) return cached;

    const stored = file ? readJSON<StoredFile | null>(file, null) : null;
    const threads: Thread[] = (stored?.threads ?? []).map((t) => ({ ...t, path: doc }));
    if (cached) for (const t of cached.threads) this.threadDoc.delete(t.id);
    for (const t of threads) this.threadDoc.set(t.id, doc);
    const l: Loaded = { doc, file, threads, mtime };
    this.loaded.set(doc, l);
    return l;
  }

  private persist(l: Loaded): void {
    const loc = this.location(l.doc);
    if (!loc) return;
    const { path } = loc;
    if (!l.threads.length) {
      // No threads left: no file, rather than an empty one in the repo.
      if (existsSync(l.file)) {
        unlinkSync(l.file);
        this.pruneEmptyDirs(dirname(l.file));
      }
      l.mtime = 0;
      return;
    }
    const stored: StoredFile = {
      version: 1,
      path,
      threads: l.threads.map(({ path: _, ...t }) => t),
    };
    writeAtomic(l.file, `${JSON.stringify(stored, null, 2)}\n`);
    l.mtime = mtimeOf(l.file);
    if (!this.known.has(l.doc)) {
      this.known.add(l.doc);
      writeAtomic(this.knownFile, JSON.stringify([...this.known], null, 2));
    }
  }

  // Removes the folders under .comments/ that deleting a file left empty.
  private pruneEmptyDirs(dir: string): void {
    while (dir.includes(`${sep}${SIDECAR_DIR}`)) {
      try {
        rmdirSync(dir); // fails, and stops here, unless the folder is empty
      } catch {
        return;
      }
      if (dir.endsWith(`${sep}${SIDECAR_DIR}`)) return;
      dir = dirname(dir);
    }
  }

  /** The comments files in this doc's repo that have lost their doc. */
  orphans(doc: string): Orphan[] {
    const root = this.location(doc) && this.rootOf(doc);
    if (!root) return [];
    const dir = join(root, SIDECAR_DIR);
    const out: Orphan[] = [];
    for (const f of jsonFiles(dir)) {
      const path = relative(dir, f).replace(/\.json$/, "");
      if (existsSync(join(root, path))) continue;
      const threads = readJSON<StoredFile | null>(f, null)?.threads;
      if (Array.isArray(threads) && threads.length)
        out.push({ path: path.split(sep).join("/"), threads });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Moves an orphaned comments file to this doc, after any threads it already
   * has. False when `from` isn't one of the doc's orphans.
   */
  attach(doc: string, from: string): boolean {
    const orphan = this.orphans(doc).find((o) => o.path === from);
    const root = this.rootOf(doc);
    if (!orphan || !root) return false;
    const oldFile = join(root, SIDECAR_DIR, `${from}.json`);
    // Forget the old doc first, so its threads aren't found under both paths.
    for (const [key, l] of this.loaded) {
      if (l.file !== oldFile && key !== join(root, from)) continue;
      for (const t of l.threads) this.threadDoc.delete(t.id);
      this.loaded.delete(key);
      this.known.delete(key);
    }
    const l = this.load(doc);
    const have = new Set(l.threads.map((t) => t.id));
    l.threads.push(
      ...orphan.threads.filter((t) => !have.has(t.id)).map((t) => ({ ...t, path: doc })),
    );
    for (const t of l.threads) this.threadDoc.set(t.id, doc);
    // The new file is written before the old one goes, so a crash loses nothing.
    this.persist(l);
    unlinkSync(oldFile);
    this.pruneEmptyDirs(dirname(oldFile));
    return true;
  }

  /**
   * For a doc with no comments file: takes over the one git says belonged to
   * it under an earlier name. Returns that name. The history is searched only
   * when the repo has an orphan to look for, and once until either changes.
   */
  followRename(doc: string, earlier: (doc: string) => string[] = earlierPaths): string | null {
    const loc = this.location(doc);
    if (!loc || existsSync(loc.file) || !existsSync(doc)) return null;
    const orphans = new Set(this.orphans(doc).map((o) => o.path));
    if (!orphans.size) return null;
    const basis = JSON.stringify([indexStamp(doc), ...orphans]);
    if (this.notRenamed.get(doc) === basis) return null;
    const from = earlier(doc).find((p) => orphans.has(p));
    if (from && this.attach(doc, from)) return from;
    this.notRenamed.set(doc, basis);
    return null;
  }

  /** The doc's threads and its loaded record, for changing one. */
  private find(id: string): { l: Loaded; t: Thread } | undefined {
    const doc = this.threadDoc.get(id);
    if (!doc) return undefined;
    const l = this.load(doc);
    const t = l.threads.find((x) => x.id === id);
    return t ? { l, t } : undefined;
  }

  threadsFor(doc: string): Thread[] {
    return this.load(doc).threads;
  }

  allThreads(): Thread[] {
    return [...this.loaded.keys()].flatMap((doc) => this.load(doc).threads);
  }

  getThread(id: string): Thread | undefined {
    return this.find(id)?.t;
  }

  createThread(
    doc: string,
    anchor: Anchor,
    body: string,
    baseSnapshot?: string,
    author: "you" | "claude" = "you",
  ): Thread {
    if (!this.canComment(doc)) throw new Error(NEEDS_REPO);
    const now = new Date().toISOString();
    const t: Thread = {
      id: randomId("t"),
      path: doc,
      anchor,
      messages: [{ id: randomId("m"), author, body, ts: now }],
      // A thread Claude starts waits on the user, as if Claude had replied.
      state: author === "you" ? "waiting" : "replied",
      baseSnapshot,
      createdAt: now,
      updatedAt: now,
    };
    const l = this.load(doc);
    l.threads.push(t);
    this.threadDoc.set(t.id, doc);
    this.persist(l);
    return t;
  }

  addMessage(
    id: string,
    author: "you" | "claude",
    body: string,
    baseSnapshot?: string,
  ): Thread | undefined {
    const f = this.find(id);
    if (!f) return undefined;
    const { l, t } = f;
    const now = new Date().toISOString();
    t.messages.push({ id: randomId("m"), author, body, ts: now });
    t.updatedAt = now;
    if (author === "you") {
      t.state = "waiting";
      t.done = false;
      if (t.pendingEdit) t.pendingEdit.only = false;
      if (baseSnapshot) t.baseSnapshot = baseSnapshot;
    } else {
      delete t.pendingEdit;
      t.state = "replied";
    }
    this.persist(l);
    return t;
  }

  /**
   * The user rewrites one of their own messages. The thread waits for Claude
   * again, with the old text kept until it's sent, unless Claude never got the
   * message in the first place: then it's simply sent as it now reads.
   * `changed` is false when the text is the same. Undefined when the message
   * isn't there or isn't the user's.
   */
  editMessage(
    id: string,
    messageId: string,
    body: string,
  ): { thread: Thread; changed: boolean } | undefined {
    const f = this.find(id);
    const m = f?.t.messages.find((x) => x.id === messageId);
    if (!f || !m || m.author !== "you") return undefined;
    const { l, t } = f;
    if (m.body === body) return { thread: t, changed: false };
    const unsent =
      t.state === "waiting" && !t.pendingEdit?.only && m === t.messages[t.messages.length - 1];
    if (!unsent) {
      t.pendingEdit ??= { edits: [], only: t.state !== "waiting" };
      if (!t.pendingEdit.edits.some((e) => e.id === m.id))
        t.pendingEdit.edits.push({ id: m.id, was: m.body });
    }
    m.body = body;
    t.state = "waiting";
    t.done = false;
    t.updatedAt = new Date().toISOString();
    this.persist(l);
    return { thread: t, changed: true };
  }

  /** Nobody got a thread marked delivered: it waits again, with the edits that were in it. */
  undelivered(id: string, sent?: PendingEdit): Thread | undefined {
    const f = this.find(id);
    if (!f) return undefined;
    const { l, t } = f;
    // Edits made while the send was failing recorded newer text as Claude's.
    const later = t.pendingEdit;
    const edits = [...(sent?.edits ?? [])];
    for (const e of later?.edits ?? []) if (!edits.some((x) => x.id === e.id)) edits.push(e);
    if (edits.length) t.pendingEdit = { edits, only: !!sent?.only && later?.only !== false };
    t.state = "waiting";
    t.updatedAt = new Date().toISOString();
    this.persist(l);
    return t;
  }

  /** Claude's check-mark reaction: the request is done, without a reply. */
  markDone(id: string): Thread | undefined {
    const f = this.find(id);
    if (!f) return undefined;
    f.t.done = true;
    delete f.t.pendingEdit;
    if (f.t.state !== "resolved") f.t.state = "replied";
    f.t.updatedAt = new Date().toISOString();
    this.persist(f.l);
    return f.t;
  }

  /**
   * The user's thumbs-up on one message, on or off. Returns the thread and the
   * message, or undefined when either isn't there.
   */
  react(
    id: string,
    messageId: string,
    on: boolean,
  ): { thread: Thread; message: CommentMessage } | undefined {
    const f = this.find(id);
    const m = f?.t.messages.find((x) => x.id === messageId);
    if (!f || !m) return undefined;
    if (on) m.reaction = "up";
    else delete m.reaction;
    f.t.updatedAt = new Date().toISOString();
    this.persist(f.l);
    return { thread: f.t, message: m };
  }

  setState(id: string, state: ThreadState): Thread | undefined {
    const f = this.find(id);
    if (!f) return undefined;
    f.t.state = state;
    if (state !== "waiting") delete f.t.pendingEdit;
    f.t.updatedAt = new Date().toISOString();
    this.persist(f.l);
    return f.t;
  }

  updateAnchor(id: string, anchor: Anchor): void {
    const f = this.find(id);
    if (!f || JSON.stringify(f.t.anchor) === JSON.stringify(anchor)) return;
    f.t.anchor = anchor;
    this.persist(f.l);
  }

  deleteThread(id: string): Thread | undefined {
    const f = this.find(id);
    if (!f) return undefined;
    f.l.threads = f.l.threads.filter((x) => x.id !== id);
    this.threadDoc.delete(id);
    this.persist(f.l);
    return f.t;
  }
}

const store = new CommentStore(DATA_DIR, REPO_ROOT);

export const threadsFor = (doc: string) => store.threadsFor(doc);
export const canComment = (doc: string) => store.canComment(doc);
export const orphans = (doc: string) => store.orphans(doc);
export const attach = (doc: string, from: string) => store.attach(doc, from);
export const followRename = (doc: string) => store.followRename(doc);
export const allThreads = () => store.allThreads();
export const getThread = (id: string) => store.getThread(id);
export const createThread: CommentStore["createThread"] = (...a) => store.createThread(...a);
export const addMessage: CommentStore["addMessage"] = (...a) => store.addMessage(...a);
export const editMessage: CommentStore["editMessage"] = (...a) => store.editMessage(...a);
export const undelivered: CommentStore["undelivered"] = (...a) => store.undelivered(...a);
export const markDone = (id: string) => store.markDone(id);
export const react = (id: string, messageId: string, on: boolean) =>
  store.react(id, messageId, on);
export const setState = (id: string, state: ThreadState) => store.setState(id, state);
export const updateAnchor = (id: string, anchor: Anchor) => store.updateAnchor(id, anchor);
export const deleteThread = (id: string) => store.deleteThread(id);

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

// A bare 👍 on document text (the button over a selection). What it means
// depends on the text (Dan, 2026-12-24): agreement with a statement, or the
// go-ahead for a proposal.
const thumbsUpComment = (id: string, cli: string) =>
  `To handle: what this 👍 means depends on the text it's on, so read that in context. If the text makes a statement, the user agrees with it: change nothing, don't reply, and resolve the thread (\`${cli} resolve ${id}\`). If it proposes an implementation, this is the user's go-ahead: do what it proposes now, including work outside the doc such as code changes, with no further question in chat, then reply with what you did (\`${cli} reply ${id} "..."\`) and resolve the thread if that finishes it. Go ahead only with what the marked text covers. If you can't tell which it is, ask in the thread. It doesn't cover anything that leaves this machine (pushing, sending, publishing); ask in chat for those.`;

/** The text a watching Claude session receives for a thread needing a reply. */
// The Monitor tool truncates long events, so the new message and the
// instructions come first, and earlier messages are clipped (the full thread
// is one `show` away). Earned 2026-09-27: a reply at the end of a long thread
// was cut off before it reached Claude.
export function formatForClaude(t: Thread, display: string, cli: string): string {
  const last = t.messages[t.messages.length - 1];
  const edits = (t.pendingEdit?.edits ?? []).flatMap((e) => {
    const m = t.messages.find((x) => x.id === e.id);
    return m ? [{ now: m.body, was: e.was, last: m === last }] : [];
  });
  if (t.pendingEdit?.only && edits.length) return formatEditForClaude(t, edits, display, cli);
  const isNew = t.messages.length === 1;
  const lines = [
    `[editor] ${isNew ? "New comment" : "New reply"} from the user on ${display} (thread ${t.id})`,
    `${isNew ? "Comment" : "Reply"}: ${clip(last.body, 1500)}`,
    ...edits
      .filter((e) => !e.last)
      .map((e) => `They also edited an earlier comment: "${clip(e.now, 600)}" (it said: "${clip(e.was, 600)}")`),
    `File: ${t.path}`,
    ...anchorLines(t.anchor),
    isNew && last.body.trim() === THUMBS_UP
      ? thumbsUpComment(t.id, cli)
      : `To handle: make any requested edit directly in the file. If that fully did what was asked, react with \`${cli} done ${t.id}\` (a check mark, no reply). Otherwise, or to answer a question, reply with \`${cli} reply ${t.id} "YOUR REPLY"\`. When you're confident you did what the comment wanted, also resolve it (\`${cli} resolve ${t.id}\`, or \`--resolve\` on the reply). Leave it open after a question, a judgment call, or anything you're unsure of.`,
  ];
  if (!isNew) {
    const earlier = t.messages.slice(0, -1);
    lines.push(
      `Earlier in the thread (${earlier.length} message${earlier.length === 1 ? "" : "s"}, clipped; full text: \`${cli} show ${t.id}\`):`,
    );
    lines.push(...messageLines(earlier));
  }
  return lines.join("\n");
}

const messageLines = (messages: CommentMessage[]) =>
  messages
    .slice(-4)
    .map(
      (m) => `  ${m.author === "you" ? "User" : "Claude"}: ${clip(m.body.replace(/\s+/g, " "), 240)}`,
    );

// The user changed what they'd already said, and Claude may have acted on it,
// so it gets the text before and after.
function formatEditForClaude(
  t: Thread,
  edits: { now: string; was: string }[],
  display: string,
  cli: string,
): string {
  return [
    `[editor] Edited comment from the user on ${display} (thread ${t.id})`,
    ...edits.flatMap((e) => [
      `It now says: ${clip(e.now, 1500)}`,
      `It said before: ${clip(e.was, 600)}`,
    ]),
    `File: ${t.path}`,
    ...anchorLines(t.anchor),
    `To handle: the edited text replaces what they said before. If you've already handled the old text and the edit doesn't change what's asked (a typo, say), change nothing and react with \`${cli} done ${t.id}\`. Otherwise bring the file in line with the new text, undoing what no longer applies, then react the same way, or answer with \`${cli} reply ${t.id} "YOUR REPLY"\` if there's something to say. When you're confident you did what the comment wanted, also resolve it (\`${cli} resolve ${t.id}\`, or \`--resolve\` on the reply).`,
    `The thread as it now reads (clipped; full text: \`${cli} show ${t.id}\`):`,
    ...messageLines(t.messages),
  ].join("\n");
}

/** The text a watching Claude session receives for the user's thumbs-up on its message. */
export function formatReactionForClaude(
  t: Thread,
  m: CommentMessage,
  display: string,
  cli: string,
): string {
  return [
    `[editor] The user gave a thumbs-up to your message in thread ${t.id} on ${display}`,
    `Your message: ${clip(m.body, 1500)}`,
    `File: ${t.path}`,
    ...anchorLines(t.anchor),
    `To handle: a thumbs-up is the user's go-ahead, given in the editor instead of in chat (they said so in chat, 2026-12-22). If your message proposed something, do it now, including work outside the doc such as code changes, with no further question in chat. Then reply in the thread with what you did (\`${cli} reply ${t.id} "..."\`), and resolve it if that finishes it. If your message proposed nothing, a thumbs-up just means agreement: do nothing. It doesn't cover anything that leaves this machine (pushing, sending, publishing); ask in chat for those.`,
  ].join("\n");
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
