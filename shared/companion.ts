// The data in a doc's companion file (<name>.history.html): a log with one JSON
// event per line. The server writes it (server/companion.ts) and the viewer
// inside the file reads it (web/viewer/viewer.ts), both through this module.
//
// Two branches' logs combine by taking the union of their lines, which is what
// git's `merge=union` does. So an event is identified by its id, and reading
// drops duplicates. What happened is only ever appended (threads, messages,
// edits, commits). A few lines hold current state instead, and are replaced in
// place under a fixed id (a thread's `status`, the `history` setting): after a
// merge both sides' lines are there, and the one changed last wins.
//
// With history off, the file holds only what's open. Closing a thread removes
// its lines and leaves its id behind (`closed`), so that merging a branch where
// it was still open doesn't bring it back.

import DiffMatchPatch from "diff-match-patch";
import type {
  Anchor,
  Author,
  CommentMessage,
  Modes,
  PendingEdit,
  Proposal,
  Thread,
  ThreadState,
} from "./types";

/** Raised when an older server could no longer read the data safely. */
export const FORMAT = 1;

/** Replaces `del` characters at `pos` in the old text with `ins`. */
export type Splice = [pos: number, del: number, ins: string];

type Who = "you" | "claude";
type Base = {
  id: string;
  ts: string;
  /** When a line replaced in place last changed */
  upd?: string;
};

export type ThreadEvent = Base & { type: "thread"; t: string; anchor: Anchor };
export type MessageEvent = Base & {
  type: "message";
  t: string;
  by: Who;
  body: string;
  up?: true;
};
export type StatusEvent = Base & {
  type: "status";
  t: string;
  state: ThreadState;
  done?: boolean;
  pendingEdit?: PendingEdit;
  base?: string;
  /** Where the thread is anchored now, when that isn't where it started */
  anchor?: Anchor;
};
export type EditEvent = Base & {
  type: "edit";
  by: Author;
  label?: string;
  /** sha1 of the text after the edit */
  hash: string;
  /** The full text, or `diff` against the version whose hash is `base` */
  text?: string;
  base?: string;
  diff?: Splice[];
  /** The commit checked out at the time */
  head?: string;
};
export type CommitEvent = Base & {
  type: "commit";
  commit: string;
  subject: string;
  by: string;
  /** sha1 of the doc's text in that commit */
  hash: string;
};

/**
 * A proposed change, as it stands: replaced in place until it's settled. It
 * has no `t`, so a version that doesn't know the kind leaves it alone.
 */
export type ProposalEvent = Base & {
  type: "proposal";
  state: "open" | "approved" | "rejected" | "withdrawn";
} & Omit<Proposal, "id" | "createdAt" | "updatedAt">;

export type LogEvent =
  | ThreadEvent
  | MessageEvent
  | StatusEvent
  | EditEvent
  | CommitEvent
  | ProposalEvent
  | (Base & { type: "modes" } & Modes)
  | (Base & { type: "history"; on: boolean })
  | (Base & { type: "rewrite"; t: string; m: string; body: string })
  | (Base & { type: "react"; t: string; m: string; on: boolean })
  | (Base & { type: "resolved" | "reopened" | "done"; t: string; by?: Who })
  | (Base & { type: "closed"; t: string });

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** One event as a line. `<` is escaped so no text can end the <script> block. */
export const eventLine = (e: LogEvent) => `${JSON.stringify(e).replace(/</g, "\\u003c")},`;

const byTime = (a: { ts: string }, b: { ts: string }) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0);

/** One event per id, the one changed last, in order of time. */
export function normalize(events: LogEvent[]): LogEvent[] {
  const byId = new Map<string, LogEvent>();
  const stamp = (e: LogEvent) => e.upd ?? e.ts;
  for (const e of events) {
    const had = byId.get(e.id);
    // A tie is settled by content, so every clone settles it the same way.
    if (
      !had ||
      stamp(e) > stamp(had) ||
      (stamp(e) === stamp(had) && JSON.stringify(e) > JSON.stringify(had))
    )
      byId.set(e.id, e);
  }
  return [...byId.values()].sort(byTime);
}

