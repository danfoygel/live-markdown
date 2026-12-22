// What the editor tells a watching Claude session, kept here in full while
// the session's inbox gets one line pointing at it. Every inbox message shows
// in the session's chat as a card, and full comments, diffs and instructions
// made the chat unusable (2026-12-22). Claude reads the full text with
// `cli.ts event <id>`, which shows as a collapsed tool call instead.
//
// Kept across restarts, so a notice sent just before one still resolves. Only
// the latest MAX are kept.

import { randomId, readJSON, writeJSON } from "./store";

export type EditorEvent = { id: string; path: string; text: string; at: string };

const MAX = 200;

export class EventLog {
  private list: EditorEvent[];

  constructor(private store: string | null) {
    this.list = store ? readJSON<EditorEvent[]>(store, []) : [];
  }

  add(path: string, text: string): EditorEvent {
    const ev = { id: randomId("ev"), path, text, at: new Date().toISOString() };
    this.list.push(ev);
    if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX);
    if (this.store) writeJSON(this.store, this.list);
    return ev;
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
