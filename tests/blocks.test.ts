// Notion-style block editing (web/editor/blocks.ts): Tab and Shift-Tab across
// lists and toggles, ⌘↵ on to-dos, Tab in code, moving, duplicating and
// deleting blocks. Written in markdown, since what lands in the file is what
// matters, and each result is read back to check it survives a reload.
import { describe, expect, test } from "bun:test";
import type { Node as PMNode } from "@tiptap/pm/model";
import { type Command, EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import {
  dedentCode,
  deleteBlocks,
  duplicateBlocks,
  indentBlocks,
  indentCode,
  moveBlocks,
  outdentBlocks,
  toggleTodo,
} from "../web/editor/blocks";
import { isOpen, toggleKey, togglePlugin } from "../web/editor/toggle";
import {
  currentKind,
  plainFirst,
  type Target,
  turnInto,
  turnIntoAll,
} from "../web/editor/turnInto";
import { parseDocument, serializeDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();

// Where `text` starts (or ends) in the first textblock that contains it.
function posOf(doc: PMNode, text: string, end = false): number {
  let pos = -1;
  doc.descendants((node, at) => {
    if (pos >= 0 || !node.isTextblock) return pos < 0;
    const i = node.textContent.indexOf(text);
    if (i >= 0) pos = at + 1 + i + (end ? text.length : 0);
    return false;
  });
  if (pos < 0) throw new Error(`no text ${text}`);
  return pos;
}

/** The markdown with the selection from the start of `from` to the end of `to` (or a cursor at `from`). */
function open(md: string, from: string, to?: string) {
  const { doc, model } = parseDocument(md, schema);
  const a = posOf(doc, from);
  const b = to ? posOf(doc, to, true) : a;
  const state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, a, b),
    plugins: [togglePlugin()],
  });
  return { state, model };
}

function apply(cmd: Command, md: string, from: string, to?: string) {
  const { state, model } = open(md, from, to);
  let next = state;
  const ok = cmd(state, (tr) => (next = state.apply(tr)));
  const text = serializeDocument(next.doc, model);
  const { from: f, to: t } = next.selection;
  return { ok, md: text, state: next, selected: next.doc.textBetween(f, t, "|") };
}

// The structure markdown reads back as, so a result that only looks right in
// the editor fails.
const reread = (md: string) => parseDocument(md, schema).doc.toJSON();

const LIST_THEN_TOGGLE = `- One
- Two
- Three
- Four

<details>
<summary>Toggle</summary>

Body

</details>

After
`;

describe("Tab", () => {
  test("a selection running from a list into a toggle nests them all under the bullet above", () => {
    const r = apply(indentBlocks, LIST_THEN_TOGGLE, "Three", "Toggle");
    expect(r.ok).toBe(true);
    expect(r.md).toBe(`- One
- Two

  - Three
  - Four

  <details>
  <summary>Toggle</summary>

  Body

  </details>

After
`);
    expect(r.selected).toBe("Three|Four|Toggle");
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
  });

  test("Shift-Tab on the same selection puts the file back byte for byte", () => {
    const once = apply(indentBlocks, LIST_THEN_TOGGLE, "Three", "Toggle");
    const back = apply(outdentBlocks, once.md, "Three", "Toggle");
    expect(back.ok).toBe(true);
    expect(back.md).toBe(LIST_THEN_TOGGLE);
  });

  test("a line under a list moves into the last bullet, from anywhere in the line", () => {
    const md = "- One\n- Two\n\nA line\n\nNext\n";
    const r = apply(indentBlocks, md, "line");
    expect(r.ok).toBe(true);
    // Only the bullet that holds the line turns loose.
    expect(r.md).toBe("- One\n- Two\n\n  A line\n\nNext\n");
    // The cursor stays where it was in the line.
    expect(r.state.selection.$from.parent.textContent).toBe("A line");
    expect(r.state.selection.$from.parentOffset).toBe(2);
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
    expect(apply(outdentBlocks, r.md, "line").md).toBe("- One\n- Two\n\nA line\n\nNext\n");
  });

  test("the first to-do under a bullet list becomes a sub-item of the last bullet", () => {
    const md = "- One\n- Two\n\n* [ ] Task\n* [ ] Other\n";
    const r = apply(indentBlocks, md, "Task");
    expect(r.ok).toBe(true);
    expect(r.state.doc.toJSON()).toEqual(reread("- One\n- Two\n  - [ ] Task\n\n* [ ] Other\n"));
  });

  test("a bullet moved alone leaves its sub-bullets at their depth", () => {
    const md = "1. One\n\n- Two\n  - Sub\n";
    const r = apply(indentBlocks, md, "Two");
    expect(r.state.doc.toJSON()).toEqual(reread("1. One\n   - Two\n   - Sub\n"));
  });

  test("items of one list are left to the list commands, and the first block has nowhere to go", () => {
    expect(apply(indentBlocks, "- One\n- Two\n", "Two").ok).toBe(false);
    expect(apply(indentBlocks, "Para\n\n- One\n", "One").ok).toBe(false);
    expect(apply(indentBlocks, "Para\n\nPara two\n", "Para two").ok).toBe(false);
  });

  test("toggles in the rebuilt stretch keep their open state", () => {
    // Two toggles under a list: open the first, then Tab the second (with the
    // paragraph after it) into the bullet. Both get rebuilt around.
    const md =
      "- One\n\n<details>\n<summary>A</summary>\n\nX\n\n</details>\n\n<details>\n<summary>B</summary>\n\nY\n\n</details>\n";
    let { state: s } = open(md, "A", "B");
    const toggles = () => {
      const at: number[] = [];
      s.doc.descendants((n, pos) => {
        if (n.type.name === "details") at.push(pos);
      });
      return at;
    };
    s = s.apply(s.tr.setMeta(toggleKey, { flip: toggles()[0] }));
    expect(toggles().map((p) => isOpen(s, p))).toEqual([true, false]);
    let next = s;
    expect(indentBlocks(s, (tr) => (next = s.apply(tr)))).toBe(true);
    s = next;
    expect(toggles().map((p) => isOpen(s, p))).toEqual([true, false]);
  });
});