/**
 * The events in a companion file, wherever its lines ended up: a merge can
 * leave two data blocks, or conflict markers. `bad` holds event lines that
 * don't parse, which the server writes back rather than drops.
 */
export function parseEvents(text: string): { events: LogEvent[]; bad: string[] } {
  const events: LogEvent[] = [];
  const bad: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith('{"id":')) continue;
    try {
      const e = JSON.parse(line.replace(/,$/, "")) as LogEvent;
      if (typeof e.id !== "string" || typeof e.ts !== "string" || typeof e.type !== "string")
        throw new Error("not an event");
      events.push(e);
    } catch {
      bad.push(line);
    }
  }
  return { events: normalize(events), bad };
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

/** Whether the file keeps history, or undefined when nobody has been asked. */
export function historySetting(events: LogEvent[]): boolean | undefined {
  for (const e of events) if (e.type === "history") return e.on;
  return undefined;
}

const threadOf = (e: LogEvent): string | null => ("t" in e ? e.t : null);

export function threadsOf(events: LogEvent[], path = ""): Thread[] {
  const closed = new Set<string>();
  const threads = new Map<string, Thread>();
  for (const e of events) if (e.type === "closed") closed.add(e.t);
  for (const e of events)
    if (e.type === "thread" && !closed.has(e.t))
      threads.set(e.t, {
        id: e.t,
        path,
        anchor: e.anchor,
        messages: [],
        state: "waiting",
        createdAt: e.ts,
        updatedAt: e.ts,
      });
  const messages = new Map<string, CommentMessage>();
  for (const e of events) {
    if (e.type !== "message") continue;
    const m: CommentMessage = { id: e.id, author: e.by, body: e.body, ts: e.ts };
    if (e.up) m.reaction = "up";
    threads.get(e.t)?.messages.push(m);
    messages.set(e.id, m);
  }
  for (const e of events) {
    if (e.type === "rewrite") {
      const m = messages.get(e.m);
      if (m) m.body = e.body;
    } else if (e.type === "react") {
      const m = messages.get(e.m);
      if (m && e.on) m.reaction = "up";
      else if (m) delete m.reaction;
    } else if (e.type === "status") {
      const t = threads.get(e.t);
      if (!t) continue;
      t.state = e.state;
      if (e.done !== undefined) t.done = e.done;
      if (e.pendingEdit) t.pendingEdit = structuredClone(e.pendingEdit);
      if (e.base) t.baseSnapshot = e.base;
      if (e.anchor) t.anchor = e.anchor;
      t.updatedAt = e.ts;
    }
  }
  return [...threads.values()].filter((t) => t.messages.length);
}

/** Both parties' modes; a doc starts with both in edit. */
export function modesOf(events: LogEvent[]): Modes {
  for (const e of events) if (e.type === "modes") return { you: e.you, claude: e.claude };
  return { you: "edit", claude: "edit" };
}

/** The proposals still waiting, oldest first. */
export function proposalsOf(events: LogEvent[]): Proposal[] {
  const closed = new Set(events.flatMap((e) => (e.type === "closed" ? [e.t] : [])));
  return events.flatMap((e) => {
    if (e.type !== "proposal" || e.state !== "open" || closed.has(e.id)) return [];
    const { type: _, state: _s, ts, upd, ...p } = e;
    return [{ ...p, createdAt: ts, updatedAt: upd ?? ts }];
  });
}

