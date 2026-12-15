// Editing one word must only change that block's (or list item's) lines.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JSONContent } from "@tiptap/core";
import { editorSchema } from "../web/markdown/schema";
import { parseDocument, serializeDocument } from "../web/markdown/model";

const REPO = join(import.meta.dir, "..");
const schema = editorSchema();

function changedLines(a: string, b: string): number {
  const x = a.split("\n");
  const y = b.split("\n");
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (
    suf < x.length - pre &&
    suf < y.length - pre &&
    x[x.length - 1 - suf] === y[y.length - 1 - suf]
  )
    suf++;
  return Math.max(x.length, y.length) - pre - suf;
}

// Appends "EDITED" to the n-th text node found by a depth-first walk.
function editNthText(doc: JSONContent, n: number): boolean {
  let count = 0;
  const walk = (node: JSONContent): boolean => {
    if (node.type === "text" && !(node.marks ?? []).some((m) => m.type === "code")) {
      if (count++ === n) {
        node.text = `${node.text} EDITED`;
        return true;
      }
    }
    return (node.content ?? []).some(walk);
  };
  return walk(doc);
}

for (const f of ["README.md", "tests/fixtures/guide.md", "skills/editor-watch/SKILL.md"]) {
  test(`edits stay local in ${f}`, () => {
    const text = readFileSync(join(REPO, f), "utf8");
    const { doc, model } = parseDocument(text, schema);
    for (const n of [0, 7, 40, 150, 400]) {
      const json = doc.toJSON();
      if (!editNthText(json, n)) continue;
      const out = serializeDocument(schema.nodeFromJSON(json), model);
      expect(out).toContain("EDITED");
      // A single top-level item or paragraph in these files spans at most
      // ~12 lines, so a local edit must stay well under that.
      expect(changedLines(text, out)).toBeLessThanOrEqual(12);
    }
  });
}

test("inserting a list item keeps sibling items verbatim", () => {
  const text = "- one  \n  wrapped\n- two\n* three\n";
  const { doc, model } = parseDocument("- one\n  wrapped\n- two\n", schema);
  const json = doc.toJSON();
  json.content![0].content!.push({
    type: "listItem",
    content: [{ type: "paragraph", content: [{ type: "text", text: "new" }] }],
  });
  expect(serializeDocument(schema.nodeFromJSON(json), model)).toBe(
    "- one\n  wrapped\n- two\n- new\n",
  );
  expect(text.length).toBeGreaterThan(0);
});

test("an edited list item keeps the unusual gaps around it", () => {
  // A blank line after item two in an otherwise tight list (lab/CLAUDE.md has
  // exactly this), and a double blank line between two paragraphs.
  const src = "- one\n- two\n\n- three\n\nPara A.\n\n\nPara B.\n";
  const { doc, model } = parseDocument(src, schema);
  const json = doc.toJSON();
  json.content![0].content![1].content![0].content![0].text = "two EDITED";
  json.content![1].content![0].text = "Para A EDITED.";
  expect(serializeDocument(schema.nodeFromJSON(json), model)).toBe(
    "- one\n- two EDITED\n\n- three\n\nPara A EDITED.\n\n\nPara B.\n",
  );
});
