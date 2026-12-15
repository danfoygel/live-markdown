// The top bar's word and character counts (web/editor/wordCount.ts).
import { describe, expect, test } from "bun:test";
import { countTexts, docCounts, rangeCounts } from "../web/editor/wordCount";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const doc = (md: string) => parseDocument(md, schema).doc;

describe("word count", () => {
  test("counts words with a letter or digit, and characters with and without spaces", () => {
    expect(countTexts(["AI-safety is fine — e.g. $500"])).toEqual({
      words: 5,
      chars: 29,
      charsNoSpaces: 24,
    });
  });

  test("counts rendered text only, toggles included", () => {
    const d = doc(
      "# Title here\n\nSome **bold** [link](https://example.com) text.\n\n- one\n- two\n\n<details>\n<summary>Hidden title</summary>\n\nHidden body.\n\n</details>\n\n![a caption](img.png) <br>\n",
    );
    // Title here / Some bold link text. / one / two / Hidden title / Hidden body.
    expect(docCounts(d).words).toBe(12);
  });

  test("wrapped lines read as one line, blocks don't run together", () => {
    const counts = docCounts(doc("one\ntwo\n\nthree\n"));
    expect(counts.words).toBe(3);
    expect(counts.chars).toBe("one two".length + "three".length);
  });

  test("a selection counts only its own text, across blocks", () => {
    const d = doc("Alpha beta gamma\n\nDelta epsilon\n");
    // From inside "beta" to after "Delta".
    expect(rangeCounts(d, 1 + 8, 19 + 1 + 5).words).toBe(3);
    expect(rangeCounts(d, 1 + 6, 1 + 10).chars).toBe(4);
  });

  test("the same document is counted once", () => {
    const d = doc("Some words here\n");
    expect(docCounts(d)).toBe(docCounts(d));
  });
});