/** The log with proposals added or changed, and others settled. */
export function withProposals(
  events: LogEvent[],
  open: Proposal[],
  settled: { id: string; state: Exclude<ProposalEvent["state"], "open"> }[] = [],
): LogEvent[] {
  const history = historySetting(events) === true;
  const lines = new Map(events.map((e) => [e.id, e]));
  const put = (e: LogEvent) => {
    const had = lines.get(e.id);
    const { upd: _, ...was } = had ?? { upd: "" };
    if (!had) lines.set(e.id, e);
    else if (!same(was, e)) lines.set(e.id, { ...e, upd: after(had.upd ?? had.ts) });
  };
  for (const { createdAt, updatedAt: _, id, ...p } of open)
    put({ id, ts: createdAt, type: "proposal", state: "open", ...definedOnly(p) });
  for (const { id, state } of settled) {
    const e = lines.get(id);
    if (e?.type !== "proposal") continue;
    // A change the user took back before Claude heard of it leaves no trace.
    if (state === "withdrawn" && e.by === "you" && !e.told) lines.delete(id);
    else if (history) {
      const { upd: _, ...was } = e;
      put({ ...was, state });
    } else {
      lines.delete(id);
      lines.set(`x_${id}`, { id: `x_${id}`, ts: new Date().toISOString(), type: "closed", t: id });
    }
  }
  return [...lines.values()];
}

