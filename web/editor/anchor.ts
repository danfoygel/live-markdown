// Comment anchors: the quoted text plus 32 characters of context on each
// side. Re-anchoring after an edit finds the best exact match (scored by how
// much context still matches and how close it is to where it was), falling
// back to a fuzzy match, and reports the thread as detached if both fail.
//
// A comment on removed text (made in the diff view) has no quote in the
// current text, so its anchor is a point: the context on each side of where
// the text was removed, located as a zero-width range.

import DiffMatchPatch from "diff-match-patch";
import type { Anchor } from "../../shared/types";
import type { PlainText } from "./plaintext";

const CONTEXT = 32;

export function makeAnchor(pt: PlainText, from: number, to: number): Anchor {
  return {
    exact: pt.text.slice(from, to),
    prefix: pt.text.slice(Math.max(0, from - CONTEXT), from),
    suffix: pt.text.slice(to, to + CONTEXT),
    start: from,
  };
}

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

const dmp = new DiffMatchPatch();
dmp.Match_Threshold = 0.35;
dmp.Match_Distance = 5000;

/** An anchor for the spot at `at` where `removed` text used to be. */
export function makePointAnchor(
  pt: PlainText,
  at: number,
  removed: string,
  removedFrom?: string,
): Anchor {
  return {
    exact: "",
    prefix: pt.text.slice(Math.max(0, at - CONTEXT), at),
    suffix: pt.text.slice(at, at + CONTEXT),
    start: at,
    removed,
    ...(removedFrom ? { removedFrom } : {}),
  };
}

// Where a point anchor sits now: both sides of context together, else the
// end of the prefix or the start of the suffix (closest to where it was),
// else a fuzzy match of the prefix.
function locatePoint(text: string, a: Anchor): number | null {
  let best: { at: number; d: number } | null = null;
  const scan = (needle: string, shift: number) => {
    if (!needle) return;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
      const d = Math.abs(i + shift - a.start);
      if (!best || d < best.d) best = { at: i + shift, d };
    }
  };
  scan(a.prefix + a.suffix, a.prefix.length);
  if (!best) scan(a.prefix, a.prefix.length);
  if (!best) scan(a.suffix, 0);
  const found = best as { at: number } | null;
  if (found) return found.at;
  if (!a.prefix && !a.suffix) return text ? null : 0;
  const probe = a.prefix ? a.prefix.slice(-32) : a.suffix.slice(0, 32);
  const near = Math.max(0, Math.min(a.start - (a.prefix ? probe.length : 0), text.length));
  const idx = dmp.match_main(text, probe, near);
  if (idx < 0) return null;
  return a.prefix ? idx + probe.length : idx;
}

/**
 * Where an anchor is now. `lost` means its quote is gone (deleted or rewritten
 * past a fuzzy match), so this is the point where it was, found from the text
 * that was around it: the comment stays near its place instead of detaching
 * (the user asked for this, 2026-12-22).
 */
export type Located = { from: number; to: number; lost?: boolean };

export function locate(pt: PlainText, a: Anchor): Located | null {
  const found = locateQuote(pt, a);
  if (found || !a.exact) return found;
  const at = locatePoint(pt.text, a);
  return at === null ? null : { from: at, to: at, lost: true };
}

function locateQuote(pt: PlainText, a: Anchor): Located | null {
  const text = pt.text;
  if (!a.exact) {
    if (a.removed === undefined) return null;
    const at = locatePoint(text, a);
    return at === null ? null : { from: at, to: at };
  }
  let best: { idx: number; score: number } | null = null;
  for (let idx = text.indexOf(a.exact); idx >= 0; idx = text.indexOf(a.exact, idx + 1)) {
    const before = text.slice(Math.max(0, idx - CONTEXT), idx);
    const after = text.slice(idx + a.exact.length, idx + a.exact.length + CONTEXT);
    const score =
      commonSuffix(before, a.prefix) +
      commonPrefix(after, a.suffix) -
      Math.abs(idx - a.start) / 1000;
    if (!best || score > best.score) best = { idx, score };
  }
  if (best) return { from: best.idx, to: best.idx + a.exact.length };
  // Fuzzy: find the start of the quote near where it was, then accept it if
  // the text there still mostly matches.
  const probe = a.exact.slice(0, 32);
  const idx = dmp.match_main(text, probe, Math.min(a.start, text.length));
  if (idx < 0) return null;
  const candidate = text.slice(idx, idx + a.exact.length);
  const diffs = dmp.diff_main(a.exact, candidate);
  const distance = dmp.diff_levenshtein(diffs);
  if (distance / Math.max(1, a.exact.length) > 0.4) return null;
  return { from: idx, to: idx + candidate.length };
}
