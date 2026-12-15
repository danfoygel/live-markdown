// Round-trip fidelity over every markdown file in the repo.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { editorSchema } from "../web/markdown/schema";
import {
  contentBlocks,
  nodeKey,
  parseDocument,
  serializeDocument,
  stringifyBlocks,
} from "../web/markdown/model";

const REPO = join(import.meta.dir, "..");
const files = [...new Bun.Glob("**/*.md").scanSync({ cwd: REPO })].filter(
  (f) => !f.startsWith("node_modules/") && !f.startsWith("data/"),
);

const schema = editorSchema();

describe("markdown round trip", () => {
  test("unchanged docs serialize byte-for-byte", () => {
    for (const f of files) {
      const text = readFileSync(join(REPO, f), "utf8");
      const { doc, model } = parseDocument(text, schema);
      const out = serializeDocument(doc, model);
      if (out !== text) throw new Error(`not byte-identical: ${f}`);
    }
    expect(files.length).toBeGreaterThan(3);
  }, 60000);

  test("fresh serialization re-parses to the same document", () => {
    const bad: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(REPO, f), "utf8");
      const { doc, model } = parseDocument(text, schema);
      const blocks = contentBlocks(doc);
      for (const b of blocks) {
        const md = stringifyBlocks([b], model.style);
        const again = contentBlocks(parseDocument(md + "\n", schema).doc);
        const same = again.length === 1 && nodeKey(again[0]) === nodeKey(b);
        if (!same) bad.push(`${f}: ${JSON.stringify(md.slice(0, 160))}`);
      }
    }
    if (bad.length)
      console.log(
        `${bad.length} blocks differ after fresh round trip:\n` + bad.slice(0, 40).join("\n"),
      );
    expect(bad.length).toBe(0);
  }, 60000);
});

describe("fresh serialization of inline marks and raw HTML", () => {
  const style = { bullet: "-", emphasis: "_", strong: "*" } as const;
  const fresh = (block: ReturnType<typeof schema.nodeFromJSON>) => stringifyBlocks([block], style);
  const parsed = (md: string) => contentBlocks(parseDocument(md + "\n", schema).doc)[0];

  test.each([
    // Strike outlasts the bold inside it (docs/airtable-to-postgres.md).
    ["a mark that outlasts another stays outside it", "~~**Struck bold.** Struck.~~ Plain."],
    ["bold that runs past a link wraps it", "**[link](https://example.com) and more**"],
    // .claude/skills/spar-feedback-collect/SKILL.md
    [
      "a line break before a tag that can't open an HTML block",
      "Rows to <table>, tagged\n<session>?",
    ],
    ["emphasis inside a word uses asterisks", "un*believ*able, _plain_"],
  ])("%s", (_, md) => {
    expect(fresh(parsed(md))).toBe(md);
  });

  test("a line break before a tag that would open an HTML block becomes a space", () => {
    const block = schema.nodeFromJSON({
      type: "paragraph",
      content: [
        { type: "text", text: "Write" },
        { type: "softBreak" },
        { type: "rawInline", attrs: { source: "<table>" } },
        { type: "text", text: " here" },
      ],
    });
    expect(fresh(block)).toBe("Write <table> here");
  });
});

describe("empty nested list items", () => {
  test("an empty first sub-bullet doesn't turn its parent's text into a heading", () => {
    const item = (content: object[]) => ({ type: "listItem", attrs: { spread: false }, content });
    const para = (text?: string) =>
      text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
    const block = schema.nodeFromJSON({
      type: "orderedList",
      attrs: { start: 3, spread: false },
      content: [
        item([
          para("Continual (re) prioritization"),
          { type: "bulletList", attrs: { spread: false }, content: [item([para()])] },
        ]),
      ],
    });
    const md = stringifyBlocks([block], { bullet: "-", emphasis: "_", strong: "*" });
    const again = contentBlocks(parseDocument(md + "\n", schema).doc);
    expect(again.length).toBe(1);
    expect(nodeKey(again[0])).toBe(nodeKey(block));
  });
});
