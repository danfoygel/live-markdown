// The rendered diff's text, read back from the DOM, so comments made in the
// diff anchor to the same text the editor shows.
//
// Each side is read separately: the new side is what's in the file now
// (unchanged and inserted text), the old side what the baseline had
// (unchanged and removed text). DiffView marks the DOM for this: `data-side`
// (old/new, else both), `data-del` on removed text, `data-block` on each
// block (blocks are joined by a blank line, as in the editor's plain text),
// and `data-skip` on everything that isn't document text (list markers,
// buttons, the block being edited).
//
// The new side's text is close to the editor's plain text but not identical
// (an image reads as "[alt]" here, folded stretches are missing), so offsets
// are carried between the two through a character diff.

import DiffMatchPatch from "diff-match-patch";

export type Seg = { node: Text; off: number; len: number; del: boolean };
export type SideText = { text: string; segs: Seg[]; byNode: Map<Text, Seg> };
export type DiffText = { old: SideText; new: SideText };

type Side = "old" | "new" | "both";

export function readDiffText(root: HTMLElement): DiffText {
  const mk = () => ({
    text: "",
    segs: [] as Seg[],
    byNode: new Map<Text, Seg>(),
    pending: false,
  });
  const sides = { old: mk(), new: mk() };
  const of = (s: Side) => (s === "both" ? [sides.old, sides.new] : [sides[s]]);
  const emit = (s: Side, str: string, node: Text | null, del: boolean) => {
    for (const st of of(s)) {
      if (st.pending && st.text) st.text += "\n\n";
      st.pending = false;
      if (node) {
        const seg = { node, off: st.text.length, len: str.length, del: del && st === sides.old };
        st.segs.push(seg);
        st.byNode.set(node, seg);
      }
      st.text += str;
    }
  };
  const visit = (node: Node, side: Side, del: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node as Text;
      if (t.data) emit(side, t.data, t, del);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.dataset.skip !== undefined) return;
    const s = (el.dataset.side as Side | undefined) ?? side;
    const d = del || el.dataset.del !== undefined;
    const block = el.dataset.block !== undefined;
    if (block) for (const st of of(s)) st.pending = true;
    if (el.tagName === "BR") emit(s, "\n", null, d);
    for (const c of el.childNodes) visit(c, s, d);
    if (block) for (const st of of(s)) st.pending = true;
  };
  visit(root, "both", false);
  const done = (st: ReturnType<typeof mk>): SideText => ({
    text: st.text,
    segs: st.segs,
    byNode: st.byNode,
  });
  return { old: done(sides.old), new: done(sides.new) };
}

// React updates a text node in place when its text changes, so a map read
// before a re-render can record more characters than the node now holds, or
// hold a node that has left the page. A Range offset past a node's end throws
// (IndexSizeError), and so does comparing against a node in another tree, so
// every DOM call below goes through these two.
const attached = (s: Seg) => s.node.isConnected;
const liveLen = (s: Seg) => Math.min(s.len, s.node.length);

/**
 * Offset in a side's text of a DOM point. A point outside that side's text
 * (in a button, or in the other side's text) goes to the next text after it
 * (`start`) or the end of the text before it (`end`).
 */
export function pointOffset(
  st: SideText,
  node: Node,
  offset: number,
  edge: "start" | "end",
): number {
  const own = node.nodeType === Node.TEXT_NODE ? st.byNode.get(node as Text) : undefined;
  if (own) return own.off + Math.min(offset, own.len);
  const r = document.createRange();
  r.setStart(node, offset);
  r.collapse(true);
  if (edge === "start") {
    for (const s of st.segs) if (attached(s) && r.comparePoint(s.node, 0) >= 0) return s.off;
    return st.text.length;
  }
  let out = 0;
  for (const s of st.segs) {
    if (!attached(s)) continue;
    if (r.comparePoint(s.node, liveLen(s)) > 0) break;
    out = s.off + s.len;
  }
  return out;
}

/** The span of a side's text inside an element, or null when it holds none. */
export function elementRange(st: SideText, el: Element): [number, number] | null {
  let from = -1;
  let to = -1;
  for (const s of st.segs) {
    if (!el.contains(s.node)) {
      if (from >= 0) break;
      continue;
    }
    if (from < 0) from = s.off;
    to = s.off + s.len;
  }
  return from < 0 ? null : [from, to];
}

/**
 * DOM ranges covering [from, to) of a side's text, one per text node. A node
 * that has since shrunk gives what's left of its part, and one that has left
 * the page gives nothing.
 */
