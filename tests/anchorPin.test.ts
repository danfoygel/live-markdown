// A comment whose quoted text is deleted or rewritten stays pinned where the
// text was, found from the text around it (web/editor/anchor.ts).
import { expect, test } from "bun:test";
import { anchorForQuote } from "../server/quoteAnchor";
import { locate } from "../web/editor/anchor";
import { plainText } from "../web/editor/plaintext";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const pt = (md: string) => plainText(parseDocument(md, schema).doc);
const anchorIn = (md: string, quote: string) => {
  const r = anchorForQuote(md, quote);
  if ("error" in r) throw new Error(r.error);
  return r.anchor;
};

const before = `# Plan

Handle renamed docs. Threads are keyed by the doc's path, so moving a doc orphans its comments.

Next section.
`;

test("a quote that's still there is found as before, not lost", () => {
  const a = anchorIn(before, "Threads are keyed by the doc's path");
  const loc = locate(pt(before), a)!;
  expect(loc.lost).toBeUndefined();
  expect(pt(before).text.slice(loc.from, loc.to)).toBe("Threads are keyed by the doc's path");
});

test("a rewritten quote pins to where it was, marked lost", () => {
  const a = anchorIn(before, "Threads are keyed by the doc's path");
  const after = before.replace(
    "Threads are keyed by the doc's path",
    "The companion file is named after the doc's location on disk",
  );
  const text = pt(after).text;
  const loc = locate(pt(after), a)!;
  expect(loc).not.toBeNull();
  expect(loc.lost).toBe(true);
  expect(loc.from).toBe(loc.to);
  expect(text.slice(0, loc.from).endsWith("Handle renamed docs. ")).toBe(true);
});

test("a deleted quote pins to the gap it left", () => {
  const a = anchorIn(before, "Threads are keyed by the doc's path, so moving a doc orphans its comments.");
  const after = before.replace(" Threads are keyed by the doc's path, so moving a doc orphans its comments.", "");
  const loc = locate(pt(after), a)!;
  expect(loc.lost).toBe(true);
  expect(pt(after).text.slice(0, loc.from).endsWith("Handle renamed docs.")).toBe(true);
});

test("a small edit inside the quote still finds it by fuzzy match, not lost", () => {
  const a = anchorIn(before, "Threads are keyed by the doc's path");
  const after = before.replace("Threads are keyed", "Threads are stored");
  const loc = locate(pt(after), a)!;
  expect(loc.lost).toBeUndefined();
  expect(loc.to).toBeGreaterThan(loc.from);
});
