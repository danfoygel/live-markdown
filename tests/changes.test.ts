// Drawing proposed changes: what differs between two documents, in the
// positions of both.
import { describe, expect, test } from "bun:test";
import { docChanges } from "../web/editor/changes";
import { sourceToPos } from "../web/editor/proposals";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const parse = (md: string) => parseDocument(md, editorSchema());
function diff(a: string, b: string) {
  const [x, y] = [parse(a).doc, parse(b).doc];
  return docChanges(x, y).map((c) => {
    // Each side's content is what its positions cover.
    expect(x.slice(c.aFrom, c.aTo).content.eq(c.a) || !c.block).toBe(true);
    const text = (d: typeof x, from: number, to: number) => d.textBetween(from, to, "|");
    return [text(x, c.aFrom, c.aTo), text(y, c.bFrom, c.bTo), c.block ? "block" : "text"];
  });
}

describe("docChanges", () => {
  test("equal documents have none", () => expect(diff("# A\n\nb\n", "# A\n\nb\n")).toEqual([]));
  test("a word in a paragraph", () =>
    expect(diff("We keep it in a file here.", "We keep it in a database here.")).toEqual([["file", "database", "text"]]));
  test("formatting alone shows as a change", () =>
    expect(diff("We keep it here now.", "We keep **it** here now.")).toEqual([["it", "it", "text"]]));
  test("a word in a nested list item touches only that word", () =>
    expect(diff("- a\n  - one two three\n- b\n", "- a\n  - one 2 three\n- b\n")).toEqual([["two", "2", "text"]]));
  test("an added item, and a removed paragraph", () => {
    expect(diff("- alpha\n- beta\n", "- alpha\n- new item\n- beta\n")).toEqual([["", "new item", "block"]]);
    expect(diff("one here\n\ntwo there\n\nthree\n", "one here\n\nthree\n")).toEqual([["two there", "", "block"]]);
  });
  test("a new heading level replaces the heading", () =>
    expect(diff("# Title\n", "## Title\n")).toEqual([["Title", "Title", "block"]]));
  test("a changed table is replaced whole", () =>
    expect(diff("|a|b|\n|-|-|\n|1|2|\n", "|a|b|\n|-|-|\n|1|3|\n")[0][2]).toBe("block"));
  test("an unrelated paragraph in place of another isn't mixed with it word by word", () =>
    expect(diff("The quick brown fox jumps.", "Nothing else matters at all today.")).toHaveLength(1));
});

test("sourceToPos finds the block or list item a place in the markdown is in", () => {
  const md = "# T\n\npara\n\n- one\n- two\n\nend\n";
  const { doc, model } = parse(md);
  const at = (s: string) => doc.resolve(sourceToPos(doc, model, md.indexOf(s) + 1));
  expect(at("para").parent.textContent).toBe("para");
  expect(at("two").parent.textContent).toBe("two");
  expect(at("end").parent.textContent).toBe("end");
});