export function domRanges(st: SideText, from: number, to: number): Range[] {
  const out: Range[] = [];
  for (const s of st.segs) {
    if (!attached(s)) continue;
    const a = Math.max(from, s.off);
    const b = Math.min(to, s.off + liveLen(s));
    if (a >= b) continue;
    const r = document.createRange();
    r.setStart(s.node, a - s.off);
    r.setEnd(s.node, b - s.off);
    out.push(r);
  }
  return out;
}

/** The screen rectangle of an offset in a side's text (for placing a card). */
export function rectAt(st: SideText, at: number): DOMRect | null {
  const s = st.segs.find((x) => at <= x.off + x.len) ?? st.segs[st.segs.length - 1];
  if (!s || !attached(s)) return null;
  const r = document.createRange();
  r.setStart(s.node, Math.max(0, Math.min(at - s.off, liveLen(s))));
  r.collapse(true);
  const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
  return rect.height ? rect : (s.node.parentElement?.getBoundingClientRect() ?? null);
}

/** The text under a screen point, as a DOM point. */
export function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  if ("caretPositionFromPoint" in document) {
    const p = document.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  const d = document as Document & { caretRangeFromPoint?(x: number, y: number): Range | null };
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

// ---------------------------------------------------------------------------
// Offsets between two similar texts
// ---------------------------------------------------------------------------

export type OffsetMap = {
  /** a offset -> b offset (an offset in text only a has goes to where it was) */
  forward(i: number): number;
  /** b offset -> a offset */
  back(i: number): number;
  /**
   * An a range in b, covering only the characters both texts share, so text
   * only one side has never leaks in at the ends. Empty, at the spot, when
   * none are shared.
   */
  forwardRange(from: number, to: number): [number, number];
  backRange(from: number, to: number): [number, number];
};

const dmp = new DiffMatchPatch();
// The two texts are nearly the same, so this is quick; the cap keeps a
// pathological pair from stalling a render.
dmp.Diff_Timeout = 0.5;

function rangeThrough(diffs: DiffMatchPatch.Diff[], from: number, to: number): [number, number] {
  let a = 0;
  let b = 0;
  let start = -1;
  let end = -1;
  for (const [op, s] of diffs) {
    if (op === 0) {
      const lo = Math.max(from, a);
      const hi = Math.min(to, a + s.length);
      if (lo < hi) {
        if (start < 0) start = b + (lo - a);
        end = b + (hi - a);
      }
      a += s.length;
      b += s.length;
    } else if (op < 0) a += s.length;
    else b += s.length;
    if (a >= to) break;
  }
  if (start >= 0) return [start, end];
  const at = dmp.diff_xIndex(diffs, from);
  return [at, at];
}

export function offsetMap(a: string, b: string): OffsetMap {
  const diffs = dmp.diff_main(a, b, false);
  const rev = diffs.map(([op, s]): DiffMatchPatch.Diff => [-op, s]);
  return {
    forward: (i) => dmp.diff_xIndex(diffs, i),
    back: (i) => dmp.diff_xIndex(rev, i),
    forwardRange: (from, to) => rangeThrough(diffs, from, to),
    backRange: (from, to) => rangeThrough(rev, from, to),
  };
}

/**
 * Like offsetMap, but `a` is known to stand for the span [from, to) of `b`
 * (one section of the document), so the character diff only looks there and
 * a near-copy elsewhere in `b` (another offer email, say) can't pull offsets
 * into the wrong section. Offsets on `b`'s side stay `b`'s own.
 */
export function offsetMapInto(a: string, b: string, from: number, to: number): OffsetMap {
  const inner = offsetMap(a, b.slice(from, to));
  const local = (i: number) => Math.max(0, Math.min(to - from, i - from));
  return {
    forward: (i) => inner.forward(i) + from,
    back: (i) => inner.back(local(i)),
    forwardRange: (f, t) => {
      const [x, y] = inner.forwardRange(f, t);
      return [x + from, y + from];
    },
    backRange: (f, t) => inner.backRange(local(f), local(t)),
  };
}

/** Where `needle` occurs in `text` closest to `near`, within a window. */
export function findNear(
  text: string,
  needle: string,
  near: number,
  window = 400,
): [number, number] | null {
  if (!needle) return null;
  let best: { at: number; d: number } | null = null;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    const d = Math.min(Math.abs(i - near), Math.abs(i + needle.length - near));
    if (d <= Math.max(window, needle.length) && (!best || d < best.d)) best = { at: i, d };
  }
  const found = best as { at: number } | null;
  return found ? [found.at, found.at + needle.length] : null;
}