describe("Shift-Tab", () => {
  test("a line inside a bullet moves out after it, splitting the list", () => {
    const md = "- One\n\n  Inside\n\n- Two\n";
    const r = apply(outdentBlocks, md, "Inside");
    expect(r.ok).toBe(true);
    expect(r.md).toBe("- One\n\nInside\n\n- Two\n");
  });

  test("a bullet in a toggle moves out after the toggle, taking the lines below as its children", () => {
    const md = "<details>\n<summary>T</summary>\n\n- Item\n\nBelow\n\n</details>\n";
    const r = apply(outdentBlocks, md, "Item");
    expect(r.ok).toBe(true);
    expect(r.state.doc.toJSON()).toEqual(
      reread("<details>\n<summary>T</summary>\n\n</details>\n\n- Item\n\n  Below\n"),
    );
  });

  test("top-level blocks and items of one nested list are left alone", () => {
    expect(apply(outdentBlocks, "- One\n", "One").ok).toBe(false);
    expect(apply(outdentBlocks, "- One\n  - Two\n", "Two").ok).toBe(false);
  });
});

describe("⌘↵ on to-dos", () => {
  test("checks and unchecks the to-do the cursor is in", () => {
    const once = apply(toggleTodo, "- [ ] Task\n", "Task");
    expect(once.md).toBe("- [x] Task\n");
    expect(apply(toggleTodo, once.md, "Task").md).toBe("- [ ] Task\n");
  });

  test("across several, checks them all unless they all are", () => {
    expect(apply(toggleTodo, "- [x] A\n- [ ] B\n", "A", "B").md).toBe("- [x] A\n- [x] B\n");
    expect(apply(toggleTodo, "- [x] A\n- [x] B\n", "A", "B").md).toBe("- [ ] A\n- [ ] B\n");
  });

  test("a to-do inside a toggle is checked, and a toggle or bullet nearer the cursor is passed on", () => {
    const md = "<details>\n<summary>T</summary>\n\n- [ ] Task\n\n</details>\n";
    expect(apply(toggleTodo, md, "Task").md).toContain("- [x] Task");
    expect(apply(toggleTodo, md, "T").ok).toBe(false);
    expect(apply(toggleTodo, "- [ ] Task\n  - Bullet\n", "Bullet").ok).toBe(false);
    expect(apply(toggleTodo, "Plain\n", "Plain").ok).toBe(false);
  });
});

describe("code blocks", () => {
  const md = "```\nfoo\nbar\n```\n";
  test("Tab indents the selected lines, Shift-Tab unindents them", () => {
    const r = apply(indentCode, md, "oo", "ba");
    expect(r.md).toBe("```\n  foo\n  bar\n```\n");
    expect(apply(dedentCode, r.md, "foo", "bar").md).toBe(md);
  });

  test("Tab with a cursor inserts two spaces there", () => {
    expect(apply(indentCode, md, "oo").md).toBe("```\nf  oo\nbar\n```\n");
  });
});

