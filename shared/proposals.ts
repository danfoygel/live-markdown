// Proposed changes, for edit and review modes. A party in review mode doesn't
// change the file: each change is kept as a proposal, the passage's markdown
// before and after, until the other party approves it.
//
// Proposals are anchored in the file's markdown, not in the rendered text that
// comments use, because approving one replaces that exact source. A proposal
// whose passage isn't there word for word is out of date, and is never applied
// to something that merely looks like it.
//
// What the user's editor shows in review mode is the file with their own
// proposals applied: the draft. Saving it works out the proposals again.

import { computeHunks } from "../web/diff/engine";
import { diffTexts, type Splice } from "./companion";
import type { Mode, Proposal } from "./types";

const CONTEXT = 48;
/** How much of the text beside a passage has to match for it to be the same place. */
const ENOUGH = 12;

export type Range = { from: number; to: number };
export type Change = Range & { after: string };
type Anchored = Pick<Proposal, "before" | "prefix" | "suffix" | "start">;

/** The passage at a range of the file, with the text around it. */
export const anchorAt = (text: string, from: number, to: number): Anchored => ({
  before: text.slice(from, to),
  prefix: text.slice(Math.max(0, from - CONTEXT), from),
  suffix: text.slice(to, to + CONTEXT),
  start: from,
});

function sameEnd(text: string, at: number, prefix: string): number {
  let n = 0;
  while (n < prefix.length && n < at && text[at - 1 - n] === prefix[prefix.length - 1 - n]) n++;
  return n;
}
function sameStart(text: string, at: number, suffix: string): number {
  let n = 0;
  while (n < suffix.length && text[at + n] === suffix[n]) n++;
  return n;
}

function* finds(text: string, needle: string): Generator<number> {
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) yield i;
}

/**
 * Where a proposal's passage is now, or null when it's out of date. The same
 * words elsewhere in the file don't count unless the text beside them matches
 * too, so a proposal can't land on another "TODO".
 */
export function locate(text: string, p: Anchored): Range | null {
  const size = p.before.length;
  const at = p.before
    ? [...finds(text, p.before)]
    : [
        ...new Set([
          ...(p.prefix ? [...finds(text, p.prefix)].map((i) => i + p.prefix.length) : [0]),
          ...(p.suffix ? finds(text, p.suffix) : [text.length]),
        ]),
      ];
  let best: { from: number; score: number } | null = null;
  for (const from of at) {
    const left = sameEnd(text, from, p.prefix);
    const right = sameStart(text, from + size, p.suffix);
    // No context on a side means the passage started or ended the file.
    const beside =
      (p.prefix ? left >= Math.min(ENOUGH, p.prefix.length) : from === 0) ||
      (p.suffix ? right >= Math.min(ENOUGH, p.suffix.length) : from + size === text.length);
    if (!beside && !(at.length === 1 && size >= 40)) continue;
    const score = left + right - Math.abs(from - p.start) / 1000;
    if (!best || score > best.score) best = { from, score };
  }
  return best && { from: best.from, to: best.from + size };
}

/** Near where an out-of-date proposal's passage was, and what's there now. */
export function pin(text: string, p: Anchored): Range {
  const nearest = (needle: string, near: number, min = 0) => {
    let best = -1;
    for (const i of finds(text, needle))
      if (i >= min && (best < 0 || Math.abs(i - near) < Math.abs(best - near))) best = i;
    return best;
  };
  const head = p.prefix.slice(-24);
  const tail = p.suffix.slice(0, 24);
  const before = head ? nearest(head, p.start - head.length) : -1;
  const from = !head ? 0 : before < 0 ? -1 : before + head.length;
  const next = tail ? nearest(tail, Math.max(from, 0) + p.before.length, Math.max(from, 0)) : text.length;
  if (from >= 0 && next >= from && next - from <= p.before.length * 4 + 400) return { from, to: next };
  if (from >= 0) return { from, to: from };
  // The text around it changed as well: the paragraph at that point.
  const at = Math.min(p.start, text.length);
  const start = text.lastIndexOf("\n\n", Math.max(0, at - 1));
  const end = text.indexOf("\n\n", at);
  return { from: start < 0 ? 0 : start + 2, to: end < 0 ? text.trimEnd().length : end };
}

/** Whether two ranges take in some of the same text, or are the same point. */
export function overlaps(a: Range, b: Range): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}

