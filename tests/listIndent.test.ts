// Tab on a list item with sub-items indents the item alone (web/editor/listIndent.ts).
import { describe, expect, test } from "bun:test";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { itemNesting, sinkKeepingChildren } from "../web/editor/listIndent";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const p = (text?: string) =>
  text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
const li = (...content: object[]) => ({ type: "listItem", attrs: { spread: false }, content });
const ul = (...items: object[]) => ({
  type: "bulletList",
  attrs: { spread: false },
  content: items,
});
const doc = (...blocks: object[]) => schema.nodeFromJSON({ type: "doc", content: blocks });

// Puts the cursor at the start of the first textblock whose text is `text` ("" for empty).
function stateAt(d: PMNode, text: string): EditorState {
  let pos = -1;
  d.descendants((node, at) => {
    if (pos < 0 && node.isTextblock && node.textContent === text) pos = at + 1;
    return pos < 0;
  });
  return EditorState.create({ doc: d, selection: TextSelection.create(d, pos) });
}

function run(state: EditorState): { ok: boolean; doc: PMNode; cursorText: string } {
  let next = state;
  const ok = sinkKeepingChildren(state, (tr: Transaction) => (next = state.apply(tr)), "listItem");
  return { ok, doc: next.doc, cursorText: next.selection.$from.parent.textContent };
}

describe("sinkKeepingChildren", () => {
  test("indents the item and leaves its sub-items at their depth", () => {
    const before = doc(ul(li(p("A")), li(p(""), ul(li(p("B")), li(p("C"))))));
    const { ok, doc: after, cursorText } = run(stateAt(before, ""));
    expect(ok).toBe(true);
    expect(after.toJSON()).toEqual(
      doc(ul(li(p("A"), ul(li(p("")), li(p("B")), li(p("C")))))).toJSON(),
    );
    expect(cursorText).toBe("");
  });

  test("joins the previous item's existing sub-items", () => {
    const before = doc(ul(li(p("A"), ul(li(p("A1")))), li(p("X"), ul(li(p("B"))))));
    const { ok, doc: after, cursorText } = run(stateAt(before, "X"));
    expect(ok).toBe(true);
    expect(after.toJSON()).toEqual(
      doc(ul(li(p("A"), ul(li(p("A1")), li(p("X")), li(p("B")))))).toJSON(),
    );
    expect(cursorText).toBe("X");
  });

  test("leaves items without sub-items to the default sink", () => {
    expect(run(stateAt(doc(ul(li(p("A")), li(p("B")))), "B")).ok).toBe(false);
  });

  test("leaves the first item alone", () => {
    expect(run(stateAt(doc(ul(li(p("A"), ul(li(p("B")))))), "A")).ok).toBe(false);
  });
});

describe("itemNesting", () => {
  const d = doc(p("Para"), ul(li(p("Top"), ul(li(p("Inner"))))));
  test("tells top-level, nested and outside-a-list apart", () => {
    expect(itemNesting(stateAt(d, "Para"), "listItem")).toBe("none");
    expect(itemNesting(stateAt(d, "Top"), "listItem")).toBe("top");
    expect(itemNesting(stateAt(d, "Inner"), "listItem")).toBe("nested");
  });
});