describe("moving, duplicating and deleting", () => {
  test("⌘⇧↑ / ⌘⇧↓ swap a block with its neighbour, across list boundaries", () => {
    expect(apply(moveBlocks(-1), "Para\n\n- One\n- Two\n", "One").md).toBe(
      "- One\n\nPara\n\n- Two\n",
    );
    expect(apply(moveBlocks(1), "- One\n- Two\n\nPara\n", "Two").md).toBe(
      "- One\n\nPara\n\n- Two\n",
    );
    const r = apply(moveBlocks(1), "- One\n- Two\n", "One");
    expect(r.md).toBe("- Two\n- One\n");
    expect(r.state.selection.$from.parent.textContent).toBe("One");
  });

  test("⌘D copies the block below itself and moves the cursor to the copy", () => {
    const r = apply(duplicateBlocks, "- One\n  - Sub\n- Two\n", "One");
    expect(r.md).toBe("- One\n  - Sub\n- One\n  - Sub\n- Two\n");
    expect(r.state.selection.from).toBeGreaterThan(posOf(r.state.doc, "Sub"));
  });

  test("Delete removes the block with its children, and joins the lists around it", () => {
    expect(apply(deleteBlocks, "- One\n\nPara\n\n- Two\n", "Para").state.doc.toJSON()).toEqual(
      reread("- One\n- Two\n"),
    );
    expect(apply(deleteBlocks, "Only\n", "Only").state.doc.childCount).toBe(1);
  });
});

describe("turn into, one block at a time", () => {
  const turn = (t: Target) => turnInto(t);

  test("one bullet becomes a to-do on its own, and the file keeps three lists", () => {
    const r = apply(turn({ type: "taskList" }), "- A\n- B\n- C\n", "B");
    expect(r.ok).toBe(true);
    // The to-do list takes the other marker, or markdown would read all three
    // as one list of to-dos.
    expect(r.md).toBe("- A\n\n* [ ] B\n\n- C\n");
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
  });

  test("Shift-Tab on a to-do under a bullet keeps it apart from the bullets around it", () => {
    const r = apply(outdentBlocks, "- A\n  - B\n\n    * [ ] T\n", "T");
    expect(r.ok).toBe(true);
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
  });

  test("a new to-do joins the to-do list next to it", () => {
    const r = apply(turn({ type: "taskList" }), "- [ ] A\n\nB\n", "B");
    expect(r.md).toBe("- [ ] A\n- [ ] B\n");
    expect(r.state.selection.$from.parent.textContent).toBe("B");
  });

  test("every line in a selection changes, ending as one list", () => {
    const r = apply(turnIntoAll({ type: "bulletList" }), "A\n\nB\n\nC\n", "A", "C");
    expect(r.md).toBe("- A\n- B\n- C\n");
    expect(r.selected).toBe("A|B|C");
  });

  test("a code block becomes text with its line breaks, and back", () => {
    const r = apply(turn({ type: "paragraph" }), "```\nfoo\nbar\n```\n", "foo");
    expect(r.state.doc.firstChild!.toJSON()).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "foo" },
        { type: "hardBreak" },
        { type: "text", text: "bar" },
      ],
    });
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
    expect(apply(turn({ type: "codeBlock" }), r.md, "foo").md).toBe("```\nfoo\nbar\n```\n");
  });

  test("a wrapped line becomes a one-line heading", () => {
    const r = apply(turn({ type: "heading", level: 2 }), "Line one\nline two\n", "Line");
    expect(r.md).toBe("## Line one line two\n");
  });

  test("Backspace at the start of a heading or a quote's first line makes it text", () => {
    expect(apply(plainFirst, "# Title\n", "Title").md).toBe("Title\n");
    expect(apply(plainFirst, "> Quoted\n", "Quoted").md).toBe("Quoted\n");
    expect(apply(plainFirst, "Para\n", "Para").ok).toBe(false);
  });

  test("the block's current kind, for the menus", () => {
    const kind = (md: string, at: string) => currentKind(open(md, at).state);
    expect(kind("- [ ] T\n", "T")).toEqual({ type: "taskList" });
    expect(kind("## H\n", "H")).toEqual({ type: "heading", level: 2 });
    expect(kind("> Q\n", "Q")).toEqual({ type: "blockquote" });
    expect(kind("<details>\n<summary>S</summary>\n\nB\n\n</details>\n", "S")).toEqual({
      type: "details",
    });
  });
});

