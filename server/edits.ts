// The user's own edits, made by typing in the editor rather than in a comment,
// reach the Claude session watching the file as a diff once they pause. That
// way Claude can fix knock-on effects (a renamed term still used elsewhere, a
// step that now contradicts another) without being tagged.
//
// Only browser saves count as the user's edits. Disk changes from anywhere
// else (Claude's Edit tool, mostly) are not sent: Claude knows its own edits.
// When one lands while user edits are pending, the user's edits so far are
// set aside as their own part, diffed against the file as it was then, so the
// diff never shows Claude's change as if the user made it.
//
// A save restarts the quiet timer, so a burst of typing goes as one message.
// `maxWaitMs` caps how long steady typing can hold one back.

import DiffMatchPatch from "diff-match-patch";

type Pending = {
  /** The text the current part is diffed from */
  baseline: string;
  /** Earlier parts, closed off by a change that wasn't the user's */
  parts: string[];
  first: number;
  timer: ReturnType<typeof setTimeout>;
};

export type EditNotifierOptions = {
  quietMs: number;
  maxWaitMs: number;
  /** Whether a Claude session watches the file now */
  isWatched: (path: string) => boolean;
  /** Sends the diff parts for a file. Resolves to whether anyone got them. */
  send: (path: string, parts: string[]) => Promise<boolean>;
};

export class EditNotifier {
  /** The file's text on disk as last seen, per file */
  private known = new Map<string, string>();
  private pending = new Map<string, Pending>();

  constructor(private opts: EditNotifierOptions) {}

  get enabled(): boolean {
    return this.opts.quietMs > 0;
  }

  /** The file's text on disk, read for another reason (opening it). */
  seen(path: string, text: string): void {
    const before = this.known.get(path);
    if (before === undefined && !this.pending.has(path)) this.known.set(path, text);
    else if (before !== text) this.otherChanged(path, text);
  }

  /** The editor saved the user's text. */
  userSaved(path: string, text: string): void {
    const before = this.known.get(path);
    this.known.set(path, text);
    if (!this.enabled || !this.opts.isWatched(path)) return;
    let p = this.pending.get(path);
    if (!p) {
      // Not seen before: nothing to diff against, so it starts from here.
      if (before === undefined) return;
      p = { baseline: before, parts: [], first: Date.now(), timer: undefined! };
      this.pending.set(path, p);
    }
    clearTimeout(p.timer);
    const wait = Math.max(0, Math.min(this.opts.quietMs, p.first + this.opts.maxWaitMs - Date.now()));
    p.timer = setTimeout(() => void this.flush(path), wait);
  }

  /** The file changed on disk, not by a browser save (Claude's edit, or another editor). */
  otherChanged(path: string, text: string): void {
    const before = this.known.get(path);
    this.known.set(path, text);
    const p = this.pending.get(path);
    if (!p || before === undefined) return;
    const part = lineDiff(p.baseline, before);
    if (part) p.parts.push(part);
    p.baseline = text;
  }

  /** Sends what's pending for a file now. Resolves to whether anything went and was received. */
  async flush(path: string): Promise<boolean> {
    const p = this.pending.get(path);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(path);
    const last = lineDiff(p.baseline, this.known.get(path) ?? p.baseline);
    const parts = last ? [...p.parts, last] : p.parts;
    if (!parts.length) return false;
    return this.opts.send(path, parts);
  }

  /** Paths with edits waiting to be sent (for tests and status). */
  pendingPaths(): string[] {
    return [...this.pending.keys()];
  }

  dispose(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}

const dmp = new DiffMatchPatch();

type LineOp = { op: " " | "-" | "+"; text: string; newNo: number };

function splitLines(s: string): string[] {
  const lines = s.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

/**
 * A line diff of two texts, as hunks headed `@@ line N @@` (N counts lines in
 * `after`), with unchanged lines prefixed "  ", removed "- " and added "+ ".
 * Empty when they're the same. Long unchanged lines are clipped, and the whole
 * diff is clipped at `maxChars`.
 */
export function lineDiff(before: string, after: string, context = 2, maxChars = 6000): string {
  // A last line with and without its newline are the same line here.
  const eol = (s: string) => (s && !s.endsWith("\n") ? `${s}\n` : s);
  if (eol(before) === eol(after)) return "";
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(eol(before), eol(after));
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);

  const ops: LineOp[] = [];
  let newNo = 1;
  for (const [kind, text] of diffs) {
    const op = kind === 0 ? " " : kind < 0 ? "-" : "+";
    for (const line of splitLines(text)) {
      ops.push({ op, text: line, newNo });
      if (op !== "-") newNo++;
    }
  }
  const changed = ops.flatMap((o, i) => (o.op === " " ? [] : [i]));
  if (!changed.length) return ""; // only a trailing newline differs

  // Changes closer together than twice the context share a hunk.
  const hunks: [number, number][] = [];
  for (const i of changed) {
    const from = Math.max(0, i - context);
    const to = Math.min(ops.length - 1, i + context);
    const last = hunks[hunks.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else hunks.push([from, to]);
  }

  const out: string[] = [];
  for (const [from, to] of hunks) {
    out.push(`@@ line ${ops[from].newNo} @@`);
    for (let i = from; i <= to; i++) {
      const o = ops[i];
      out.push(`${o.op} ${o.op === " " ? clip(o.text, 200) : o.text}`);
    }
  }
  const text = out.join("\n");
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n... (diff clipped at ${maxChars} characters; read the file for the rest)`
    : text;
}

/** The message a watching Claude session receives for the user's direct edits. */
export function formatEditsForClaude(
  parts: string[],
  display: string,
  path: string,
  cli: string,
): string {
  const lines = [
    `[editor] The user edited ${display} directly in the editor (typing, not a comment). This is a notice, not a request.`,
    `File: ${path}`,
    parts.length === 1
      ? "Their changes, as a diff of the markdown file (- removed, + added; line numbers are in the file as it is now):"
      : `Their changes came in ${parts.length} parts, with other edits to the file (yours, most likely) in between. Each part is diffed against the file as it was then (- removed, + added):`,
  ];
  parts.forEach((p, k) => {
    if (parts.length > 1) lines.push(`--- part ${k + 1} ---`);
    lines.push(p);
  });
  lines.push(
    `If their edit is a request addressed to you (for example "please add an item here"), treat it like a comment: if it only changes this doc, do it, replacing the request with the result. If it reaches outside the doc (code changes, other files), don't do it yet: start a thread on it proposing what you'd do, and wait for the user's thumbs-up on that message, which is their go-ahead.`,
    `Otherwise: usually do nothing. Act only on knock-on effects of their edit elsewhere in the file: a term or name they changed that's still used the old way, a step, number or claim that now contradicts another section, a cross-reference that broke. Don't rework the text they just wrote, and don't finish or polish half-written sentences: they may still be typing. If you disagree with a change or have a question about it, start a comment thread on it (\`${cli} comment ${path} "<quoted text, as rendered>" "<your comment>"\`) instead of editing. If nothing needs doing, end your turn with a few words at most.`,
  );
  return lines.join("\n");
}
