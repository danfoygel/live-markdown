// ⌘F: matching in the editor's rendered text (web/editor/find.ts) and the
// shared text folding (web/lib/findText.ts).
import { describe, expect, test } from "bun:test";
import type { Node as PMNode } from "@tiptap/pm/model";
import { findMatches } from "../web/editor/find";
import { firstFrom, foldText, matchOffsets } from "../web/lib/findText";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const doc = (md: string) => parseDocument(md, schema).doc;
const found = (md: string, q: string) => {
  const d = doc(md);
  const leaf = (n: PMNode) => (n.type.name === "softBreak" ? " " : String(n.attrs.source ?? ""));
  return findMatches(d, q).map((m) => d.textBetween(m.from, m.to, "", leaf));
};

describe("foldText", () => {
  test("lowercases and folds curly quotes without changing the length", () => {
    expect(foldText("It’s “Fine”")).toBe(`it's "fine"`);
    expect(foldText("İstanbul").length).toBe("İstanbul".length);
  });
});

describe("matchOffsets", () => {
  test("finds every non-overlapping match, case-insensitively", () => {
    expect(matchOffsets("Kairos and kairos", "KAIROS")).toEqual([0, 11]);
    expect(matchOffsets("aaaa", "aa")).toEqual([0, 2]);
    expect(matchOffsets("anything", "")).toEqual([]);
  });
  test("a straight quote finds a curly one", () => {
    expect(matchOffsets("Jesse’s doc", "jesse's")).toEqual([0]);
  });
});

describe("firstFrom", () => {
  test("starts at the first match at or after a point, wrapping to the first", () => {
    expect(firstFrom([1, 5, 9], (x) => x >= 4)).toBe(1);
    expect(firstFrom([1, 5, 9], (x) => x >= 10)).toBe(0);
    expect(firstFrom([], () => true)).toBe(-1);
  });
});

describe("findMatches", () => {
  test("matches rendered text across marks, not markdown syntax", () => {
    expect(found("Some **bold** word and [a link](https://x.y) here.", "bold word")).toEqual([
      "bold word",
    ]);
    expect(found("Some **bold** word.", "**bold")).toEqual([]);
  });
  test("a soft line break reads as a space", () => {
    expect(found("wrapped\nline of text", "wrapped line")).toEqual(["wrapped line"]);
  });
  test("finds text in lists, headings, tables and toggle bodies", () => {
    const md = [
      "# Find me",
      "",
      "- an item to find",
      "",
      "| a | b |",
      "| - | - |",
      "| find | x |",
      "",
      "<details>",
      "<summary>Title</summary>",
      "",
      "Hidden find.",
      "",
      "</details>",
      "",
    ].join("\n");
    expect(found(md, "find")).toHaveLength(4);
  });
  test("a match never spans two blocks", () => {
    expect(found("one\n\ntwo", "one two")).toEqual([]);
  });
  test("raw blocks match on their source and cover the whole block", () => {
    const d = doc("<div>raw html here</div>\n\nText.\n");
    const [m] = findMatches(d, "html");
    expect(m.block).toBe(true);
    expect(d.nodeAt(m.from)?.type.name).toBe("rawBlock");
    expect(m.to).toBe(m.from + d.nodeAt(m.from)!.nodeSize);
  });
});