// JSON drops keys set to undefined, so a line compares equal to itself read back.
const definedOnly = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Just after `prev`, or now if that's later: clocks differ between machines. */
export function after(prev: string | undefined, now = new Date()): string {
  const p = prev ? Date.parse(prev) : NaN;
  return new Date(Number.isNaN(p) ? now.getTime() : Math.max(now.getTime(), p + 1)).toISOString();
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The log once `threads` are the doc's threads: what changed is added, and a
 * thread that's no longer there is closed. With history off, only what's open
 * is kept, so this is also how a log is cut down to that.
 */
export function withThreads(
  events: LogEvent[],
  threads: Thread[],
  history: boolean,
  opts: { newId: () => string; by?: Who; now?: string },
): LogEvent[] {
  const now = opts.now ?? new Date().toISOString();
  const lines = new Map(events.map((e) => [e.id, e]));
  // Adds a line, or replaces the one with its id if it says something else.
  const put = (e: LogEvent) => {
    const had = lines.get(e.id);
    if (!had) lines.set(e.id, e);
    else {
      const { upd: _, ...was } = had;
      if (!same(was, e)) lines.set(e.id, { ...e, upd: after(had.upd ?? had.ts, new Date(now)) });
    }
  };
  const append = (e: { type: string; t: string; [k: string]: unknown }) => {
    const id = opts.newId();
    lines.set(id, { id, ts: now, ...e } as unknown as LogEvent);
  };

  const before = new Map(threadsOf(events).map((t) => [t.id, t]));
  const keep = new Map(threads.filter((t) => history || t.state !== "resolved").map((t) => [t.id, t]));
  for (const id of new Set([...before.keys(), ...threads.map((t) => t.id)]))
    if (!keep.has(id)) put({ id: `x_${id}`, ts: now, type: "closed", t: id });
  const closed = new Set([...lines.values()].flatMap((e) => (e.type === "closed" ? [e.t] : [])));

  for (const [id, e] of lines) {
    const t = threadOf(e);
    const gone = t !== null && e.type !== "closed" && closed.has(t);
    const past =
      !history &&
      ["edit", "commit", "rewrite", "react", "resolved", "reopened", "done"].includes(e.type);
    // Settled proposals are history too; one still open stays.
    const settled = !history && e.type === "proposal" && e.state !== "open";
    if (settled) put({ id: `x_${id}`, ts: now, type: "closed", t: id });
    if (gone || past || settled) lines.delete(id);
  }

  for (const t of keep.values()) {
    const was = before.get(t.id);
    const started = lines.get(t.id) as ThreadEvent | undefined;
    if (!started || !history)
      put({ id: t.id, ts: t.createdAt, type: "thread", t: t.id, anchor: t.anchor });
    for (const m of t.messages) {
      const old = was?.messages.find((x) => x.id === m.id);
      if (history && old) {
        if (old.body !== m.body) append({ type: "rewrite", t: t.id, m: m.id, body: m.body });
        if (old.reaction !== m.reaction)
          append({ type: "react", t: t.id, m: m.id, on: m.reaction === "up" });
      } else {
        put({
          id: m.id,
          ts: m.ts,
          type: "message",
          t: t.id,
          by: m.author,
          body: m.body,
          ...(m.reaction ? { up: true as const } : {}),
        });
      }
    }
    if (history && was) {
      const by = opts.by ? { by: opts.by } : {};
      if (t.done && !was.done) append({ type: "done", t: t.id, by: "claude" });
      if ((t.state === "resolved") !== (was.state === "resolved"))
        append({ type: t.state === "resolved" ? "resolved" : "reopened", t: t.id, ...by });
    }
    const moved = history && started && !same(started.anchor, t.anchor);
    put({
      id: `st_${t.id}`,
      ts: t.updatedAt,
      type: "status",
      t: t.id,
      state: t.state,
      ...(t.done !== undefined ? { done: t.done } : {}),
      ...(t.pendingEdit ? { pendingEdit: structuredClone(t.pendingEdit) } : {}),
      ...(t.baseSnapshot ? { base: t.baseSnapshot } : {}),
      ...(moved ? { anchor: t.anchor } : {}),
    });
  }
  return [...lines.values()];
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

const dmp = new DiffMatchPatch();

export function diffTexts(before: string, after: string): Splice[] {
  const diffs = dmp.diff_main(before, after);
  dmp.diff_cleanupEfficiency(diffs);
  const out: Splice[] = [];
  let pos = 0;
  let open: Splice | null = null;
  for (const [op, text] of diffs) {
    if (op === 0) {
      open = null;
      pos += text.length;
      continue;
    }
    if (!open) out.push((open = [pos, 0, ""]));
    if (op < 0) {
      open[1] += text.length;
      pos += text.length;
    } else open[2] += text;
  }
  return out;
}

export function applyDiff(before: string, diff: Splice[]): string {
  let out = "";
  let at = 0;
  for (const [pos, del, ins] of diff) {
    out += before.slice(at, pos) + ins;
    at = pos + del;
  }
  return out + before.slice(at);
}

export const editsOf = (events: LogEvent[]) =>
  events.filter((e): e is EditEvent => e.type === "edit");

/**
 * Looks up versions of the doc by hash. Each edit names the version it was made
 * to, not the line above it, so edits from two merged branches both rebuild.
 */
export function versions(events: LogEvent[]): (hash: string) => string | null {
  const made = new Map<string, EditEvent[]>();
  for (const e of editsOf(events)) made.set(e.hash, [...(made.get(e.hash) ?? []), e]);
  const known = new Map<string, string>();
  const visiting = new Set<string>();
  const get = (hash: string): string | null => {
    const had = known.get(hash);
    if (had !== undefined) return had;
    if (visiting.has(hash)) return null; // an undo: this version came back later
    const ways = made.get(hash) ?? [];
    let text = ways.find((e) => e.text !== undefined)?.text ?? null;
    visiting.add(hash);
    for (const e of ways) {
      if (text !== null) break;
      const from = e.base && e.diff ? get(e.base) : null;
      if (from !== null) text = applyDiff(from, e.diff!);
    }
    visiting.delete(hash);
    if (text !== null) known.set(hash, text);
    return text;
  };
  return get;
}

// A full copy is stored now and then, so rebuilding a version never replays a
// long chain, and one damaged line can't take every later version with it.
const FULL_EVERY = 50;

/** The edit that takes the log from its latest version to `text`. */
export function editEvent(
  events: LogEvent[],
  text: string,
  e: Omit<EditEvent, "type" | "text" | "base" | "diff">,
): EditEvent {
  const edits = editsOf(events);
  const last = edits[edits.length - 1];
  const ts = last && e.ts <= last.ts ? after(last.ts, new Date(e.ts)) : e.ts;
  const full: EditEvent = { ...e, ts, type: "edit", text };
  if (!last) return full;
  let chain = 0;
  for (let i = edits.length - 1; i >= 0 && edits[i].text === undefined; i--) chain++;
  const before = chain + 1 < FULL_EVERY ? versions(events)(last.hash) : null;
  if (before === null) return full;
  const diff = diffTexts(before, text);
  if (JSON.stringify(diff).length > text.length || applyDiff(before, diff) !== text) return full;
  return { ...e, ts, type: "edit", base: last.hash, diff };
}
