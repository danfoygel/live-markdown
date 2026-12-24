// Comments reach an idle Claude Code session through its inbox socket: the
// Unix socket every session binds for cross-session messaging, where a message
// starts a new turn when the session is idle
// (https://code.claude.com/docs/en/cross-session-messaging.md, "The session's
// inbox socket"). The session registers its socket once (`cli.ts open` or
// `cli.ts watch`) and holds nothing open, so the desktop app shows it as idle
// while it waits. The older route, a Monitor on /claude/ws, still works.
//
// The line format is the one Claude Code prints in its own debug log
// ("[uds-messaging] Inject messages ..."), not one the docs page spells out,
// so it can change between versions. The socket never answers, so a post that
// connects and writes is taken as delivered.

import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { readJSON } from "./store";

export type Watcher = {
  socket: string;
  // The socket file's identity when it registered. Socket paths are named by
  // process id, which the OS reuses, so a later session can bind the same
  // path. Its file is a new one, and a post there is refused.
  ino: number;
  born: number;
  token?: string;
  file: string | null;
  since: number;
  label: string;
};

type Identity = { ino: number; born: number };

/** The socket file's identity, or why it can't be a session's inbox. */
export function socketIdentity(path: string): Identity | { error: string } {
  if (!isAbsolute(path)) return { error: "socket path must be absolute" };
  try {
    const s = lstatSync(path);
    if (!s.isSocket()) return { error: `not a socket: ${path}` };
    if (process.getuid && s.uid !== process.getuid())
      return { error: "socket belongs to another user" };
    return { ino: s.ino, born: s.birthtimeMs };
  } catch {
    return { error: `no such socket: ${path}` };
  }
}

function sameSocket(w: Watcher): boolean {
  const id = socketIdentity(w.socket);
  return !("error" in id) && id.ino === w.ino && id.born === w.born;
}

function open(w: Watcher, payload: string | null, timeoutMs: number): Promise<boolean> {
  if (!sameSocket(w)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const sock = connect(w.socket);
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on("error", () => finish(false));
    sock.on("connect", () => {
      if (payload === null) finish(true);
      else sock.end(payload, () => finish(true));
    });
  });
}

/** Whether the session that registered is still there (connects, sends nothing). */
export function alive(w: Watcher, timeoutMs = 1500): Promise<boolean> {
  return open(w, null, timeoutMs);
}

/** The lines one message is sent as: the auth line when there's a token, then the message. */
export function wireLines(text: string, token?: string): string {
  const lines = token ? [JSON.stringify({ type: "auth", token })] : [];
  lines.push(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
  return `${lines.join("\n")}\n`;
}

/** Posts one message to the session. False when its socket is gone or isn't the one registered. */
export function post(w: Watcher, text: string, timeoutMs = 3000): Promise<boolean> {
  return open(w, wireLines(text, w.token), timeoutMs);
}

const SEPARATOR = "\n\n----------\n\n";

// Claude Code throttles a burst of messages to one session and drops repeats,
// and its advice to senders is to batch. So posts to one socket go one at a
// time, at least `gapMs` apart, and whatever queued up in between goes as one
// message, under one header line saying where it's from.
class Outbox {
  private queue: { text: string; resolve: (ok: boolean) => void }[] = [];
  private busy = false;
  private last = 0;
  constructor(
    private watcher: Watcher,
    private gapMs: number,
    private header: string,
  ) {}

  send(text: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.queue.push({ text, resolve });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length) {
      const wait = this.last + this.gapMs - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      const batch = this.queue.splice(0);
      // One-line notices (events.ts) go one per line, under the header or,
      // when there's only one, after it on the same line.
      const oneLine = batch.every((b) => !b.text.includes("\n"));
      const body = batch.map((b) => b.text).join(oneLine ? "\n" : SEPARATOR);
      const sep = oneLine && batch.length === 1 ? " " : "\n";
      const ok = await post(this.watcher, this.header ? `${this.header}${sep}${body}` : body);
      this.last = Date.now();
      for (const b of batch) b.resolve(ok);
    }
    this.busy = false;
  }
}

/** The sessions registered to receive comments, kept across server restarts. */
export class Watchers {
  private list: Watcher[];
  private outboxes = new Map<string, Outbox>();

  constructor(
    private store: string | null,
    private header = "",
    private gapMs = 1500,
  ) {
    this.list = store ? readJSON<Watcher[]>(store, []) : [];
  }

  all(): Watcher[] {
    return [...this.list];
  }

  /** Watchers of a file: those watching it before those watching all files, newest first in each. */
  watching(path: string): Watcher[] {
    return this.list
      .filter((w) => !w.file || w.file === path)
      .sort((a, b) => Number(!!b.file) - Number(!!a.file) || b.since - a.since);
  }

  /** Registers a session for a file, or for all files. One entry per socket and file. */
  add(w: Watcher): void {
    this.list = this.list.filter((x) => !(x.socket === w.socket && x.file === w.file));
    this.list.push(w);
    this.outboxes.delete(w.socket);
    this.persist();
  }

  /** Removes a session's registration for one file, or all of them. Returns how many went. */
  remove(socket: string, file?: string | null): number {
    const before = this.list.length;
    this.list = this.list.filter(
      (w) => !(w.socket === socket && (file === undefined || w.file === file)),
    );
    if (!this.list.some((w) => w.socket === socket)) this.outboxes.delete(socket);
    if (this.list.length !== before) this.persist();
    return before - this.list.length;
  }

  /**
   * Removes every registration that covers a file, all-files ones included, or
   * with no file only the all-files ones. Returns how many went.
   */
  removeWatching(path: string | null): number {
    const covering = path ? this.watching(path) : this.list.filter((w) => !w.file);
    return covering.reduce((n, w) => n + this.remove(w.socket, w.file), 0);
  }

  send(w: Watcher, text: string): Promise<boolean> {
    let box = this.outboxes.get(w.socket);
    if (!box) {
      box = new Outbox(w, this.gapMs, this.header);
      this.outboxes.set(w.socket, box);
    }
    return box.send(text);
  }

  /** Drops registrations whose session has gone. Returns whether any did. */
  async prune(): Promise<boolean> {
    const sockets = [...new Set(this.list.map((w) => w.socket))];
    let changed = false;
    for (const socket of sockets) {
      const w = this.list.find((x) => x.socket === socket);
      if (w && !(await alive(w))) changed = this.remove(socket) > 0 || changed;
    }
    return changed;
  }

  private persist(): void {
    if (!this.store) return;
    // Holds each session's inbox token, so it is never readable by others,
    // not even between the write and a chmod.
    mkdirSync(dirname(this.store), { recursive: true });
    const tmp = `${this.store}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.list, null, 2), { mode: 0o600 });
    renameSync(tmp, this.store);
  }
}
