// Partial Pangram checks (Jesse, 2026-09-27, to cut cost, since Pangram
// bills per word submitted): an automatic re-check sends only the paragraphs
// around the edit (at least MIN_CHUNK_WORDS of them), then splices the
// returned windows into the previous check. Windows outside the re-scored
// stretch keep their old scores, clipped at its edges.
//
// This is an approximation. Pangram scores a passage in the context of its
// neighbours, so a spliced result can drift from what a full check of the
// same text would say. Manual checks (⌘⇧P, "Check again") always score the
// whole document.

import type { PangramWindow } from "../shared/types";

/** Pangram's inference windows are about 400 words; less gives a weak signal. */
export const MIN_CHUNK_WORDS = 400;
/** Above this share of the document, a partial check isn't worth it. */
export const MAX_CHUNK_SHARE = 0.6;

export function countWords(s: string): number {
  return (s.match(/\S+/g) ?? []).length;
}

/** The stretch of the new text to re-score, as [start, end) offsets. */
export type ChunkPlan = { start: number; end: number };

function paragraphs(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const re = /\n\n+/g;
  let start = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push({ start, end: m.index });
    start = m.index + m[0].length;
  }
  out.push({ start, end: text.length });
  return out;
}

/**
 * Picks whole paragraphs around the changed stretch until they hold at least
 * MIN_CHUNK_WORDS words. Returns null when nothing changed or when the chunk
 * would be more than MAX_CHUNK_SHARE of the document (a full check then).
 * Everything outside the chunk is identical in the old and new text.
 */
export function planChunk(oldText: string, newText: string): ChunkPlan | null {
  if (oldText === newText) return null;
  const max = Math.min(oldText.length, newText.length);
  let p = 0;
  while (p < max && oldText[p] === newText[p]) p++;
  let s = 0;
  while (s < max - p && oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]) {
    s++;
  }
  const newEnd = newText.length - s;
  const paras = paragraphs(newText);
  const lastStartingBy = (pos: number) => {
    let k = 0;
    while (k + 1 < paras.length && paras[k + 1].start <= pos) k++;
    return k;
  };
  let a = lastStartingBy(p);
  let b = lastStartingBy(Math.max(p, newEnd - 1));
  const span = () => newText.slice(paras[a].start, Math.max(paras[b].end, newEnd));
  let grow = 0;
  while (countWords(span()) < MIN_CHUNK_WORDS && (a > 0 || b < paras.length - 1)) {
    // Alternate sides, so the edit sits near the middle of the chunk.
    if ((grow++ % 2 === 0 && b < paras.length - 1) || a === 0) b++;
    else a--;
  }
  const plan = { start: paras[a].start, end: Math.max(paras[b].end, newEnd) };
  const total = countWords(newText);
  if (countWords(newText.slice(plan.start, plan.end)) > MAX_CHUNK_SHARE * total) return null;
  return plan;
}

/**
 * The new document's windows: the old ones before and after the chunk
 * (clipped at its edges, shifted by the length change) around the chunk's
 * own windows. Null unless the result tiles the new text exactly.
 */
export function spliceWindows(
  oldWindows: PangramWindow[],
  oldLength: number,
  newLength: number,
  plan: ChunkPlan,
  chunkWindows: PangramWindow[],
): PangramWindow[] | null {
  const delta = newLength - oldLength;
  const oldChunkEnd = plan.end - delta;
  const out: PangramWindow[] = [];
  for (const w of oldWindows) {
    if (w.start < plan.start) out.push({ ...w, end: Math.min(w.end, plan.start) });
  }
  for (const w of chunkWindows) {
    out.push({ ...w, start: w.start + plan.start, end: w.end + plan.start });
  }
  for (const w of oldWindows) {
    if (w.end > oldChunkEnd) {
      out.push({ ...w, start: Math.max(w.start, oldChunkEnd) + delta, end: w.end + delta });
    }
  }
  let cursor = 0;
  for (const w of out) {
    if (w.start !== cursor || w.end <= w.start) return null;
    cursor = w.end;
  }
  return cursor === newLength ? out : null;
}

/**
 * Document-level fractions and verdict from windows. Pangram's fractions are
 * each label's share of the characters (checked against stored results). The
 * verdict cut-offs are inferred from 56 cached results (2026-09-27): Human
 * at up to 10% AI, AI from 80%, Mixed in between.
 */
export function summarizeWindows(
  windows: PangramWindow[],
  length: number,
): { verdict: string; fractionAi: number; fractionAiAssisted: number; fractionHuman: number } {
  let ai = 0;
  let assisted = 0;
  for (const w of windows) {
    const n = w.end - w.start;
    const label = w.label ?? "";
    if (/assist/i.test(label)) assisted += n;
    else if (/\bai\b/i.test(label) || (!label && w.score >= 0.5)) ai += n;
  }
  const fractionAi = length ? ai / length : 0;
  const fractionAiAssisted = length ? assisted / length : 0;
  const aiish = fractionAi + fractionAiAssisted;
  const verdict =
    aiish <= 0.1 ? "Human" : aiish >= 0.8 ? (assisted > ai ? "AI-Assisted" : "AI") : "Mixed";
  return { verdict, fractionAi, fractionAiAssisted, fractionHuman: 1 - aiish };
}
