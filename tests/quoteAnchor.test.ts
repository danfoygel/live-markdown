// Anchors for threads Claude starts from the CLI (server/quoteAnchor.ts) must
// be the ones the editor would make, so the editor finds them.
import { describe, expect, test } from "bun:test";
import { anchorForQuote, renderedText } from "../server/quoteAnchor";
import { locate } from "../web/editor/anchor";
import { plainText } from "../web/editor/plaintext";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const md = `# Storage plan

We store **comments** in a sidecar file, next to the doc.

- Threads keep their anchors.
- Comments survive a move.

The sidecar is committed with the doc.
`;

const ok = (r: ReturnType<typeof anchorForQuote>) => {
  if ("error" in r) throw new Error(r.error);
  return r.anchor;
};

describe("anchorForQuote", () => {
  test("anchors rendered text with context, as the editor would", () => {
    const a = ok(anchorForQuote(md, "comments in a sidecar"));
    expect(a.exact).toBe("comments in a sidecar");
    expect(a.prefix.endsWith("We store ")).toBe(true);
    expect(a.suffix.startsWith(" file, next to")).toBe(true);
  });

  test("the editor locates the anchor at the quoted text", () => {
    const a = ok(anchorForQuote(md, "Comments survive a move."));
    const pt = plainText(parseDocument(md, editorSchema()).doc);
    const at = locate(pt, a);
    expect(at).not.toBeNull();
    expect(pt.text.slice(at!.from, at!.to)).toBe("Comments survive a move.");
  });

  test("accepts a quote in markdown source", () => {
    expect(ok(anchorForQuote(md, "We store **comments**")).exact).toBe("We store comments");
  });

  test("refuses a quote that matches more than once", () => {
    const r = anchorForQuote(md, "sidecar");
    expect("error" in r && r.error).toContain("2 times");
  });

  test("refuses a quote that isn't there", () => {
    const r = anchorForQuote(md, "Postgres");
    expect("error" in r && r.error).toContain("isn't in the document");
  });

  test("refuses an empty quote", () => {
    expect("error" in anchorForQuote(md, "  ")).toBe(true);
  });
});

test("renderedText drops markdown syntax", () => {
  expect(renderedText("# Title\n\nSome *emphasis*.\n")).toBe("Title\n\nSome emphasis.");
});
