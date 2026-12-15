// Toggles: <details> markdown round trips, edit locality inside a toggle, the
// keyboard commands, and the view-only open state (web/editor/toggle.ts).
import { describe, expect, test } from "bun:test";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Command } from "@tiptap/pm/state";
import { toNotionMarkdown } from "../server/notion-md";
import { flatten } from "../web/diff/engine";
import {
  exitToggle,
  flipToggle,
  indentToggle,
  outdentToggle,
  flipTr,
  isOpen,
  joinIntoSummary,
  liftOutOfToggle,
  nestIntoToggle,
  revealTr,
  summaryEnter,
  togglePlugin,
  unwrapToggle,
  visiblePos,
} from "../web/editor/toggle";
import {
  setToggle,
  TOGGLE_SHORTCUT,
  toggleFromShortcut,
  turnInto,
  type Target,
} from "../web/editor/turnInto";
import {
  contentBlocks,
  nodeKey,
  parseDocument,
  serializeDocument,
  stringifyBlocks,
} from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

const schema = editorSchema();
const parse = (md: string) => parseDocument(md, schema);
const types = (doc: PMNode) => contentBlocks(doc).map((n) => n.type.name);

// Replaces the first text node equal to `from` with `to`.
function edit(doc: PMNode, from: string, to: string): PMNode {
  const json = doc.toJSON();
  const walk = (n: { text?: string; content?: unknown[] }): boolean => {
    if (n.text === from) {
      n.text = to;
      return true;
    }
    return (n.content ?? []).some((c) => walk(c as typeof n));
  };
  if (!walk(json)) throw new Error(`no text ${from}`);
  return schema.nodeFromJSON(json);
}

const TOGGLE = `# Doc

<details>
<summary>Title with **bold**</summary>

First line
wrapped.

* star bullet
* another

</details>

After.
`;

