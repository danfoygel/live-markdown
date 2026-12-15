// "Turn into", as in Notion: the "/" menu, the block handle's menu, the
// toolbar, ⌘⌥0-8 and markdown shortcuts typed at the start of a line ("# ",
// "- ", "[] ", "> " and so on) change the block the cursor is in into another
// kind, whatever kind it was (Jesse, 2026-10-15 and 2026-11-01).
//
// - A toggle's title stands for the whole toggle, and a list item's text for
//   the whole item, which is split out of its list (the items before and after
//   stay lists). A line in a quote leaves the quote the same way. A list item
//   that becomes another kind of item changes alone, as in Notion, rather than
//   switching its whole list.
// - The text keeps its marks. What was nested under the block (a toggle's body,
//   an item's sub-items) comes along: inside the new block when it holds blocks
//   (a toggle, a quote, a list item), right after it otherwise.
// - A new list joins a list of the same kind next to it, as it would on reload.
// - Choosing the kind the block already is changes nothing.
// - With a selection across several blocks, each line in it changes.
//
// Pure ProseMirror, so the tests run it without a browser.

import { Extension, InputRule, wrappingInputRule } from "@tiptap/core";
import { Fragment, type Node as PMNode, type ResolvedPos, type Schema } from "@tiptap/pm/model";
import {
  type Command,
  type EditorState,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { itemNeedsLoose } from "../markdown/convert";
import { childKinds, runAt } from "./blocks";
import { fitItemSpacing, summaryContent, toggleKey, type ToggleMeta } from "./toggle";

export type Target =
  | { type: "paragraph" }
  | { type: "heading"; level: number }
  | { type: "details" }
  | { type: "blockquote" }
  | { type: "codeBlock" }
  | { type: "bulletList" | "orderedList" | "taskList" };

type Unit = {
  /** The block that changes kind, and where it starts */
  node: PMNode;
  pos: number;
  /** Its text, the blocks nested under it, and the cursor's offset in the text */
  text: Fragment;
  children: PMNode[];
  offset: number;
  /** The list or quote it is split out of */
  wrapper?: { node: PMNode; pos: number; index: number };
};

const isEmptyPara = (n: PMNode) => n.type.name === "paragraph" && n.content.size === 0;
const LISTS = new Set(["bulletList", "orderedList", "taskList"]);

// A code block's text as inline content: its lines joined by line breaks, so
// it reads the same as text. Offsets carry over, a break being one position
// like the newline it replaces.
// Blank lines at either end are dropped: a line break can't end a paragraph.
function codeAsInline(schema: Schema, code: string): Fragment {
  const out: PMNode[] = [];
  code
    .replace(/^\n+|\n+$/g, "")
    .split("\n")
    .forEach((line, i) => {
      if (i) out.push(schema.nodes.hardBreak.create());
      if (line) out.push(schema.text(line));
    });
  return Fragment.fromArray(out);
}

function unitAt($from: ResolvedPos): Unit | null {
  const block = $from.parent;
  if (!block.isTextblock) return null;
  const d = $from.depth;
  // Markdown table cells hold one line of text, so nothing turns into a block there.
  for (let k = d; k > 0; k--) if ($from.node(k).type.spec.tableRole) return null;
  const offset = $from.parentOffset;
  if (block.type.spec.code)
    return {
      node: block,
      pos: $from.before(d),
      text: codeAsInline(block.type.schema, block.textContent),
      children: [],
      offset,
    };
  if (block.type.name === "detailsSummary") {
    const children: PMNode[] = [];
    $from
      .node(d - 1)
      .child(1)
      .forEach((c) => children.push(c));
    return {
      node: $from.node(d - 1),
      pos: $from.before(d - 1),
      text: block.content,
      children: children.length === 1 && isEmptyPara(children[0]) ? [] : children,
      offset,
    };
  }
  const parent = $from.node(d - 1);
  const index = $from.index(d - 1);
  if ((parent.type.name === "listItem" || parent.type.name === "taskItem") && index === 0) {
    const children: PMNode[] = [];
    parent.forEach((c, _, i) => {
      if (i > 0) children.push(c);
    });
    return {
      node: parent,
      pos: $from.before(d - 1),
      text: block.content,
      children,
      offset,
      wrapper: { node: $from.node(d - 2), pos: $from.before(d - 2), index: $from.index(d - 2) },
    };
  }
  const unit: Unit = {
    node: block,
    pos: $from.before(d),
    text: block.content,
    children: [],
    offset,
  };
  if (parent.type.name === "blockquote")
    return { ...unit, wrapper: { node: parent, pos: $from.before(d - 1), index } };
  return unit;
}

function isAlready(u: Unit, target: Target): boolean {
  const kind = u.node.type.name;
  switch (target.type) {
    case "paragraph":
      return kind === "paragraph" && !u.wrapper;
    case "heading":
      return kind === "heading" && u.node.attrs.level === target.level && !u.wrapper;
    case "details":
      return kind === "details";
    case "blockquote":
      return u.wrapper?.node.type.name === "blockquote";
    case "codeBlock":
      return kind === "codeBlock";
    default:
      return u.wrapper?.node.type.name === target.type;
  }
}

// One line: a heading can't hold a line break (it would end the heading).
function oneLine(schema: Schema, text: Fragment): Fragment {
  const out: PMNode[] = [];
  text.forEach((n) =>
    out.push(
      n.type.name === "softBreak" || n.type.name === "hardBreak" ? schema.text(" ", n.marks) : n,
    ),
  );
  return Fragment.fromArray(out);
}

// The text as code: line breaks as newlines, raw markdown as its source.
function plain(text: Fragment): string {
  let out = "";
  text.forEach((n) => {
    if (n.isText) out += n.text;
    else if (n.type.name === "rawInline") out += String(n.attrs.source);
    else if (n.type.name === "softBreak" || n.type.name === "hardBreak") out += "\n";
  });
  return out;
}

function build(target: Target, u: Unit, schema: Schema): PMNode[] {
  const n = schema.nodes;
  const para = (content?: Fragment) => n.paragraph.create(null, content);
  switch (target.type) {
    case "paragraph":
      return [para(u.text), ...u.children];
    case "heading":
      return [n.heading.create({ level: target.level }, oneLine(schema, u.text)), ...u.children];
    case "details":
      return [
        n.details.create(null, [
          n.detailsSummary.create(null, summaryContent(schema, u.text)),
          n.detailsContent.create(null, u.children.length ? u.children : [para()]),
        ]),
      ];
    case "blockquote":
      return [n.blockquote.create(null, [para(u.text), ...u.children])];
    case "codeBlock": {
      const code = plain(u.text);
      return [n.codeBlock.create(null, code ? schema.text(code) : null), ...u.children];
    }
    default: {
      const type = target.type === "taskList" ? n.taskItem : n.listItem;
      const content = [para(u.text), ...u.children];
      // An item keeps its looseness, and its list's: a loose bullet list's item
      // becomes a loose to-do. One holding a paragraph or toggle has to be loose.
      const wrap = u.wrapper?.node;
      const listSpread = Boolean(wrap && LISTS.has(wrap.type.name) && wrap.attrs.spread);
      const spread = Boolean(u.node.attrs.spread) || itemNeedsLoose(childKinds(content));
      const item = type.create({ spread }, content);
      return [n[target.type].create(listSpread ? { spread: true } : null, item)];
    }
  }
}

// Puts `nodes` where the unit was, splitting its list or quote around them.
// Returns where the first of them starts.
function place(tr: Transaction, u: Unit, nodes: PMNode[]): number {
  if (!u.wrapper) {
    tr.replaceWith(u.pos, u.pos + u.node.nodeSize, nodes);
    return u.pos;
  }
  const { node: w, pos, index } = u.wrapper;
  const before: PMNode[] = [];
  const after: PMNode[] = [];
  w.forEach((c, _, i) => {
    if (i < index) before.push(c);
    else if (i > index) after.push(c);
  });
  const out: PMNode[] = [];
  if (before.length) out.push(w.type.create(w.attrs, before));
  out.push(...nodes);
  if (after.length) {
    // The numbered items after it keep their numbers.
    const attrs =
      w.type.name === "orderedList"
        ? { ...w.attrs, start: Number(w.attrs.start ?? 1) + index + 1 }
        : w.attrs;
    out.push(w.type.create(attrs, after));
  }
  tr.replaceWith(pos, pos + w.nodeSize, out);
  return pos + (before.length ? out[0].nodeSize : 0);
}

// Joins the new blocks at [from, to) to a list of the same kind on either
// side, as markdown would join them on reload. Returns where they start now.
function joinLists(tr: Transaction, from: number, to: number): number {
  const sameList = (a: PMNode | null | undefined, b: PMNode | null | undefined) =>
    Boolean(a && b && a.type === b.type && LISTS.has(a.type.name));
  const $to = tr.doc.resolve(to);
  if (sameList($to.nodeBefore, $to.nodeAfter)) tr.join(to);
  const $from = tr.doc.resolve(from);
  if (sameList($from.nodeBefore, $from.nodeAfter)) {
    // The first new item now sits in the list before, where its closing tag was.
    tr.join(from);
    return from - 1;
  }
  return from;
}

/**
 * Turns the block at the transaction's selection into `target`, with the
 * cursor at the same place in its text. False, changing nothing, when it
 * already is one or can't change kind (code blocks, table cells).
 */
export function turnIntoTr(tr: Transaction, target: Target): boolean {
  const u = unitAt(tr.selection.$from);
  if (!u || isAlready(u, target)) return false;
  const nodes = build(target, u, tr.doc.type.schema);
  let start = place(tr, u, nodes);
  // A sub-bullet turned into a toggle lands in its parent bullet, which reads
  // back loose once it holds a toggle.
  if (target.type === "details") fitItemSpacing(tr, start);
  start = joinLists(tr, start, start + nodes.reduce((s, n) => s + n.nodeSize, 0));
  const $text = Selection.findFrom(tr.doc.resolve(start), 1, true)!.$from;
  tr.setSelection(
    TextSelection.create(tr.doc, $text.pos + Math.min(u.offset, $text.parent.content.size)),
  );
  if (target.type === "details") tr.setMeta(toggleKey, { open: [start] } satisfies ToggleMeta);
  return true;
}

export function turnInto(target: Target): Command {
  return (state, dispatch) => {
    // One transaction: in a TipTap chain, `state.tr` is the chain's own.
    const tr = state.tr;
    const probe = unitAt(tr.selection.$from);
    if (!probe || isAlready(probe, target)) return false;
    if (dispatch) {
      turnIntoTr(tr, target);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/**
 * Turns each block the selection covers into `target`, as turnInto would,
 * and selects them. The blocks are siblings (blocks.ts's `runAt`): what's
 * nested under them comes along unchanged, so a closed toggle's hidden lines
 * are never touched. A cursor, or a selection in one line, is turnInto.
 */
export function turnIntoAll(target: Target): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    if ($from.sameParent($to)) return turnInto(target)(state, dispatch);
    const run = runAt(state);
    if (!run) return false;
    // Each block's first line: its own text, an item's line, a toggle's title.
    const lines: number[] = [];
    const { from: selFrom, to: selTo } = state.selection;
    for (let i = run.from; i <= run.to; i++) {
      const pos = run.layout.pos[i];
      const node = run.layout.blocks[i].node;
      if (node.type.name === "blockquote") {
        // A quote is one block, but its lines change one by one, as with a
        // cursor in one: each line of it the selection touches.
        node.descendants((c, p) => {
          const at = pos + 1 + p;
          if (c.isTextblock && at + c.nodeSize > selFrom && at < selTo) lines.push(at + 1);
          return !c.isTextblock;
        });
        continue;
      }
      const text = node.isTextblock
        ? pos + 1
        : Selection.findFrom(state.doc.resolve(pos + 1), 1, true)?.from;
      if (text !== undefined && text < pos + node.nodeSize) lines.push(text);
    }
    // From the last block up, so the ones above keep their positions: a change
    // rebuilds only its own block, or a list holding blocks above it at the
    // same size.
    const tr = state.tr;
    let first = -1;
    let last: { pos: number; steps: number } | null = null;
    const opened: { pos: number; steps: number }[] = [];
    for (const at of lines.reverse()) {
      tr.setSelection(TextSelection.create(tr.doc, at));
      if (!turnIntoTr(tr, target)) continue;
      first = tr.selection.$from.start();
      last ??= { pos: tr.selection.$from.end(), steps: tr.steps.length };
      // Each new toggle opens, as one alone does; the meta holds only the last.
      if (target.type === "details")
        for (const p of (tr.getMeta(toggleKey) as ToggleMeta | undefined)?.open ?? [])
          opened.push({ pos: p, steps: tr.steps.length });
    }
    if (!last) return false;
    if (dispatch) {
      const end = tr.mapping.slice(last.steps).map(last.pos);
      tr.setSelection(TextSelection.create(tr.doc, first, Math.max(first, end)));
      if (opened.length)
        tr.setMeta(toggleKey, {
          open: opened.map((o) => tr.mapping.slice(o.steps).map(o.pos)),
        } satisfies ToggleMeta);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** What kind of block the selection starts in, as a target (for the toolbar and the block menu). */
export function currentKind(state: EditorState): Target | null {
  const u = unitAt(state.selection.$from);
  if (!u) return null;
  const kind = u.node.type.name;
  if (kind === "details") return { type: "details" };
  if (kind === "codeBlock") return { type: "codeBlock" };
  if (kind === "heading") return { type: "heading", level: Number(u.node.attrs.level) };
  const wrapper = u.wrapper?.node.type.name;
  if (wrapper === "blockquote") return { type: "blockquote" };
  if (wrapper === "bulletList" || wrapper === "orderedList" || wrapper === "taskList")
    return { type: wrapper };
  return { type: "paragraph" };
}

/** Turns the block the cursor is in into a toggle (the "/" menu's Toggle). */
export const setToggle = turnInto({ type: "details" });

/** "> " at the start of a line, Notion's shortcut for a toggle (Markdown's for a quote). */
export const TOGGLE_SHORTCUT = /^\s*>\s$/;

/**
 * The shortcut's input rule: drops the typed `>` (from..to) and turns the block
 * into a toggle. False, changing nothing, where it can't.
 */
export function toggleFromShortcut(tr: Transaction, from: number, to: number): boolean {
  const u = unitAt(tr.selection.$from);
  if (!u || isAlready(u, { type: "details" })) return false;
  return turnIntoTr(tr.delete(from, to), { type: "details" });
}

// Markdown typed at the start of a list item, a quote line or a toggle's title
// turns that block into the kind it names, as in Notion ("# " in a bullet makes
// a heading, "[] " a to-do). In a plain line TipTap's own rules do it, and pass
// where this doesn't.
const SHORTCUTS: { find: RegExp; target: (m: RegExpMatchArray) => Target }[] = [
  { find: /^\s*(#{1,6})\s$/, target: (m) => ({ type: "heading", level: m[1].length }) },
  { find: /^\s*[-+*]\s$/, target: () => ({ type: "bulletList" }) },
  { find: /^\s*\d+[.)]\s$/, target: () => ({ type: "orderedList" }) },
  { find: /^\s*\[[ xX]?\]\s$/, target: () => ({ type: "taskList" }) },
  { find: /^\s*"\s$/, target: () => ({ type: "blockquote" }) },
];

/**
 * The kinds a block can turn into, in menu order (the block handle's menu and
 * the toolbar), with Notion's ⌘⌥ digit for each. The keys replace TipTap's
 * (⌘⌥4 to 6 were headings 4 to 6), and do nothing where no kind changes,
 * rather than falling through to TipTap's.
 */
export const KINDS: { title: string; target: Target; digit?: string }[] = [
  { title: "Text", target: { type: "paragraph" }, digit: "0" },
  { title: "Heading 1", target: { type: "heading", level: 1 }, digit: "1" },
  { title: "Heading 2", target: { type: "heading", level: 2 }, digit: "2" },
  { title: "Heading 3", target: { type: "heading", level: 3 }, digit: "3" },
  { title: "To-do list", target: { type: "taskList" }, digit: "4" },
  { title: "Bulleted list", target: { type: "bulletList" }, digit: "5" },
  { title: "Numbered list", target: { type: "orderedList" }, digit: "6" },
  { title: "Toggle", target: { type: "details" }, digit: "7" },
  { title: "Code", target: { type: "codeBlock" }, digit: "8" },
  { title: "Quote", target: { type: "blockquote" } },
];

/**
 * Backspace at the start of a heading or a quote's first line makes it plain
 * text first, as in Notion. A heading becomes text where it is (in a quote or
 * a toggle it stays there), and a quote's first line leaves the quote. Code
 * blocks keep their own Backspace.
 */
export const plainFirst: Command = (state, dispatch) => {
  const { empty, $from } = state.selection;
  if (!empty || $from.parentOffset !== 0 || $from.depth < 1) return false;
  if ($from.parent.type.name === "heading") {
    if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(), state.schema.nodes.paragraph));
    return true;
  }
  const quoteLine =
    $from.parent.type.name === "paragraph" &&
    $from.depth >= 2 &&
    $from.node(-1).type.name === "blockquote" &&
    $from.index(-1) === 0;
  return quoteLine && turnInto({ type: "paragraph" })(state, dispatch);
};

// Above the quote's own "> " rule, which still runs where a toggle can't go.
export const TurnIntoShortcuts = Extension.create({
  name: "turnIntoShortcuts",
  priority: 200,
  addInputRules() {
    return [
      new InputRule({
        find: TOGGLE_SHORTCUT,
        // In a rule, `state.tr` is the transaction the rule dispatches.
        handler: ({ state, range }) =>
          toggleFromShortcut(state.tr, range.from, range.to) ? undefined : null,
      }),
      ...SHORTCUTS.map(
        ({ find, target }) =>
          new InputRule({
            find,
            handler: ({ state, range, match }) => {
              const t = target(match);
              const u = unitAt(state.selection.$from);
              const toggle = u?.node.type.name === "details";
              // A heading can't hold a toggle's body, so "# " in a title is left as typed.
              if (!u || !(u.wrapper || toggle) || isAlready(u, t)) return null;
              if (toggle && t.type === "heading") return null;
              return turnIntoTr(state.tr.delete(range.from, range.to), t) ? undefined : null;
            },
          }),
      ),
      // With "> " taken, a quote is '" ', as in Notion.
      wrappingInputRule({ find: /^\s*"\s$/, type: this.editor.schema.nodes.blockquote }),
    ];
  },
  addKeyboardShortcuts() {
    const keys: Record<string, () => boolean> = {};
    for (const { target, digit } of KINDS)
      if (digit)
        keys[`Mod-Alt-${digit}`] = () => {
          turnIntoAll(target)(this.editor.state, this.editor.view.dispatch);
          return true;
        };
    keys.Backspace = () => plainFirst(this.editor.state, this.editor.view.dispatch);
    return keys;
  },
});