// Each of these was found by the review of the first version (2026-11-01).
describe("review regressions", () => {
  // The command's result must read back as the editor shows it.
  const sameOnReload = (r: { md: string; state: EditorState }) =>
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());

  test("a rule moved to the top of the file isn't written as frontmatter", () => {
    const md = "# Title\n\n---\n\nSection one\n\n---\n\nSection two\n";
    const r = apply(moveBlocks(1), md, "Title");
    expect(r.md.startsWith("---")).toBe(false);
    sameOnReload(r);
  });

  test("Shift-Tab keeps an item loose while it still holds blocks", () => {
    for (const md of [
      "- A\n\n  ***\n\n  After\n",
      "- A\n\n  [ref]: https://x.com\n\n  After [ref]\n",
      "- A\n\n  > q\n\n  | hh | ii |\n  | - | - |\n  | zz | yy |\n\n  After\n",
    ])
      sameOnReload(apply(outdentBlocks, md, "After"));
  });

  test("blocks that would run together in a tight item are written apart", () => {
    sameOnReload(apply(duplicateBlocks, "- S\n  > quoted\n- T\n", "quoted"));
    const table = "- A\n  | hh | ii |\n  | - | - |\n  | zz | yy |\n";
    const { state, model } = open(table, "A");
    let at = -1;
    state.doc.descendants((n, pos) => {
      if (n.type.name === "table") at = pos;
      return at < 0;
    });
    const s = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, at)));
    let next = s;
    expect(duplicateBlocks(s, (tr) => (next = s.apply(tr)))).toBe(true);
    const md = serializeDocument(next.doc, model);
    expect(reread(md)).toEqual(next.doc.toJSON());
  });

  test("numbered lists renumber from their own start when their first item goes", () => {
    const sub = apply(deleteBlocks, "- A\n  1. x\n  2. y\n  3. z\n", "x");
    expect(sub.md).toBe("- A\n  1. y\n  2. z\n");
    expect(apply(moveBlocks(1), "1. A\n2. B\n3. C\n", "A").md).toBe("1. B\n2. A\n3. C\n");
    expect(apply(deleteBlocks, "1. A\n2. B\n3. C\n", "A").md).toBe("1. B\n2. C\n");
  });

  test("the file numbers a list the way the editor does", () => {
    const text = apply(turnInto({ type: "paragraph" }), "1. A\n2. B\n3. C\n", "A");
    const back = apply(turnInto({ type: "orderedList" }), text.md, "A");
    sameOnReload(back);
    expect(back.md.startsWith("1. A")).toBe(true);
    sameOnReload(apply(turnInto({ type: "orderedList" }), "Para\n\n3. C\n4. D\n", "Para"));
  });

  test("a code block's blank last line doesn't become a stray backslash", () => {
    const r = apply(turnInto({ type: "paragraph" }), "```\nfoo\n\n```\n", "foo");
    expect(r.md).toBe("foo\n");
  });

  test("Tab on a selected rule, and on a list inside a quote, is left alone", () => {
    const { state } = open("- A\n\n---\n", "A");
    let hr = -1;
    state.doc.descendants((n, pos) => {
      if (n.type.name === "horizontalRule") hr = pos;
      return hr < 0;
    });
    const s = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, hr)));
    expect(() => indentBlocks(s, () => {})).not.toThrow();
    expect(apply(indentBlocks, "- X\n\n> - a\n> - b\n", "b").ok).toBe(false);
    expect(apply(outdentBlocks, "- X\n\n> - a\n>   - b\n", "b").ok).toBe(false);
  });

  test("turn into across a closed toggle leaves its hidden lines alone", () => {
    const md =
      "Above\n\n<details>\n<summary>T</summary>\n\nHidden para\n\n- hidden bullet\n\n</details>\n\nBelow\n";
    const r = apply(turnIntoAll({ type: "heading", level: 1 }), md, "Above", "Below");
    expect(r.md).toBe("# Above\n\n# T\n\nHidden para\n\n- hidden bullet\n\n# Below\n");
    expect(r.selected.startsWith("Above")).toBe(true);
    expect(r.selected.endsWith("Below")).toBe(true);
  });

  test("turn into Toggle over several lines opens every new toggle", () => {
    const r = apply(turnIntoAll({ type: "details" }), "A\n\nB\n\nC\n", "A", "C");
    const open: boolean[] = [];
    r.state.doc.forEach((n, pos) => {
      if (n.type.name === "details") open.push(isOpen(r.state, pos));
    });
    expect(open).toEqual([true, true, true]);
  });

  test("⌘⇧↓ on the last block stays above the editor's trailing empty line", () => {
    const { state } = open("Intro\n\n- A\n- B\n", "B");
    const s = state.apply(
      state.tr.insert(state.doc.content.size, state.schema.nodes.paragraph.create()),
    );
    let next = s;
    moveBlocks(1)(s, (tr) => (next = s.apply(tr)));
    expect(next.doc.eq(s.doc)).toBe(true);
  });

  test("a selection ending at the start of a line doesn't take that line", () => {
    const { state, model } = open("- One\n\nA\n\nB\n", "A");
    const bStart = posOf(state.doc, "B");
    const s = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, "A"), bStart)),
    );
    let next = s;
    indentBlocks(s, (tr) => (next = s.apply(tr)));
    expect(serializeDocument(next.doc, model)).toBe("- One\n\n  A\n\nB\n");
  });

  test("after Delete the cursor is on the block below", () => {
    const r = apply(deleteBlocks, "Para\n\n- A\n- B\n- C\n", "B");
    expect(r.state.selection.$from.parent.textContent).toBe("C");
  });

  test("⌘D gives the copy its own toggles", () => {
    const md = "- A\n\n  <details>\n  <summary>T</summary>\n\n  B\n\n  </details>\n";
    const r = apply(duplicateBlocks, md, "A");
    const toggles: PMNode[] = [];
    r.state.doc.descendants((n) => {
      if (n.type.name === "details") toggles.push(n);
    });
    expect(toggles.length).toBe(2);
    expect(toggles[0]).not.toBe(toggles[1]);
  });

  test("Shift-Tab unindents tab-indented code lines", () => {
    expect(apply(dedentCode, "```\n\tfoo\n```\n", "foo").md).toBe("```\nfoo\n```\n");
  });
});