describe("toggle markdown", () => {
  test.each([
    ["canonical", TOGGLE],
    ["open", "<details open>\n<summary>Open one</summary>\n\nBody\n\n</details>\n"],
    ["compact head", "<details><summary>Compact</summary>\n\nBody\n\n</details>\n"],
    ["summary on its own", "<details>\n\n<summary>Apart</summary>\n\nBody\n\n</details>\n"],
    ["no summary", "<details>\n\nBody\n\n</details>\n"],
    ["empty body", "<details>\n<summary>Empty</summary>\n\n</details>\n"],
    [
      "nested",
      "<details>\n<summary>Outer</summary>\n\n<details>\n<summary>Inner</summary>\n\nDeep\n\n</details>\n\n</details>\n",
    ],
    ["in a list", "- item\n\n  <details>\n  <summary>Inside</summary>\n\n  Body\n\n  </details>\n"],
    ["in a quote", "> <details>\n> <summary>Quoted</summary>\n>\n> Body\n>\n> </details>\n"],
  ])("%s parses to a toggle and saves byte-for-byte", (_name, md) => {
    const { doc, model } = parse(md);
    let found = 0;
    doc.descendants((n) => {
      if (n.type.name === "details") found++;
    });
    expect(found).toBeGreaterThan(0);
    expect(serializeDocument(doc, model)).toBe(md);
  });

  test("summary text, open state and body", () => {
    const { doc } = parse("<details open>\n<summary>A &amp; B</summary>\n\nBody\n\n</details>\n");
    const t = doc.firstChild!;
    expect(t.type.name).toBe("details");
    expect(t.attrs.open).toBe(true);
    expect(t.child(0).textContent).toBe("A & B");
    expect(t.child(1).textContent).toBe("Body");
  });

  test("a <details> with no </details> stays raw", () => {
    const md = "<details>\n<summary>Never closed</summary>\n\nBody\n";
    const { doc, model } = parse(md);
    expect(types(doc)).toEqual(["rawBlock", "paragraph"]);
    expect(serializeDocument(doc, model)).toBe(md);
  });

  test("body text inside the HTML block (no blank line) stays raw", () => {
    const md = "<details>\n<summary>T</summary>\nInline body\n</details>\n";
    expect(types(parse(md).doc)).toEqual(["rawBlock"]);
  });

  test("editing a body line rewrites only that line", () => {
    const { doc, model } = parse(TOGGLE);
    const out = serializeDocument(edit(doc, "another", "changed"), model);
    expect(out).toBe(TOGGLE.replace("* another", "* changed"));
  });

  test("renaming the summary rewrites only the summary line", () => {
    const { doc, model } = parse(TOGGLE);
    const out = serializeDocument(edit(doc, "Title with ", "Renamed "), model);
    expect(out).toBe(TOGGLE.replace("Title with **bold**", "Renamed **bold**"));
  });

  test("fresh serialization re-parses to the same toggle", () => {
    const md =
      "<details open>\n<summary>A _b_ `c`</summary>\n\n- x\n- y\n\n<details>\n<summary>In</summary>\n\nZ\n\n</details>\n\n</details>\n";
    const block = contentBlocks(parse(md).doc)[0];
    const fresh = stringifyBlocks([block], { bullet: "-", emphasis: "_", strong: "*" });
    expect(fresh + "\n").toBe(md);
    expect(nodeKey(contentBlocks(parse(fresh + "\n").doc)[0])).toBe(nodeKey(block));
  });

  test("a new toggle in a list item round-trips", () => {
    const { doc, model } = parse("- item\n");
    const json = doc.toJSON();
    json.content[0].content[0].content.push({
      type: "details",
      content: [
        { type: "detailsSummary", content: [{ type: "text", text: "T" }] },
        {
          type: "detailsContent",
          content: [{ type: "paragraph", content: [{ type: "text", text: "B" }] }],
        },
      ],
    });
    const out = serializeDocument(schema.nodeFromJSON(json), model);
    expect(out).toBe("- item\n\n  <details>\n  <summary>T</summary>\n\n  B\n\n  </details>\n");
    // Read back as a loose item, which is how it was written.
    json.content[0].content[0].attrs.spread = true;
    expect(nodeKey(parse(out).doc)).toBe(nodeKey(schema.nodeFromJSON(json)));
  });

  test("the diff shows the summary as a unit and the body one level in", () => {
    const units = flatten(TOGGLE);
    expect(units.map((u) => [u.kind, u.depth])).toEqual([
      ["heading", 0],
      ["toggle", 0],
      ["para", 1],
      ["item", 1],
      ["item", 1],
      ["para", 0],
    ]);
  });

  test("Notion gets <details> with tab-indented children", () => {
    expect(toNotionMarkdown(TOGGLE)).toBe(
      "# Doc\n<details>\n<summary>Title with **bold**</summary>\n\tFirst line wrapped.\n\t- star bullet\n\t- another\n</details>\nAfter.\n",
    );
  });
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const t = (text: string) => ({ type: "text", text });
const p = (text?: string) =>
  text ? { type: "paragraph", content: [t(text)] } : { type: "paragraph" };
const toggle = (title: string, body: object[], open = false) => ({
  type: "details",
  attrs: { open },
  content: [
    { type: "detailsSummary", content: title ? [t(title)] : [] },
    { type: "detailsContent", content: body },
  ],
});
const doc = (...blocks: object[]) => schema.nodeFromJSON({ type: "doc", content: blocks });

// Cursor at `offset` (default: the end) in the first textblock whose text is `text`.
function stateAt(d: PMNode, text: string, offset?: number): EditorState {
  let pos = -1;
  d.descendants((node, at) => {
    if (pos < 0 && node.isTextblock && node.textContent === text)
      pos = at + 1 + (offset ?? node.content.size);
    return pos < 0;
  });
  if (pos < 0) throw new Error(`no textblock ${text}`);
  return EditorState.create({
    doc: d,
    selection: TextSelection.create(d, pos),
    plugins: [togglePlugin()],
  });
}

function run(cmd: Command, state: EditorState) {
  let next = state;
  const ok = cmd(state, (tr) => (next = state.apply(tr)));
  return {
    ok,
    state: next,
    doc: next.doc.toJSON(),
    cursor: next.selection.$from.parent.textContent,
  };
}

describe("toggle commands", () => {
  test('"> " at the start of a line makes a toggle titled with the rest of it', () => {
    expect(TOGGLE_SHORTCUT.test("> ")).toBe(true);
    expect(TOGGLE_SHORTCUT.test("a > ")).toBe(false);
    // The rule fires before the space is typed: the line holds ">", then "Title".
    const s = stateAt(doc(p(">Title")), ">Title", 1);
    const tr = s.tr;
    expect(toggleFromShortcut(tr, 1, 2)).toBe(true);
    const next = s.apply(tr);
    expect(next.doc.toJSON().content).toEqual([toggle("Title", [p()])]);
    expect(next.selection.from).toBe(2);
    expect(isOpen(next, 0)).toBe(true);
  });

  test('"> " in a toggle title changes nothing', () => {
    const s = stateAt(doc(toggle(">", [p("Body")])), ">");
    const tr = s.tr;
    expect(toggleFromShortcut(tr, 2, 3)).toBe(false);
    expect(tr.docChanged).toBe(false);
  });

  test("Cmd-Enter opens and closes the innermost toggle around the cursor", () => {
    const d = doc(toggle("Outer", [p("Text"), toggle("Inner", [p("Deep")])]));
    const inner = 2 + "Outer".length + 2 + 6; // after Outer's summary, content start and "Text"
    let s = stateAt(d, "Inner");
    s = run(flipToggle, s).state;
    expect(isOpen(s, inner)).toBe(true);
    expect(isOpen(s, 0)).toBe(false);
    s = run(flipToggle, s).state;
    expect(isOpen(s, inner)).toBe(false);
    // From inside an open toggle's body, closing it moves the cursor to its title.
    s = run(flipToggle, stateAt(doc(toggle("T", [p("Body")], true)), "Body")).state;
    expect(isOpen(s, 0)).toBe(false);
    expect(s.selection.$from.parent.type.name).toBe("detailsSummary");
    // Outside a toggle it passes, so Cmd-Enter keeps its usual line break.
    expect(run(flipToggle, stateAt(doc(p("Plain")), "Plain")).ok).toBe(false);
  });

  test("/toggle turns the line into a toggle titled with it, open", () => {
    const r = run(setToggle, stateAt(doc(p("Title")), "Title"));
    expect(r.doc.content).toEqual([toggle("Title", [p()])]);
    expect(r.state.selection.$from.parent.type.name).toBe("detailsSummary");
    expect(isOpen(r.state, 0)).toBe(true);
  });

  test("Enter at the end of an open toggle's title goes to its empty first line", () => {
    const s = run(setToggle, stateAt(doc(p("Title")), "Title")).state;
    const r = run(summaryEnter, s);
    expect(r.doc.content).toEqual([toggle("Title", [p()])]);
    expect(r.state.selection.$from.parent.type.name).toBe("paragraph");
  });

  test("Enter in an open toggle's title moves the rest of it to a new first line", () => {
    const s = stateAt(doc(toggle("TitleRest", [p("Body")], true)), "TitleRest", 5);
    const r = run(summaryEnter, s);
    expect(r.doc.content).toEqual([toggle("Title", [p("Rest"), p("Body")], true)]);
    expect(r.cursor).toBe("Rest");
  });

  test("Enter in a closed toggle's title adds a line after the toggle", () => {
    const r = run(summaryEnter, stateAt(doc(toggle("Title", [p("Body")])), "Title"));
    expect(r.doc.content).toEqual([toggle("Title", [p("Body")]), p()]);
    expect(isOpen(r.state, 0)).toBe(false);
  });

  test("Backspace at the start of a title unwraps the toggle", () => {
    const r = run(unwrapToggle, stateAt(doc(toggle("Title", [p("A"), p("B")])), "Title", 0));
    expect(r.doc.content).toEqual([p("Title"), p("A"), p("B")]);
    expect(run(unwrapToggle, stateAt(doc(toggle("Title", [p("A")])), "Title", 2)).ok).toBe(false);
  });

  test("Enter on an empty last line leaves the toggle", () => {
    const r = run(exitToggle, stateAt(doc(toggle("T", [p("A"), p()], true)), ""));
    expect(r.doc.content).toEqual([toggle("T", [p("A")], true), p()]);
    expect(r.state.selection.$from.depth).toBe(1);
    expect(run(exitToggle, stateAt(doc(toggle("T", [p("A")], true)), "A")).ok).toBe(false);
  });

  test("Backspace at the start of the first body line joins it onto the title", () => {
    const r = run(joinIntoSummary, stateAt(doc(toggle("T", [p("A"), p("B")], true)), "A", 0));
    expect(r.doc.content).toEqual([toggle("TA", [p("B")], true)]);
    const only = run(joinIntoSummary, stateAt(doc(toggle("T", [p("A")], true)), "A", 0));
    expect(only.doc.content).toEqual([toggle("TA", [p()], true)]);
  });

  test("Tab on the line after a toggle moves it inside and opens the toggle", () => {
    const r = run(nestIntoToggle, stateAt(doc(toggle("T", [p("A")]), p("B")), "B", 1));
    expect(r.doc.content).toEqual([toggle("T", [p("A"), p("B")])]);
    expect(isOpen(r.state, 0)).toBe(true);
    expect(r.cursor).toBe("B");
    const empty = run(nestIntoToggle, stateAt(doc(toggle("T", [p()]), p("B")), "B"));
    expect(empty.doc.content).toEqual([toggle("T", [p("B")])]);
  });

  test("Shift-Tab in a toggle moves the line, and the lines below it, out", () => {
    const r = run(liftOutOfToggle, stateAt(doc(toggle("T", [p("A"), p("B"), p("C")])), "B"));
    expect(r.doc.content).toEqual([toggle("T", [p("A")]), p("B"), p("C")]);
    expect(r.cursor).toBe("B");
    const first = run(liftOutOfToggle, stateAt(doc(toggle("T", [p("A")])), "A"));
    expect(first.doc.content).toEqual([toggle("T", [p()]), p("A")]);
  });
});

describe("toggle open state", () => {
  const base = () => stateAt(doc(p("Intro"), toggle("T", [p("Hidden")]), p("End")), "Intro");
  const togglePos = 7; // after the 7-token "Intro" paragraph

  test("starts as the file says and flips without changing the document", () => {
    const s = base();
    expect(isOpen(s, togglePos)).toBe(false);
    const flipped = s.apply(flipTr(s, togglePos));
    expect(isOpen(flipped, togglePos)).toBe(true);
    expect(flipped.doc.eq(s.doc)).toBe(true);
  });

  test("survives edits before it", () => {
    let s = base();
    s = s.apply(flipTr(s, togglePos));
    s = s.apply(s.tr.insertText("More ", 1));
    expect(isOpen(s, togglePos + 5)).toBe(true);
  });

  test("survives the block before it being replaced whole", () => {
    let s = base();
    s = s.apply(flipTr(s, togglePos));
    s = s.apply(
      s.tr.replaceWith(0, togglePos, schema.nodes.paragraph.create(null, schema.text("New"))),
    );
    expect(isOpen(s, 5)).toBe(true);
  });

  test("survives being replaced in place by an edited copy", () => {
    let s = base();
    s = s.apply(flipTr(s, togglePos));
    const edited = schema.nodeFromJSON(toggle("T", [p("Changed")]));
    s = s.apply(s.tr.replaceWith(togglePos, togglePos + s.doc.nodeAt(togglePos)!.nodeSize, edited));
    expect(isOpen(s, togglePos)).toBe(true);
  });

  test("closing moves a cursor out of the hidden body", () => {
    let s = base();
    s = s.apply(flipTr(s, togglePos));
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, togglePos + 6)));
    s = s.apply(flipTr(s, togglePos));
    expect(isOpen(s, togglePos)).toBe(false);
    expect(s.selection.$from.parent.type.name).toBe("detailsSummary");
  });

  test("a selection landing in a closed toggle opens it", () => {
    let s = base();
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, togglePos + 6)));
    expect(isOpen(s, togglePos)).toBe(true);
  });

  test("hidden text maps to its toggle's title, and can be revealed", () => {
    const s = base();
    const hidden = togglePos + 6;
    expect(visiblePos(s, hidden)).toBe(togglePos + 2);
    const shown = s.apply(revealTr(s, hidden)!);
    expect(visiblePos(shown, hidden)).toBe(hidden);
    expect(revealTr(shown, hidden)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Turn into (web/editor/turnInto.ts)
// ---------------------------------------------------------------------------

const li = (...content: object[]) => ({ type: "listItem", attrs: { spread: false }, content });
const ul = (...items: object[]) => ({
  type: "bulletList",
  attrs: { spread: false },
  content: items,
});
const ol = (start: number, ...items: object[]) => ({
  type: "orderedList",
  attrs: { start, spread: false, type: null },
  content: items,
});
const quote = (...content: object[]) => ({ type: "blockquote", content });
const h = (level: number, text: string) => ({
  type: "heading",
  attrs: { level },
  content: [t(text)],
});
const turn = (target: Target, s: EditorState) => run(turnInto(target), s);

describe("turn into", () => {
  test("a bullet becomes a toggle, splitting the list, its sub-items its body", () => {
    const d = doc(ul(li(p("A")), li(p("B"), ul(li(p("B1")))), li(p("C"))));
    const r = turn({ type: "details" }, stateAt(d, "B", 1));
    expect(r.doc.content).toEqual([ul(li(p("A"))), toggle("B", [ul(li(p("B1")))]), ul(li(p("C")))]);
    expect(r.cursor).toBe("B");
    expect(r.state.selection.$from.parentOffset).toBe(1);
    expect(isOpen(r.state, 7)).toBe(true); // after the 7-token list holding "A"
  });

  test('"> " on a bullet makes it a toggle', () => {
    const s = stateAt(doc(ul(li(p(">Item")))), ">Item", 1);
    const tr = s.tr;
    expect(toggleFromShortcut(tr, 3, 4)).toBe(true);
    expect(s.apply(tr).doc.toJSON().content).toEqual([toggle("Item", [p()])]);
  });

  test("a numbered item split out keeps the numbers after it", () => {
    const d = doc(ol(3, li(p("A")), li(p("B")), li(p("C"))));
    const r = turn({ type: "heading", level: 2 }, stateAt(d, "B"));
    expect(r.doc.content).toEqual([ol(3, li(p("A"))), h(2, "B"), ol(5, li(p("C")))]);
  });

  test("a toggle becomes a heading with its body after it", () => {
    const r = turn({ type: "heading", level: 1 }, stateAt(doc(toggle("T", [p("A"), p("B")])), "T"));
    expect(r.doc.content).toEqual([h(1, "T"), p("A"), p("B")]);
  });

  test("a toggle becomes a bullet with its body nested under it", () => {
    const r = turn({ type: "bulletList" }, stateAt(doc(toggle("T", [p("A")])), "T"));
    // Loose, or the body's paragraph would run on into the bullet's line on reload.
    expect(r.doc.content).toEqual([ul({ ...li(p("T"), p("A")), attrs: { spread: true } })]);
  });

  test("a toggle becomes a quote holding its title and body", () => {
    const r = turn({ type: "blockquote" }, stateAt(doc(toggle("T", [p("A")])), "T"));
    expect(r.doc.content).toEqual([quote(p("T"), p("A"))]);
  });

  test("a line in a quote leaves the quote to become a toggle", () => {
    const d = doc(quote(p("A"), p("B"), p("C")));
    const r = turn({ type: "details" }, stateAt(d, "B"));
    expect(r.doc.content).toEqual([quote(p("A")), toggle("B", [p()]), quote(p("C"))]);
  });

  test("a line in a toggle's body turns into a toggle inside it", () => {
    const r = turn({ type: "details" }, stateAt(doc(toggle("T", [p("A")])), "A"));
    expect(r.doc.content).toEqual([toggle("T", [toggle("A", [p()])])]);
  });

  test("a bullet becomes plain text, out of the list", () => {
    const r = turn({ type: "paragraph" }, stateAt(doc(ul(li(p("A")), li(p("B")))), "B"));
    expect(r.doc.content).toEqual([ul(li(p("A"))), p("B")]);
  });

  test("the kind it already is changes nothing", () => {
    expect(turn({ type: "details" }, stateAt(doc(toggle("T", [p("A")])), "T")).ok).toBe(false);
    expect(turn({ type: "paragraph" }, stateAt(doc(p("A")), "A")).ok).toBe(false);
    expect(turn({ type: "blockquote" }, stateAt(doc(quote(p("A"))), "A")).ok).toBe(false);
    expect(turn({ type: "bulletList" }, stateAt(doc(ul(li(p("A")))), "A")).ok).toBe(false);
  });

  test("nothing in a table cell changes kind", () => {
    const d = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableHeader", attrs: { align: null }, content: [p("Cell")] }],
            },
          ],
        },
      ],
    });
    expect(turn({ type: "details" }, stateAt(d, "Cell")).ok).toBe(false);
  });

  test("a sub-bullet becomes a toggle under its parent bullet, and reads back the same", () => {
    const md = "- Parent\n  - Sub one\n  - Sub two\n    - Grandchild\n  - Sub three\n- Next\n";
    const { doc: d, model } = parse(md);
    const r = turn({ type: "details" }, stateAt(d, "Sub two"));
    const out = serializeDocument(r.state.doc, model);
    expect(out).toBe(
      "- Parent\n\n  - Sub one\n\n  <details>\n  <summary>Sub two</summary>\n\n  - Grandchild\n\n  </details>\n\n  - Sub three\n- Next\n",
    );
    expect(parse(out).doc.eq(r.state.doc)).toBe(true);
  });

  test("a turned toggle saves as <details>", () => {
    const { doc: d, model } = parse("- A\n- B\n- C\n");
    const r = turn({ type: "details" }, stateAt(d, "B"));
    expect(serializeDocument(r.state.doc, model)).toBe(
      "- A\n\n<details>\n<summary>B</summary>\n\n</details>\n\n- C\n",
    );
  });
});

