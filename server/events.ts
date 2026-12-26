// What the editor tells a watching Claude session, kept here in full while
// the session's inbox gets one line pointing at it. Every inbox message shows
// in the session's chat as a card, and full comments, diffs and instructions
// made the chat unusable (2026-12-22). Claude reads the full text with
// `cli.ts event <id>`, which shows as a collapsed tool call instead.
//
// Kept across restarts, so a notice sent just before one still resolves. Only
// the latest MAX are kept.

import type { Deliveries, Delivery } from "../shared/types";
import { randomId, readJSON, writeJSON } from "./store";

export type EditorEvent = {
  id: string;
  path: string;
  text: string;
  at: string;
  /** The thread it's about, for a comment, a reply or a thumbs-up */
  thread?: string;
  /** The proposals it's about */
  proposals?: string[];
  /** It's the user's direct edits */
  edit?: boolean;
  /** When a session's inbox took the notice */
  sentAt?: string;
  /** When Claude read the full text, or acted on the thread */
  seenAt?: string;
};

/** What an event is about, for the editor's sent and seen marks. */
export type EventAbout = Pick<EditorEvent, "thread" | "proposals" | "edit">;

const MAX = 200;

export class EventLog {
  private list: EditorEvent[];

  constructor(private store: string | null) {
    this.list = store ? readJSON<EditorEvent[]>(store, []) : [];
  }

  add(path: string, text: string, about: EventAbout = {}): EditorEvent {
    const ev = { id: randomId("ev"), path, text, at: new Date().toISOString(), ...about };
    this.list.push(ev);
    if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX);
    this.save();
    return ev;
  }

  private save(): void {
    if (this.store) writeJSON(this.store, this.list);
  }

  /** An inbox took the notice. It has no way to say whether Claude got it. */
  sent(id: string): void {
    const ev = this.get(id);
    if (!ev) return;
    ev.sentAt = new Date().toISOString();
    this.save();
  }

  /** Claude read the event. False when that was already known, or there's no such event. */
  seen(id: string): boolean {
    const ev = this.get(id);
    if (!ev || ev.seenAt) return false;
    ev.seenAt = new Date().toISOString();
    this.save();
    return true;
  }

  /** Claude acted on a thread or proposal, so it has seen what was sent about it. */
  seenThread(id: string): boolean {
    const unseen = this.list.filter(
      (e) => (e.thread === id || e.proposals?.includes(id)) && e.sentAt && !e.seenAt,
    );
    return unseen.filter((e) => this.seen(e.id)).length > 0;
  }

  /**
   * The marks for one file: the latest notice sent about each thread, and
   * about the user's edits. `unseenSince` is when Claude last seemed to stop
   * reading: the oldest notice sent after the last one it saw. Notices sent
   * before `watchedSince` went to an earlier session, and don't count.
   */
  deliveries(path: string, watchedSince = 0): Deliveries {
    const sent = this.list.filter((e) => e.path === path && e.sentAt);
    const mark = (e: EditorEvent): Delivery => ({ sentAt: e.sentAt!, seenAt: e.seenAt });
    const threads: Record<string, Delivery> = {};
    let edit: Delivery | null = null;
    for (const e of sent) {
      if (e.thread) threads[e.thread] = mark(e);
      for (const id of e.proposals ?? []) threads[id] = mark(e);
      if (e.edit) edit = mark(e);
    }
    const lastSeen = sent.findLastIndex((e) => e.seenAt);
    const unseen = sent.slice(lastSeen + 1).find((e) => Date.parse(e.sentAt!) >= watchedSince);
    return { threads, edit, unseenSince: unseen?.sentAt ?? null };
  }

  get(id: string): EditorEvent | undefined {
    return this.list.find((e) => e.id === id);
  }
}

const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 3)}...` : flat;
};

/** A quoted, one-line preview of what the user wrote. */
export const preview = (s: string, n = 80) => `"${clip(s, n)}"`;

/** The one line an inbox gets for an event. */
export function notice(summary: string, id: string, cli: string): string {
  return `${summary}. Details: \`${cli} event ${id}\``;
}

/** "+3 -1 lines" for a set of diff parts from edits.ts. */
export function diffSize(parts: string[]): string {
  let added = 0;
  let removed = 0;
  for (const line of parts.join("\n").split("\n")) {
    if (line.startsWith("+ ")) added++;
    else if (line.startsWith("- ")) removed++;
  }
  return `+${added} -${removed} line${added + removed === 1 ? "" : "s"}`;
}