/** The changes made to a text. They must not overlap. */
export function applyChanges(text: string, changes: Change[]): string {
  let out = "";
  let at = 0;
  for (const c of [...changes].sort((a, b) => a.from - b.from || a.to - b.to)) {
    out += text.slice(at, c.from) + c.after;
    at = c.to;
  }
  return out + text.slice(at);
}

/** The proposals whose passages are in the text, in order, none overlapping. */
export function placed(text: string, proposals: Proposal[]): (Change & { p: Proposal })[] {
  const out: (Change & { p: Proposal })[] = [];
  for (const p of proposals) {
    const at = locate(text, p);
    if (at && !out.some((x) => overlaps(x, at))) out.push({ ...at, after: p.after, p });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** The file with these proposals applied. Out-of-date ones are left out. */
export const draftOf = (text: string, proposals: Proposal[]) =>
  applyChanges(text, placed(text, proposals));

/**
 * What turns `was` into `now`, one change per paragraph, heading, list item or
 * other block. Applying them all gives exactly `now`.
 */
export function changesBetween(was: string, now: string): Change[] {
  if (was === now) return [];
  // The diff view's hunks say how to undo a change, so the texts go in swapped.
  const blocks = computeHunks(now, was)
    .map((h) => ({ from: h.from, to: h.to, after: h.replacement }))
    .filter((c) => was.slice(c.from, c.to) !== c.after);
  if (blocks.length && applyChanges(was, blocks) === now) return blocks;
  // Something between the blocks changed too, such as blank lines.
  const out: Change[] = [];
  for (const [pos, del, ins] of diffTexts(was, now)) {
    // Whole lines, so a change reads as one.
    const from = was.lastIndexOf("\n", pos - 1) + 1;
    const eol = was.indexOf("\n", Math.max(pos, pos + del));
    const to = eol < 0 ? was.length : eol;
    const last = out.at(-1);
    if (last && from < last.to) {
      // On a line the change before it already covers.
      const done = last as Change & { seen: number };
      last.after += was.slice(done.seen, pos) + ins;
      done.seen = pos + del;
      last.to = Math.max(last.to, to);
    } else out.push({ from, to, after: was.slice(from, pos) + ins, seen: pos + del } as Change);
  }
  return out.map((c) => ({
    from: c.from,
    to: c.to,
    after: c.after + was.slice((c as Change & { seen: number }).seen, c.to),
  }));
}

export const spliceOf = (c: Change): Splice => [c.from, c.to - c.from, c.after];

/**
 * The proposals after the file changed by `splices`, each still on its own
 * passage however alike another one reads. One whose passage changed keeps its
 * old anchor, which is how it shows as out of date.
 */
export function follow(was: string, now: string, splices: Splice[], proposals: Proposal[]): Proposal[] {
  return proposals.map((p) => {
    const at = locate(was, p);
    if (!at) return p;
    let shift = 0;
    for (const [pos, del, ins] of splices) {
      if (overlaps(at, { from: pos, to: pos + del })) return p;
      if (pos + del <= at.from) shift += ins.length - del;
    }
    const from = at.from + shift;
    const moved = anchorAt(now, from, from + p.before.length);
    return moved.before === p.before ? { ...p, ...moved } : p;
  });
}

/** What a save of the user's draft does to the file and to their proposals. */
export function saveDraft(
  file: string,
  draft: string,
  mine: Proposal[],
  mode: Mode,
  create: (p: Anchored & { after: string }) => Proposal,
): { text: string; splices: Splice[]; mine: Proposal[]; withdrawn: Proposal[] } {
  const was = placed(file, mine);
  const reused = new Set<Proposal>();
  const open: Proposal[] = [];
  const direct: Change[] = [];
  for (const c of changesBetween(file, draft)) {
    const hits = was.filter((x) => overlaps(x, c));
    if (!hits.length && mode === "edit") {
      direct.push(c);
      continue;
    }
    // Typing in text that's waiting for approval changes that proposal, in
    // either mode, and never puts the waiting text in the file.
    const now = { ...anchorAt(file, c.from, c.to), after: c.after };
    const same = hits.find((x) => !reused.has(x.p))?.p;
    if (same) reused.add(same);
    open.push(same ? { ...same, ...now } : create(now));
  }
  const text = applyChanges(file, direct);
  const splices = direct.map(spliceOf);
  const stale = mine.filter((p) => !was.some((x) => x.p === p));
  return {
    text,
    splices,
    mine: follow(file, text, splices, [...open, ...stale]),
    withdrawn: was.filter((x) => !reused.has(x.p)).map((x) => x.p),
  };
}