// Found by Claude Code Review on the PR (2026-11-01).
describe("PR review regressions", () => {
  test("⌘↵ across a closed toggle leaves its hidden to-dos alone", () => {
    const md =
      "- [ ] Top\n\n<details>\n<summary>T</summary>\n\n- [ ] Hidden\n\n</details>\n\n- [ ] Bottom\n";
    const r = apply(toggleTodo, md, "Top", "Bottom");
    expect(r.md).toContain("- [x] Top");
    expect(r.md).toContain("- [ ] Hidden");
    expect(r.md).toContain("- [x] Bottom");
  });

  test("renumbering past 9 keeps a kept item's sub-bullets inside it", () => {
    const md = `${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${n}. I${n}`).join("\n")}\n9. Foo\n   - sub\n`;
    const r = apply(duplicateBlocks, md, "I1");
    expect(r.md).toContain("10. Foo\n    - sub");
    expect(reread(r.md)).toEqual(r.state.doc.toJSON());
  });

  test("turn into over several lines of a quote changes each of them", () => {
    const r = apply(turnIntoAll({ type: "heading", level: 1 }), "> A\n>\n> B\n>\n> C\n", "A", "C");
    expect(r.md).toBe("# A\n\n# B\n\n# C\n");
  });

  test("Backspace makes a heading text where it is, and leaves code blocks alone", () => {
    expect(apply(plainFirst, "> intro\n>\n> ## Title\n", "Title").md).toBe("> intro\n>\n> Title\n");
    expect(apply(plainFirst, "> ```js\n> const a = 1;\n> ```\n", "const").ok).toBe(false);
  });

  test("Tab on whole code lines leaves the line after them alone", () => {
    const md = "```\nfoo\nbar\nbaz\n```\n";
    const { state, model } = open(md, "foo");
    const s = state.apply(
      state.tr.setSelection(
        TextSelection.create(state.doc, posOf(state.doc, "foo"), posOf(state.doc, "baz")),
      ),
    );
    let next = s;
    indentCode(s, (tr) => (next = s.apply(tr)));
    expect(serializeDocument(next.doc, model)).toBe("```\n  foo\n  bar\nbaz\n```\n");
  });

  test("Shift-Tab on a code block's blank first line touches only that line", () => {
    const md = "```\n\n  second\n```\n";
    const { state, model } = open(md, "second");
    const s = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));
    let next = s;
    dedentCode(s, (tr) => (next = s.apply(tr)));
    expect(serializeDocument(next.doc, model)).toBe(md);
  });

  test("a first --- rule that can't open frontmatter keeps its line", () => {
    const md = "---\n\nHello\n\nWorld\n";
    expect(apply(turnInto({ type: "heading", level: 2 }), md, "World").md).toBe(
      "---\n\nHello\n\n## World\n",
    );
  });
});
