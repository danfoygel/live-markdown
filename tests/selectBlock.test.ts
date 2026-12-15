// Cmd-A selects the current block's text, then the whole document (web/editor/selectBlock.ts).
import { describe, expect, test } from "bun:test";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { blockSelectRange } from "../web/editor/selectBlock";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const p = (text?: string) =>
  text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
const d = schema.nodeFromJSON({ type: "doc", content: [p("Hello"), p("World"), p()] });

const at = (from: number, to = from) =>
  EditorState.create({ doc: d, selection: TextSelection.create(d, from, to) });

describe("blockSelectRange", () => {
  test("selects the cursor's block", () => {
    expect(blockSelectRange(at(3))).toEqual({ from: 1, to: 6 });
  });
  test("falls through once the block is fully selected", () => {
    expect(blockSelectRange(at(1, 6))).toBeNull();
  });
  test("falls through in an empty block or across blocks", () => {
    expect(blockSelectRange(at(15))).toBeNull();
    expect(blockSelectRange(at(3, 10))).toBeNull();
  });
});
