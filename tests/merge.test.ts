// Three-way block merge: your unsaved edits and Claude's on-disk edits both
// survive when they touch different blocks.
import { expect, test } from "bun:test";
import {
  contentBlocks,
  mergeBlocks,
  parseDocument,
  serializeDocument,
} from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();

function merge(base: string, ours: string, theirs: string) {
  const b = parseDocument(base, schema);
  const o = parseDocument(ours, schema);
  const t = parseDocument(theirs, schema);
  const { nodes, conflicts, dropped } = mergeBlocks(
    b.model.blocks.map((x) => x.key),
    contentBlocks(o.doc),
    contentBlocks(t.doc),
    b.model.blocks.map((x) => x.list?.items.map((it) => it.key)),
  );
  const doc = schema.node("doc", null, nodes);
  const lost = dropped.map((group) => serializeDocument(schema.node("doc", null, group), t.model));
  return { text: serializeDocument(doc, t.model), conflicts, lost };
}

test("non-overlapping edits merge cleanly", () => {
  const base = "# Title\n\nOne.\n\nTwo.\n\nThree.\n";
  const ours = "# Title\n\nOne, edited by you.\n\nTwo.\n\nThree.\n";
  const theirs = "# Title\n\nOne.\n\nTwo.\n\nThree, edited by Claude.\n";
  const r = merge(base, ours, theirs);
  expect(r.conflicts).toBe(0);
  expect(r.text).toBe("# Title\n\nOne, edited by you.\n\nTwo.\n\nThree, edited by Claude.\n");
});

test("insertions on both sides are kept", () => {
  const base = "A.\n\nB.\n";
  const ours = "A.\n\nMine.\n\nB.\n";
  const theirs = "A.\n\nB.\n\nTheirs.\n";
  const r = merge(base, ours, theirs);
  expect(r.conflicts).toBe(0);
  expect(r.text).toBe("A.\n\nMine.\n\nB.\n\nTheirs.\n");
});

test("same-block conflict keeps your version and reports it", () => {
  const base = "A.\n\nB.\n";
  const r = merge(base, "A, yours.\n\nB.\n", "A, Claude's.\n\nB.\n");
  expect(r.conflicts).toBe(1);
  expect(r.text).toBe("A, yours.\n\nB.\n");
  expect(r.lost).toEqual(["A, Claude's.\n"]);
});

// Before 2026-10-15, two edited neighbours with no unchanged block between
// them were one conflict, and the disk side was dropped.
test("edits to neighbouring blocks both survive", () => {
  const r = merge("A.\n\nB.\n", "A, yours.\n\nB.\n", "A.\n\nB, Claude's.\n");
  expect(r.conflicts).toBe(0);
  expect(r.lost).toEqual([]);
  expect(r.text).toBe("A, yours.\n\nB, Claude's.\n");
});

// 2026-10-15: Claude expanded one bullet while Jesse edited another item of the
// same list. A list was one block, so his version won and the expansion was lost.
test("edits to different items of one list both survive", () => {
  const base = "- One\n  - Sub\n- Two\n";
  const ours = "- One\n  - Sub\n- Two, edited by you\n";
  const theirs = "- One\n  - Sub, expanded by Claude\n- Two\n";
  const r = merge(base, ours, theirs);
  expect(r.conflicts).toBe(0);
  expect(r.text).toBe("- One\n  - Sub, expanded by Claude\n- Two, edited by you\n");
});

test("edits to the same list item keep yours and report the disk version", () => {
  const base = "Intro.\n\n- One\n- Two\n";
  const ours = "Intro.\n\n- One, yours\n- Two\n";
  const theirs = "Intro.\n\n- One, Claude's\n- Two\n";
  const r = merge(base, ours, theirs);
  expect(r.conflicts).toBe(1);
  expect(r.text).toBe(ours);
  expect(r.lost).toEqual(["- One, Claude's\n- Two\n"]);
});