// ---------------------------------------------------------------------------
// Tab and Shift-Tab on a toggle's title
// ---------------------------------------------------------------------------

const loose = (...content: object[]) => ({ type: "listItem", attrs: { spread: true }, content });

describe("Tab and Shift-Tab on a toggle", () => {
  test("Tab tucks it into the last bullet above, after its sub-bullets", () => {
    const d = doc(ul(li(p("A")), li(p("B"), ul(li(p("B1"))))), toggle("T", [p("Body")]));
    const r = run(indentToggle, stateAt(d, "T", 1));
    expect(r.doc.content).toEqual([
      ul(li(p("A")), loose(p("B"), ul(li(p("B1"))), toggle("T", [p("Body")]))),
    ]);
    expect(r.cursor).toBe("T");
    expect(r.state.selection.$from.parentOffset).toBe(1);
  });

  test("Tab tucks it into the end of a toggle above, and opens that one", () => {
    const d = doc(toggle("Up", [p()]), toggle("T", [p("Body")]));
    const r = run(indentToggle, stateAt(d, "T"));
    expect(r.doc.content).toEqual([toggle("Up", [toggle("T", [p("Body")])])]);
    expect(isOpen(r.state, 0)).toBe(true);
  });

  test("Tab under a plain line does nothing, and never indents the bullet it's in", () => {
    const top = run(indentToggle, stateAt(doc(p("Line"), toggle("T", [p()])), "T"));
    expect(top.ok).toBe(true);
    expect(top.doc.content).toEqual([p("Line"), toggle("T", [p()])]);
    const inItem = doc(ul(li(p("A")), li(p("B"), toggle("T", [p()]))));
    expect(run(indentToggle, stateAt(inItem, "T")).doc).toEqual(inItem.toJSON());
  });

  test("Shift-Tab moves it out after its bullet, splitting the list", () => {
    const d = doc(ul(li(p("A")), loose(p("B"), toggle("T", [p("Body")])), li(p("C"))));
    const r = run(outdentToggle, stateAt(d, "T"));
    expect(r.doc.content).toEqual([
      ul(li(p("A")), li(p("B"))),
      toggle("T", [p("Body")]),
      ul(li(p("C"))),
    ]);
    expect(r.cursor).toBe("T");
  });

  test("the blocks below it in the bullet come along as its body, as in Notion", () => {
    const d = doc(ul(loose(p("B"), toggle("T", [p()]), ul(li(p("B2"))))));
    const r = run(outdentToggle, stateAt(d, "T"));
    expect(r.doc.content).toEqual([ul(li(p("B"))), toggle("T", [ul(li(p("B2")))])]);
    expect(isOpen(r.state, 7)).toBe(true); // after the 7-token list holding "B"
  });

  test("Shift-Tab moves a toggle out of the toggle it's in", () => {
    const d = doc(toggle("Outer", [p("A"), toggle("T", [p()]), p("C")]));
    const r = run(outdentToggle, stateAt(d, "T"));
    expect(r.doc.content).toEqual([toggle("Outer", [p("A")]), toggle("T", [p("C")])]);
  });

  test("Tab then Shift-Tab leaves the file as it was", () => {
    const md = "- A\n- B\n\n<details>\n<summary>T</summary>\n\nBody\n\n</details>\n";
    const { doc: d, model } = parse(md);
    const tabbed = run(indentToggle, stateAt(d, "T")).state;
    expect(serializeDocument(tabbed.doc, model)).toBe(
      "- A\n- B\n\n  <details>\n  <summary>T</summary>\n\n  Body\n\n  </details>\n",
    );
    const back = run(outdentToggle, tabbed).state;
    expect(serializeDocument(back.doc, model)).toBe(md);
  });

  test("an open toggle stays open when moved, and other toggles keep their state", () => {
    let s = stateAt(
      doc(ul(loose(p("A"), toggle("Other", [p()])), loose(p("B"), toggle("T", [p()])))),
      "T",
    );
    const other = 1 + 1 + 3; // inside the list, the first item, after "A"
    s = s.apply(flipTr(s, other));
    const t = s.selection.$from.before(s.selection.$from.depth - 1);
    s = s.apply(flipTr(s, t));
    const r = run(outdentToggle, s);
    expect(isOpen(r.state, other)).toBe(true);
    const moved = r.state.selection.$from.before(r.state.selection.$from.depth - 1);
    expect(isOpen(r.state, moved)).toBe(true);
  });
});
