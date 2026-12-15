// Text matching for ⌘F, shared by the editor, the diff views and raw mode.
// Case-insensitive, and curly quotes and non-breaking spaces match their plain
// forms, so typing ' finds ’. Folding never changes a string's length, so
// offsets in the folded text are offsets in the original.

const FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  " ": " ",
};

export function foldText(s: string): string {
  const lower = s.toLowerCase();
  const base =
    lower.length === s.length
      ? lower
      : // A few characters lowercase to two (İ), so fold those one at a time.
        [...s].map((c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join("");
  return base.replace(/[‘’“” ]/g, (c) => FOLD[c]);
}

/** Start offsets of the non-overlapping matches of `query` in `text`. */
export function matchOffsets(text: string, query: string): number[] {
  const q = foldText(query);
  if (!q) return [];
  const t = foldText(text);
  const out: number[] = [];
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) out.push(i);
  return out;
}

/** The match to start on: the first at or after `from`, wrapping to the first. */
export function firstFrom<T>(items: T[], isAfter: (item: T) => boolean): number {
  if (!items.length) return -1;
  const i = items.findIndex(isAfter);
  return i < 0 ? 0 : i;
}

/** Scrolls `scroller` so `rect` is in view, centering it only when it is out of view. */
export function scrollRectIntoView(scroller: Element | null, rect: DOMRect | null) {
  if (!scroller || !rect || (!rect.width && !rect.height && !rect.top)) return;
  const box = scroller.getBoundingClientRect();
  const margin = 60;
  if (rect.top >= box.top + margin && rect.bottom <= box.bottom - margin) return;
  scroller.scrollBy({ top: rect.top - box.top - box.height / 2 + rect.height / 2 });
}
