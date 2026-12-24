// Comments and block edits made in the diff views (web/diff/DiffView.tsx):
// point anchors on removed text, offset maps between the diff's text and the
// editor's, writing an edited block back, and what Claude receives.
import { describe, expect, test } from "bun:test";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { THUMBS_UP, type Thread } from "../shared/types";
import { formatAskForClaude, formatForClaude } from "../server/comments";
import { findNear, offsetMap } from "../web/diff/textmap";
import { locate, makeAnchor, makePointAnchor } from "../web/editor/anchor";
import { BlockGoneError, replaceBlock } from "../web/editor/blockEdit";
import { plainText, plainToPos, type PlainText } from "../web/editor/plaintext";
import { parseDocument, serializeDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const pt = (text: string): PlainText => ({ text, segs: [] });

describe("point anchors", () => {
  const before = "We can launch new projects and grow the ones we run.";
  const at = before.indexOf(" and grow");

  test("locate a spot by the context on both sides", () => {
    const a = makePointAnchor(pt(before), at, "faster than anyone", "the last commit");
    expect(a.exact).toBe("");
    expect(locate(pt(before), a)).toEqual({ from: at, to: at });
    // Text added earlier in the document moves the spot along with it.
    const later = `Intro line.\n\n${before}`;
    const loc = locate(pt(later), a)!;
    expect(later.slice(loc.from, loc.from + 9)).toBe(" and grow");
  });

  test("falls back to one side of context when the other changed", () => {
    const a = makePointAnchor(pt(before), at, "x");
    const edited = before.replace("and grow the ones we run", "and expand what exists");
    const loc = locate(pt(edited), a)!;
    expect(edited.slice(0, loc.from)).toBe("We can launch new projects");
  });

  test("an anchor with no quote and no removed text never locates", () => {
    expect(locate(pt(before), { exact: "", prefix: "We", suffix: " can", start: 2 })).toBeNull();
  });

  test("normal anchors still work, and can carry removed text", () => {
    const a = { ...makeAnchor(pt(before), 7, 13), removed: "quickly" };
    expect(a.exact).toBe("launch");
    expect(locate(pt(before), a)).toEqual({ from: 7, to: 13 });
  });
});

test("plainToPos goes to the next block from the gap between blocks", () => {
  const { doc } = parseDocument("First para.\n\nSecond para.\n", schema);
  const p = plainText(doc);
  const second = p.text.indexOf("Second");
  expect(doc.resolve(plainToPos(p, second)).parent.textContent).toBe("Second para.");
  // In the "\n\n" between the two: the start of the second.
  expect(plainToPos(p, second - 1)).toBe(plainToPos(p, second));
  // The end of the first block stays in the first block.
  const end = p.text.indexOf(".") + 1;
  expect(doc.resolve(plainToPos(p, end)).parent.textContent).toBe("First para.");
});

describe("offset maps", () => {
  test("carry offsets through text that differs a little", () => {
    // The diff shows an image as "[alt]", the editor's text as "alt".
    const diffText = "See [chart] below.\n\nNext block.";
    const editorText = "See chart below.\n\nNext block.";
    const m = offsetMap(diffText, editorText);
    const i = diffText.indexOf("Next");
    expect(editorText.slice(m.forward(i), m.forward(i) + 4)).toBe("Next");
    expect(m.back(editorText.indexOf("below"))).toBe(diffText.indexOf("below"));
    const [a, b] = m.forwardRange(diffText.indexOf("below"), diffText.indexOf("below") + 5);
    expect(editorText.slice(a, b)).toBe("below");
    // "[chart]" covers only what both share.
    const [c, d] = m.forwardRange(diffText.indexOf("["), diffText.indexOf("]") + 1);
    expect(editorText.slice(c, d)).toBe("chart");
  });

  test("an offset inside removed text maps to where it was removed", () => {
    const oldText = "Alpha beta gamma.";
    const newText = "Alpha gamma.";
    const m = offsetMap(oldText, newText);
    expect(newText.slice(m.forward(oldText.indexOf("beta")))).toBe("gamma.");
    // A range of only removed text maps to an empty range at that spot,
    // never to the neighbouring character (a bug found 2026-10-12).
    const removed = "Ada runs, faster than anyone.";
    const kept = "Ada runs.";
    const r = offsetMap(removed, kept).forwardRange(
      removed.indexOf("faster"),
      removed.indexOf("anyone") + 6,
    );
    expect(r).toEqual([kept.indexOf("."), kept.indexOf(".")]);
  });

  test("findNear picks the occurrence closest to the spot", () => {
    const text = "the end. Middle: the end. Last: the end.";
    expect(findNear(text, "the end", 26)).toEqual([17, 24]);
    expect(findNear(text, "nowhere", 5)).toBeNull();
  });
});

describe("replaceBlock", () => {
  const md = "Intro.\n\n- One item\n- Two item\n\nOutro.\n";
  const blockAt = (doc: PMNode, text: string) => {
    let pos = -1;
    doc.descendants((n, p) => {
      if (pos < 0 && n.isTextblock && n.textContent === text) pos = p;
      return pos < 0;
    });
    return pos;
  };

  test("writes an edited list item back, saving only that item", () => {
    const parsed = parseDocument(md, schema);
    const state = EditorState.create({ doc: parsed.doc });
    const from = blockAt(state.doc, "Two item");
    const original = state.doc.nodeAt(from)!;
    const edited = schema.nodes.paragraph.create(null, schema.text("Two items, edited"));
    const tr = replaceBlock(state, from, original, new Mapping(), [edited])!;
    expect(serializeDocument(tr.doc, parsed.model)).toBe(
      "Intro.\n\n- One item\n- Two items, edited\n\nOutro.\n",
    );
  });

  test("an unchanged block is a no-op", () => {
    const state = EditorState.create({ doc: parseDocument(md, schema).doc });
    const from = blockAt(state.doc, "Outro.");
    const original = state.doc.nodeAt(from)!;
    expect(replaceBlock(state, from, original, new Mapping(), [original])).toBeNull();
  });

  test("follows the block through edits made meanwhile", () => {
    const parsed = parseDocument(md, schema);
    let state = EditorState.create({ doc: parsed.doc });
    const from = blockAt(state.doc, "Outro.");
    const original = state.doc.nodeAt(from)!;
    // Someone else edits the intro while the outro is being edited.
    const meanwhile = state.tr.insertText("Longer ", 1);
    const mapping = new Mapping();
    mapping.appendMapping(meanwhile.mapping);
    state = state.apply(meanwhile);
    const edited = schema.nodes.paragraph.create(null, schema.text("New outro."));
    const tr = replaceBlock(state, from, original, mapping, [edited])!;
    expect(serializeDocument(tr.doc, parsed.model)).toBe(
      "Longer Intro.\n\n- One item\n- Two item\n\nNew outro.\n",
    );
  });

  test("throws when the block was deleted meanwhile", () => {
    let state = EditorState.create({ doc: parseDocument(md, schema).doc });
    const from = blockAt(state.doc, "Outro.");
    const original = state.doc.nodeAt(from)!;
    const meanwhile = state.tr.delete(from, from + original.nodeSize);
    const mapping = new Mapping();
    mapping.appendMapping(meanwhile.mapping);
    state = state.apply(meanwhile);
    const edited = schema.nodes.paragraph.create(null, schema.text("x"));
    expect(() => replaceBlock(state, from, original, mapping, [edited])).toThrow(BlockGoneError);
  });

  test("a heading typed into a list item keeps the item's paragraph", () => {
    const parsed = parseDocument(md, schema);
    const state = EditorState.create({ doc: parsed.doc });
    const from = blockAt(state.doc, "One item");
    const original = state.doc.nodeAt(from)!;
    const heading = schema.nodes.heading.create({ level: 2 }, schema.text("One heading"));
    const tr = replaceBlock(state, from, original, new Mapping(), [heading])!;
    expect(serializeDocument(tr.doc, parsed.model)).toContain("- One heading\n- Two item");
  });
});

describe("what Claude receives", () => {
  const thread = (anchor: Thread["anchor"]): Thread => ({
    id: "t_test",
    path: "/tmp/doc.md",
    anchor,
    messages: [{ id: "m1", author: "you", body: "Why was this cut?", ts: "" }],
    state: "waiting",
    createdAt: "",
    updatedAt: "",
  });

  test("a comment on removed text quotes it and says where it was", () => {
    const text = formatForClaude(
      thread({
        exact: "",
        prefix: "launch new projects",
        suffix: " and grow",
        start: 26,
        removed: "faster than anyone",
        removedFrom: "the last commit",
      }),
      "doc.md",
      "cli",
    );
    expect(text).toContain(
      'Anchored to removed text, no longer in the file (it was in the last commit): "faster than anyone"',
    );
    expect(text).toContain('Removed from: "...launch new projects[[here]] and grow..."');
  });

  test("a selection that also covered removed text says so", () => {
    const text = formatForClaude(
      thread({ exact: "grow", prefix: "and ", suffix: " the", start: 31, removed: "expand" }),
      "doc.md",
      "cli",
    );
    expect(text).toContain('Anchored to: "grow"');
    expect(text).toContain('The selection also covered removed text: "expand"');
  });

  test("a bare 👍 is agreement or a go-ahead, not an edit request", () => {
    const t = thread({ exact: "grow", prefix: "and ", suffix: " the", start: 31 });
    const asComment = (body: string) =>
      formatForClaude({ ...t, messages: [{ ...t.messages[0], body }] }, "doc.md", "cli");
    const text = asComment(THUMBS_UP);
    expect(text).toContain("If the text makes a statement, the user agrees with it");
    expect(text).toContain("If it proposes an implementation, this is the user's go-ahead");
    expect(text).toContain(`cli resolve ${t.id}`);
    expect(text).not.toContain("make any requested edit");
    expect(asComment("👍 but shorten it")).toContain("make any requested edit");
  });

  // ⌘⇧O. The Monitor route clips long events, so the question and the file
  // come before the instructions, as a comment's do.
  test("the overall ask names the file and says to answer in chat", () => {
    const lines = formatAskForClaude("/tmp/doc.md", "doc.md").split("\n");
    expect(lines[0]).toContain("how doc.md is looking overall");
    expect(lines[1]).toBe("Question: How's the doc looking overall?");
    expect(lines[2]).toBe("File: /tmp/doc.md");
    expect(lines[3]).toContain("answer in this chat");
    expect(lines[3]).toContain("Don't edit the file yet");
  });
});
