// ⌘F over rendered DOM (the diff views). Each block's text is matched as a
// whole, so a word split across marks or inline diff spans still matches, and
// matches are painted with the CSS Custom Highlight API, which leaves the DOM
// React owns alone. Buttons (Undo, folds) and list markers are skipped.

import { matchOffsets } from "./findText";

const SKIP = "button, .d-marker, [data-find-skip]";

export function domMatches(root: Element, query: string): Range[] {
  const out: Range[] = [];
  if (!query) return out;
  // The nearest ancestor that isn't inline, which bounds what one match can span.
  const blocks = new Map<Element, Element>();
  const blockOf = (el: Element): Element => {
    const hit = blocks.get(el);
    if (hit) return hit;
    const b =
      el === root || !el.parentElement || getComputedStyle(el).display !== "inline"
        ? el
        : blockOf(el.parentElement);
    blocks.set(el, b);
    return b;
  };

  let nodes: Text[] = [];
  let starts: number[] = [];
  let text = "";
  let block: Element | null = null;
  // The text node and offset holding character `at`; `end` picks the node a
  // match ends in when `at` falls on a boundary between two nodes.
  const point = (at: number, end: boolean): [Text, number] => {
    let k = 0;
    while (k + 1 < nodes.length && (end ? starts[k + 1] < at : starts[k + 1] <= at)) k++;
    return [nodes[k], at - starts[k]];
  };
  const flush = () => {
    if (text && block?.checkVisibility?.() !== false) {
      for (const i of matchOffsets(text, query)) {
        const r = document.createRange();
        r.setStart(...point(i, false));
        r.setEnd(...point(i + query.length, true));
        out.push(r);
      }
    }
    nodes = [];
    starts = [];
    text = "";
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.nodeValue && n.parentElement && !n.parentElement.closest(SKIP)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const b = blockOf(n.parentElement!);
    if (b !== block) {
      flush();
      block = b;
    }
    starts.push(text.length);
    nodes.push(n as Text);
    text += n.nodeValue;
  }
  flush();
  return out;
}

/** Paints `ranges`, with `current` on top. An empty list clears both. */
export function paintMatches(ranges: Range[], current: number) {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  if (!ranges.length) {
    CSS.highlights.delete("find-hit");
    CSS.highlights.delete("find-current");
    return;
  }
  const all = new Highlight(...ranges);
  all.priority = 2;
  const cur = new Highlight(...(ranges[current] ? [ranges[current]] : []));
  cur.priority = 3;
  CSS.highlights.set("find-hit", all);
  CSS.highlights.set("find-current", cur);
}
