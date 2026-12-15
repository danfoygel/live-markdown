// The diff's text map against a DOM that has changed since it was read
// (web/diff/textmap.ts). React updates a text node in place, so for one
// render the map can record more characters than a node holds. On 2026-11-23
// that blanked the page: a comment's range ran past the end of a line Claude
// had just shortened, and `Range.setEnd` threw inside a layout effect.
//
// There's no DOM in these tests, so this file stands one up with the two
// rules that matter here, both taken from the DOM standard: a boundary
// offset past the node's length throws IndexSizeError, and comparing a point
// in another tree throws WrongDocumentError.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { domRanges, pointOffset, readDiffText, rectAt } from "../web/diff/textmap";

type FakeEl = {
  nodeType: 1;
  tagName: string;
  dataset: Record<string, string>;
  childNodes: FakeNode[];
  parentElement: FakeEl | null;
  isConnected: boolean;
  getBoundingClientRect(): { top: number; height: number };
};
type FakeText = {
  nodeType: 3;
  data: string;
  readonly length: number;
  parentElement: FakeEl | null;
  isConnected: boolean;
};
type FakeNode = FakeEl | FakeText;

const text = (data: string): FakeText => ({
  nodeType: 3,
  data,
  get length() {
    return this.data.length;
  },
  parentElement: null,
  isConnected: true,
});

const el = (dataset: Record<string, string>, ...children: FakeNode[]): FakeEl => {
  const e: FakeEl = {
    nodeType: 1,
    tagName: "P",
    dataset,
    childNodes: children,
    parentElement: null,
    isConnected: true,
    getBoundingClientRect: () => ({ top: 0, height: 0 }),
  };
  for (const c of children) c.parentElement = e;
  return e;
};

// Document order of the text nodes, for comparePoint.
let order: FakeText[] = [];

class FakeRange {
  start: { node: FakeText; offset: number } | null = null;
  end: { node: FakeText; offset: number } | null = null;
  private check(node: FakeText, offset: number) {
    if (offset < 0 || offset > node.length)
      throw new Error(
        `IndexSizeError: The offset ${offset} is larger than the node's length (${node.length}).`,
      );
  }
  setStart(node: FakeText, offset: number) {
    this.check(node, offset);
    this.start = { node, offset };
    this.end ??= this.start;
  }
  setEnd(node: FakeText, offset: number) {
    this.check(node, offset);
    this.end = { node, offset };
  }
  collapse() {
    this.end = this.start;
  }
  comparePoint(node: FakeText, offset: number) {
    if (!node.isConnected) throw new Error("WrongDocumentError");
    this.check(node, offset);
    const a = order.indexOf(node);
    const b = order.indexOf(this.start!.node);
    return a !== b ? Math.sign(a - b) : Math.sign(offset - this.start!.offset);
  }
  getClientRects() {
    return [{ top: 100 + order.indexOf(this.start!.node) * 20, height: 18 }];
  }
  getBoundingClientRect() {
    return this.getClientRects()[0];
  }
  toString() {
    if (!this.start || !this.end) return "";
    return this.start.node.data.slice(this.start.offset, this.end.offset);
  }
}

const g = globalThis as Record<string, unknown>;
const saved = { document: g.document, Node: g.Node };
beforeAll(() => {
  g.document = { createRange: () => new FakeRange() };
  g.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
});
// Other test files run in this process and check for a DOM.
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

// A changed paragraph on the new side, as DiffView renders it: kept text,
// inserted text, kept text, then a second block.
function page() {
  const head = text("The commented paragraph starts out fairly long ");
  const ins = text("and gained a few words ");
  const tail = text("so that an outside edit can shorten it by a lot later on.");
  const last = text("Last paragraph.");
  order = [head, ins, tail, last];
  const root = el(
    {},
    el({ block: "" }, head, el({ side: "new" }, ins), tail),
    el({ block: "" }, last),
  );
  const sides = readDiffText(root as unknown as HTMLElement);
  return { head, ins, tail, last, st: sides.new };
}

const strings = (rs: Range[]) => rs.map((r) => r.toString());

describe("a text map older than the DOM", () => {
  test("ranges on an unchanged DOM cover the text asked for", () => {
    const { st } = page();
    const from = st.text.indexOf("shorten it by a lot later on");
    expect(strings(domRanges(st, from, from + 28))).toEqual(["shorten it by a lot later on"]);
    const across = st.text.indexOf("few words");
    expect(strings(domRanges(st, across, across + 17))).toEqual(["few words ", "so that"]);
  });

  test("a node shortened in place gives what's left of its range, and never throws", () => {
    const { st, tail } = page();
    const from = st.text.indexOf("shorten it by a lot later on");
    // What React does when the line changes: the same node, new text.
    tail.data = "so that an outside edit can shorten it.";
    expect(strings(domRanges(st, from, from + 28))).toEqual(["shorten it."]);
  });

  test("a range wholly past a shortened node's end gives nothing", () => {
    const { st, tail } = page();
    const from = st.text.indexOf("later on");
    tail.data = "so that.";
    expect(domRanges(st, from, from + 8)).toEqual([]);
  });

  test("a node that left the page gives nothing", () => {
    const { st, tail } = page();
    const from = st.text.indexOf("shorten it");
    tail.isConnected = false;
    expect(domRanges(st, from, from + 10)).toEqual([]);
    expect(rectAt(st, from)).toBeNull();
  });

  test("rectAt clamps to the node's text", () => {
    const { st, tail } = page();
    const at = st.text.indexOf("later on");
    expect(rectAt(st, at)?.top).toBe(140);
    tail.data = "so that.";
    expect(rectAt(st, at)?.top).toBe(140);
  });

  test("pointOffset skips nodes that left the page and clamps shortened ones", () => {
    const { st, head, ins, tail, last } = page();
    // A point in a node the map doesn't hold (a button's label, say), between
    // the two blocks: the text after it starts the last block, and the text
    // before it ends the first.
    const outside = text("Undo");
    order.splice(order.indexOf(last), 0, outside);
    const at = (edge: "start" | "end") => pointOffset(st, outside as unknown as Node, 0, edge);
    const lastStart = st.text.indexOf("Last paragraph.");
    const firstEnd = lastStart - 2;
    expect([at("start"), at("end")]).toEqual([lastStart, firstEnd]);
    tail.data = "so that.";
    ins.isConnected = false;
    expect([at("start"), at("end")]).toEqual([lastStart, firstEnd]);
    expect(pointOffset(st, head as unknown as Node, 4, "start")).toBe(4);
  });
});
