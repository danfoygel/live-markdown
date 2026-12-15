// Notion-style block editing (Jesse, 2026-11-01): Tab and Shift-Tab on any block
// or run of selected blocks, ⌘↵ on a to-do, Tab in a code block, and moving,
// duplicating and deleting blocks (⌘⇧↑ / ⌘⇧↓, ⌘D, and the block handle in
// handle.ts).
//
// Notion's document is a tree in which any block can hold children. In markdown
// only a list item and a toggle can (a quote's children would be quoted text), so:
//
// - A block is a list item, a toggle, or any other node in a container. A list
//   isn't a block of its own but a run of items of one kind, so a container's
//   blocks are its children with every list opened up into its items.
// - The containers are the document, a toggle's body and a list item, whose
//   blocks are everything after its own first line.
// - An edit rebuilds the stretch of the container it touches and groups the
//   items back into lists, joining neighbours of one kind, as markdown would on
//   the next reload. The nodes that move are the same objects afterwards, so
//   toggles in that stretch keep their open state and the selection stays on
//   the same text, both found again by identity.
//
// The finer commands that came first (listIndent.ts for a bullet among its
// siblings, toggle.ts for toggles) still run first where they apply. These take
// the cases they leave: a selection running across lists and toggles, a line
// under a list, the first item of a list under another list or a toggle, a
// line inside a bullet, and a bullet in a toggle.
//
// Pure ProseMirror, so the tests run it without a browser.

import { Extension } from "@tiptap/core";
import type { Node as PMNode, NodeType, ResolvedPos } from "@tiptap/pm/model";
import {
  type Command,
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { type ItemChild, itemNeedsLoose } from "../markdown/convert";
import { isOpen, toggleKey, type ToggleMeta } from "./toggle";

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);
const ITEMS = new Set(["listItem", "taskItem"]);
const isList = (n: PMNode) => LISTS.has(n.type.name);
const isItem = (n: PMNode) => ITEMS.has(n.type.name);
const isToggle = (n: PMNode) => n.type.name === "details";
const holdsChildren = (n: PMNode) => isItem(n) || isToggle(n);
const isEmptyPara = (n: PMNode | null | undefined) =>
  n?.type.name === "paragraph" && n.content.size === 0;

/** A block: a list item (with the list it came from, for its kind and numbering) or another node. */
export type Block = { node: PMNode; listType?: NodeType; list?: PMNode; index?: number };

// A block that moves to a new place starts a new list there rather than
// continuing its old list's numbering.
const fresh = (b: Block): Block =>
  b.listType ? { node: b.node, listType: b.listType } : { node: b.node };

/**
 * Items grouped back into lists. Neighbouring items of one kind share a list.
 * A list keeps its own start number, so it renumbers when its first items
 * move away, as in Notion. The part of a list split by a block in between
 * continues the numbers of the part above.
 */
export function group(blocks: Block[]): PMNode[] {
  const out: PMNode[] = [];
  const seen = new Set<PMNode>();
  let run: Block[] = [];
  const flush = () => {
    if (!run.length) return;
    const head = run[0];
    let attrs = head.list ? head.list.attrs : null;
    if (head.list && head.listType!.name === "orderedList" && seen.has(head.list))
      attrs = { ...attrs, start: Number(head.list.attrs.start ?? 1) + (head.index ?? 0) };
    for (const b of run) if (b.list) seen.add(b.list);
    out.push(
      head.listType!.create(
        attrs,
        run.map((b) => b.node),
      ),
    );
    run = [];
  };
  for (const b of blocks) {
    if (!b.listType) {
      flush();
      out.push(b.node);
      continue;
    }
    if (run.length && run[0].listType !== b.listType) flush();
    run.push(b);
  }
  flush();
  return out;
}

function needsLoose(item: PMNode): boolean {
  return itemNeedsLoose(childKinds(item));
}

/** A node's children as `itemNeedsLoose` takes them. */
export function childKinds(node: PMNode | PMNode[]): ItemChild[] {
  const out: ItemChild[] = [];
  const add = (c: PMNode) =>
    out.push({ type: c.type.name, start: c.attrs.start, source: c.attrs.source });
  if (Array.isArray(node)) node.forEach(add);
  else node.forEach(add);
  return out;
}

function withSpread(item: PMNode, spread: boolean): PMNode {
  return Boolean(item.attrs.spread) === spread
    ? item
    : item.type.create({ ...item.attrs, spread }, item.content, item.marks);
}

/** The blocks of a container node: its children (an item's after its first line), lists opened up. */
function blocksOf(node: PMNode): Block[] {
  const first = isItem(node) ? 1 : 0;
  const out: Block[] = [];
  node.forEach((child, _, ci) => {
    if (ci < first) return;
    if (isList(child))
      child.forEach((item, __, ii) =>
        out.push({ node: item, listType: child.type, list: child, index: ii }),
      );
    else out.push({ node: child });
  });
  return out;
}

/** `target` (an item or a toggle) with `moved` added after its own children. */
function adopt(target: PMNode, moved: Block[]): PMNode {
  if (isItem(target)) {
    const item = target.type.create(
      target.attrs,
      [target.child(0), ...group([...blocksOf(target), ...moved])],
      target.marks,
    );
    return withSpread(item, Boolean(target.attrs.spread) || needsLoose(item));
  }
  const body = target.child(1);
  const kids = body.childCount === 1 && isEmptyPara(body.firstChild) ? [] : blocksOf(body);
  return target.type.create(target.attrs, [
    target.child(0),
    body.type.create(body.attrs, group([...kids, ...moved])),
  ]);
}

/** `owner` (an item or a toggle) with only `kept` as its children. */
function keepOnly(owner: PMNode, kept: Block[], schema: EditorState["schema"]): PMNode {
  if (isItem(owner)) {
    const item = owner.type.create(owner.attrs, [owner.child(0), ...group(kept)], owner.marks);
    // An item that still holds blocks keeps its blank lines (they may be what
    // keeps a rule or a table apart from its text). One left with only its
    // line has none to keep, and reads back tight.
    if (item.childCount > 1)
      return withSpread(item, Boolean(owner.attrs.spread) || needsLoose(item));
    return withSpread(item, false);
  }
  const body = owner.child(1);
  const content = kept.length ? group(kept) : [schema.nodes.paragraph.create()];
  return owner.type.create(owner.attrs, [owner.child(0), body.type.create(body.attrs, content)]);
}

// ---------------------------------------------------------------------------
// Where the selection is, in blocks
// ---------------------------------------------------------------------------

type Step = { depth: number; block: number };

// How many blocks a container's children before child `ci` make.
function blocksBefore(c: PMNode, ci: number): number {
  let n = 0;
  for (let i = isItem(c) ? 1 : 0; i < ci; i++) n += isList(c.child(i)) ? c.child(i).childCount : 1;
  return n;
}

// The blocks holding `$pos`, outermost first: for each, the depth of its
// container and its index among the container's blocks.
// A position right before a block (a selected block's start) counts as in it.
function pathAt($pos: ResolvedPos): Step[] {
  const steps: Step[] = [];
  let d = 0;
  while ($pos.depth >= d) {
    const c = $pos.node(d);
    const ci = $pos.index(d);
    if (ci < (isItem(c) ? 1 : 0) || ci >= c.childCount) break;
    const child = c.child(ci);
    const base = blocksBefore(c, ci);
    if (isList(child)) {
      if ($pos.depth === d) {
        steps.push({ depth: d, block: base });
        break;
      }
      const ii = Math.min($pos.index(d + 1), child.childCount - 1);
      steps.push({ depth: d, block: base + ii });
      if ($pos.depth <= d + 1) break;
      d += 2;
      continue;
    }
    steps.push({ depth: d, block: base });
    if (isToggle(child) && $pos.depth >= d + 2 && $pos.index(d + 1) === 1) {
      d += 2;
      continue;
    }
    break;
  }
  return steps;
}

type Layout = {
  node: PMNode;
  depth: number;
  /** Where the container's content starts */
  start: number;
  blocks: Block[];
  /** Each block's position, and the container child it is in (the list, for an item) */
  pos: number[];
  child: number[];
  /** Where each container child starts */
  childPos: number[];
};

function layoutAt($pos: ResolvedPos, depth: number): Layout {
  const node = $pos.node(depth);
  const start = depth === 0 ? 0 : $pos.start(depth);
  const first = isItem(node) ? 1 : 0;
  const out: Layout = { node, depth, start, blocks: [], pos: [], child: [], childPos: [] };
  node.forEach((c, offset, ci) => {
    const at = start + offset;
    out.childPos.push(at);
    if (ci < first) return;
    if (isList(c)) {
      c.forEach((item, io, ii) => {
        out.blocks.push({ node: item, listType: c.type, list: c, index: ii });
        out.pos.push(at + 1 + io);
        out.child.push(ci);
      });
    } else {
      out.blocks.push({ node: c });
      out.pos.push(at);
      out.child.push(ci);
    }
  });
  return out;
}

/** The innermost block holding `pos`: a list item, a toggle, or another node in a container. */
export function blockAt(doc: PMNode, pos: number): { pos: number; node: PMNode } | null {
  const $pos = doc.resolve(pos);
  const steps = pathAt($pos);
  if (!steps.length) return null;
  const last = steps[steps.length - 1];
  const L = layoutAt($pos, last.depth);
  return { pos: L.pos[last.block], node: L.blocks[last.block].node };
}

type Run = { steps: Step[]; level: number; layout: Layout; from: number; to: number };

/**
 * The blocks the selection covers, as one run of siblings: those of the
 * innermost container holding both ends. A cursor's run is the block it's in.
 */
export function runAt(state: EditorState): Run | null {
  const sel = state.selection;
  const { $from } = sel;
  let $to = sel instanceof NodeSelection ? $from : sel.$to;
  // A selection that ends at the very start of a line (⇧↓ from a line's
  // start) doesn't take that line.
  if (!sel.empty && $to.parent.isTextblock && $to.parentOffset === 0 && !$from.sameParent($to)) {
    const back = Selection.findFrom(state.doc.resolve($to.before()), -1, true);
    if (back && back.from >= $from.pos) $to = back.$from;
  }
  const a = pathAt($from);
  const b = pathAt($to);
  let k = 0;
  while (k < a.length && k < b.length && a[k].block === b[k].block) k++;
  let level: number;
  let from: number;
  let to: number;
  if (k === a.length || k === b.length) {
    if (k === 0) return null;
    level = k - 1;
    from = to = a[level].block;
  } else {
    level = k;
    from = a[k].block;
    to = b[k].block;
  }
  return { steps: a, level, layout: layoutAt($from, a[level].depth), from, to };
}

function inTable($pos: ResolvedPos): boolean {
  for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.spec.tableRole) return true;
  return false;
}

// A quote is one block here, so inside one Tab and Shift-Tab are left to the
// list commands (a bullet in a quote indents within it).
function inQuote($pos: ResolvedPos): boolean {
  for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.name === "blockquote") return true;
  return false;
}

// ---------------------------------------------------------------------------
// Rebuilding a stretch of a container
// ---------------------------------------------------------------------------

type Rebuilt = { tr: Transaction; from: number; to: number };

/**
 * Replaces blocks [from, to] of a container with `next`. The rebuilt stretch
 * covers the whole lists those blocks are in, plus a list on either side, so
 * neighbouring lists of one kind end up as one.
 */
function replaceBlocks(
  state: EditorState,
  L: Layout,
  from: number,
  to: number,
  next: Block[],
): Rebuilt {
  let lo = L.child[from];
  let hi = L.child[to];
  if (lo > 0 && isList(L.node.child(lo - 1))) lo--;
  if (hi < L.node.childCount - 1 && isList(L.node.child(hi + 1))) hi++;
  const before = L.blocks.slice(L.child.indexOf(lo), from);
  const after = L.blocks.slice(to + 1, L.child.lastIndexOf(hi) + 1);
  let nodes = group([...before, ...next, ...after]);
  // A toggle's body and the document can't be left empty.
  if (!nodes.length && L.node.type.name !== "listItem" && L.node.type.name !== "taskItem") {
    const rest = L.node.childCount - (hi - lo + 1);
    if (!rest) nodes = [state.schema.nodes.paragraph.create()];
  }
  const start = L.childPos[lo];
  const end = L.childPos[hi] + L.node.child(hi).nodeSize;
  const tr = state.tr.replaceWith(start, end, nodes);
  // An item whose blocks changed is written loose or tight to fit them.
  if (isItem(L.node)) {
    const item = tr.doc.nodeAt(L.start - 1)!;
    const spread = item.childCount > 1 && (Boolean(L.node.attrs.spread) || needsLoose(item));
    if (spread !== Boolean(item.attrs.spread))
      tr.setNodeMarkup(L.start - 1, undefined, { ...item.attrs, spread });
  }
  return { tr, from: start, to: start + nodes.reduce((s, n) => s + n.nodeSize, 0) };
}

function findNode(doc: PMNode, from: number, to: number, node: PMNode): number | null {
  let found: number | null = null;
  doc.nodesBetween(from, to, (n, pos) => {
    if (found !== null) return false;
    if (n === node) {
      found = pos;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * Keeps every toggle in the rebuilt stretch open or closed as it was. `swap`
 * maps a rebuilt toggle to the one it replaced; toggles in `open` open.
 */
function keepToggles(
  state: EditorState,
  r: Rebuilt,
  swap: Map<PMNode, PMNode>,
  open: PMNode[] = [],
): void {
  const was = new Map<PMNode, boolean>();
  state.doc.descendants((n, pos) => {
    if (isToggle(n)) was.set(n, isOpen(state, pos));
    return !n.isTextblock;
  });
  for (const [now, old] of swap) if (was.has(old)) was.set(now, was.get(old)!);
  for (const n of open) was.set(n, true);
  const meta: Required<Pick<ToggleMeta, "open" | "close">> = { open: [], close: [] };
  r.tr.doc.nodesBetween(r.from, r.to, (n, pos) => {
    const want = was.get(n);
    if (want !== undefined) (want ? meta.open : meta.close).push(pos);
    return !n.isTextblock;
  });
  r.tr.setMeta(toggleKey, meta satisfies ToggleMeta);
}

/** Puts the selection back at the same offsets into blocks that moved (or their stand-ins). */
function keepSelection(
  state: EditorState,
  r: Rebuilt,
  ends: { node: PMNode; offset: number }[],
): void {
  const doc = r.tr.doc;
  const at = ends.map(({ node, offset }) => {
    const p = findNode(doc, r.from, r.to, node);
    return p === null ? null : Math.min(p + offset, doc.content.size);
  });
  if (at.some((p) => p === null)) return;
  if (state.selection instanceof NodeSelection) {
    const node = doc.nodeAt(at[0]!);
    if (node) r.tr.setSelection(NodeSelection.create(doc, at[0]!));
    return;
  }
  const [a, b] = at as number[];
  const $a = doc.resolve(a);
  const $b = doc.resolve(b ?? a);
  r.tr.setSelection(
    $a.parent.inlineContent && $b.parent.inlineContent
      ? TextSelection.create(doc, a, b ?? a)
      : Selection.near($a),
  );
}

// The selection's two ends, as offsets into the run's first and last blocks
// (or the blocks `swap` puts in their place).
function selectionEnds(state: EditorState, run: Run, swap: Map<PMNode, PMNode> = new Map()) {
  const { layout: L, from, to } = run;
  const back = new Map([...swap].map(([now, old]) => [old, now]));
  const head = state.selection.from;
  const tail = state.selection instanceof NodeSelection ? head : state.selection.to;
  return [
    { node: back.get(L.blocks[from].node) ?? L.blocks[from].node, offset: head - L.pos[from] },
    { node: back.get(L.blocks[to].node) ?? L.blocks[to].node, offset: tail - L.pos[to] },
  ];
}

// ---------------------------------------------------------------------------
// Tab and Shift-Tab
// ---------------------------------------------------------------------------

/**
 * Tab: the selected blocks become the last children of the block above them,
 * when that is a list item or a toggle (nothing else can hold children in
 * markdown). A bullet moved alone leaves its sub-bullets at their depth, as
 * sinkKeepingChildren does. False where it doesn't apply, or where the stock
 * list commands do it (items of one list).
 */
export const indentBlocks: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if (inTable($from) || inQuote($from)) return false;
  const run = runAt(state);
  if (!run || run.from === 0) return false;
  const { layout: L, from, to } = run;
  const target = L.blocks[from - 1];
  if (!holdsChildren(target.node)) return false;
  const stretch = L.blocks.slice(from - 1, to + 1);
  if (target.list && stretch.every((b) => b.list === target.list)) return false;
  if (dispatch) {
    const swap = new Map<PMNode, PMNode>();
    let moved = L.blocks.slice(from, to + 1).map(fresh);
    // A lone item moves without its sub-items when the selection is in its own line.
    const only = L.blocks[from].node;
    const sub = only.lastChild;
    if (
      from === to &&
      isItem(only) &&
      only.childCount > 1 &&
      sub &&
      isList(sub) &&
      state.selection.to <= L.pos[from] + 1 + only.firstChild!.nodeSize
    ) {
      const alone = only.type.create(
        only.attrs,
        only.content.cut(0, only.content.size - sub.nodeSize),
        only.marks,
      );
      swap.set(alone, only);
      const subs: Block[] = [];
      sub.forEach((item) => subs.push({ node: item, listType: sub.type }));
      moved = [{ node: alone, listType: L.blocks[from].listType }, ...subs];
    }
    const adopted = adopt(target.node, moved);
    swap.set(adopted, target.node);
    const ends = selectionEnds(state, run, swap);
    const r = replaceBlocks(state, L, from - 1, to, [{ ...target, node: adopted }]);
    keepToggles(state, r, swap, isToggle(adopted) ? [adopted] : []);
    keepSelection(state, r, ends);
    dispatch(r.tr.scrollIntoView());
  }
  return true;
};

/**
 * Shift-Tab: the selected blocks move out of the list item or toggle they're
 * in, to just after it. The blocks below them there come along, as the last
 * moved block's children when it can hold them (as in Notion), or else as
 * siblings. False at the top level, and for items of one nested list going
 * into a list of their own kind, which the stock list command lifts.
 */
export const outdentBlocks: Command = (state, dispatch) => {
  const { $from: $sel } = state.selection;
  if (inTable($sel) || inQuote($sel)) return false;
  const run = runAt(state);
  if (!run || run.level === 0) return false;
  const { layout: L, from, to } = run;
  const inItem = isItem(L.node);
  const runBlocks = L.blocks.slice(from, to + 1);
  const outer = layoutAt(state.selection.$from, run.steps[run.level - 1].depth);
  const o = run.steps[run.level - 1].block;
  // Items of one sub-list going into a list of their own kind are the stock
  // lift's. Into another kind (a to-do under a bullet) it would make them
  // paragraphs, or change their kind.
  const list = runBlocks[0].list;
  if (
    inItem &&
    list &&
    list.type === outer.blocks[o].listType &&
    runBlocks.every((b) => b.list === list)
  )
    return false;
  if (dispatch) {
    const owner = outer.blocks[o].node;
    const swap = new Map<PMNode, PMNode>();
    const tail = L.blocks.slice(to + 1);
    const last = runBlocks[runBlocks.length - 1];
    let moved = runBlocks.map(fresh);
    if (tail.length && holdsChildren(last.node)) {
      const grown = adopt(last.node, tail.map(fresh));
      swap.set(grown, last.node);
      moved = [...moved.slice(0, -1), { ...fresh(last), node: grown }];
    } else {
      moved = [...moved, ...tail.map(fresh)];
    }
    const kept = keepOnly(owner, L.blocks.slice(0, from), state.schema);
    swap.set(kept, owner);
    const ends = selectionEnds(state, run, swap);
    const r = replaceBlocks(state, outer, o, o, [{ ...outer.blocks[o], node: kept }, ...moved]);
    keepToggles(state, r, swap);
    keepSelection(state, r, ends);
    dispatch(r.tr.scrollIntoView());
  }
  return true;
};

// ---------------------------------------------------------------------------
// Code blocks: Tab indents the lines, Shift-Tab unindents them
// ---------------------------------------------------------------------------

const INDENT = "  ";

function codeLines(state: EditorState) {
  const { $from, $to } = state.selection;
  if (!$from.parent.type.spec.code || !$from.sameParent($to)) return null;
  const start = $from.start();
  const text = $from.parent.textContent;
  const lines: number[] = [];
  const from = $from.parentOffset;
  let at = from === 0 ? 0 : text.lastIndexOf("\n", from - 1) + 1;
  // A selection of whole lines ends at the start of the next one (⇧↓), which
  // isn't selected.
  const to = $to.parentOffset;
  const stop = to > from && text[to - 1] === "\n" ? to - 1 : to;
  for (;;) {
    lines.push(start + at);
    const nl = text.indexOf("\n", at);
    if (nl === -1 || nl >= stop) break;
    at = nl + 1;
  }
  return { start, text, lines };
}

export const indentCode: Command = (state, dispatch) => {
  const c = codeLines(state);
  if (!c) return false;
  if (dispatch) {
    const tr = state.tr;
    if (state.selection.empty) tr.insertText(INDENT);
    else for (const at of [...c.lines].reverse()) tr.insertText(INDENT, at);
    dispatch(tr.scrollIntoView());
  }
  return true;
};

export const dedentCode: Command = (state, dispatch) => {
  const c = codeLines(state);
  if (!c) return false;
  if (dispatch) {
    const tr = state.tr;
    for (const at of [...c.lines].reverse()) {
      const lead = /^(\t| {1,2})/.exec(c.text.slice(at - c.start))?.[0].length ?? 0;
      if (lead) tr.delete(at, at + lead);
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

// ---------------------------------------------------------------------------
// ⌘↵ on a to-do
// ---------------------------------------------------------------------------

/**
 * ⌘↵ checks or unchecks the to-do the cursor is in, as in Notion. With a
 * selection across several, it checks them all, or unchecks them all when
 * they all are. A toggle nearer the cursor than any to-do is the toggle keys'
 * (it opens or closes), and so is a bullet, so this passes there.
 */
export const toggleTodo: Command = (state, dispatch) => {
  const { $from, from, to } = state.selection;
  if ($from.parent.type.spec.code) return false;
  const items: { node: PMNode; pos: number }[] = [];
  if ($from.sameParent(state.selection.$to)) {
    for (let d = $from.depth; d > 0; d--) {
      const n = $from.node(d);
      if (isToggle(n) || n.type.name === "listItem") return false;
      if (n.type.name === "taskItem") {
        items.push({ node: n, pos: $from.before(d) });
        break;
      }
    }
  } else {
    // The to-dos whose own line the selection covers part of, leaving out
    // the ones hidden in a closed toggle.
    state.doc.nodesBetween(from, to, (n, pos) => {
      if (isToggle(n) && !isOpen(state, pos)) return false;
      if (n.type.name === "taskItem" && pos + n.firstChild!.nodeSize > from && pos + 2 < to)
        items.push({ node: n, pos });
      return !n.isTextblock;
    });
  }
  if (!items.length) return false;
  if (dispatch) {
    const checked = !items.every((i) => i.node.attrs.checked);
    const tr = state.tr;
    for (const i of items) tr.setNodeMarkup(i.pos, undefined, { ...i.node.attrs, checked });
    dispatch(tr);
  }
  return true;
};

// ---------------------------------------------------------------------------
// Moving, duplicating and deleting blocks
// ---------------------------------------------------------------------------

/** ⌘⇧↑ / ⌘⇧↓: swaps the selected blocks with the block above or below them, in their container. */
export function moveBlocks(dir: -1 | 1): Command {
  return (state, dispatch) => {
    const run = runAt(state);
    if (!run || inTable(state.selection.$from)) return false;
    const { layout: L, from, to } = run;
    const other = dir === -1 ? from - 1 : to + 1;
    // At the edge of its container there's nowhere to go; keep the key from
    // moving the cursor instead. The empty line TipTap keeps at the end of the
    // document counts as the edge.
    if (other < 0 || other >= L.blocks.length) return true;
    if (L.depth === 0 && other === L.blocks.length - 1 && isEmptyPara(L.blocks[other].node))
      return true;
    if (dispatch) {
      const ends = selectionEnds(state, run);
      const mid = L.blocks.slice(from, to + 1);
      const next = dir === -1 ? [...mid, L.blocks[other]] : [L.blocks[other], ...mid];
      const lo = Math.min(from, other);
      const hi = Math.max(to, other);
      const r = replaceBlocks(state, L, lo, hi, next);
      keepToggles(state, r, new Map());
      keepSelection(state, r, ends);
      dispatch(r.tr.scrollIntoView());
    }
    return true;
  };
}

/** ⌘D: a copy of the selected blocks right after them, with the selection on the copy. */
export const duplicateBlocks: Command = (state, dispatch) => {
  const run = runAt(state);
  if (!run || inTable(state.selection.$from)) return false;
  if (dispatch) {
    const { layout: L, from, to } = run;
    const mid = L.blocks.slice(from, to + 1);
    // A deep copy, all new node objects (Node.copy returns the same one for the
    // same content), so the copy and its toggles can be told from the original.
    const copies = mid.map((b) => ({
      ...fresh(b),
      node: state.schema.nodeFromJSON(b.node.toJSON()),
    }));
    // Each copied toggle starts open or closed like the one it copies.
    const swap = new Map<PMNode, PMNode>();
    mid.forEach((b, i) => {
      const [olds, news] = [togglesIn(b.node), togglesIn(copies[i].node)];
      olds.forEach((t, k) => swap.set(news[k], t));
    });
    const ends = selectionEnds(state, run).map((e, i) => ({
      node: copies[i === 0 ? 0 : copies.length - 1].node,
      offset: e.offset,
    }));
    const r = replaceBlocks(state, L, from, to, [...mid, ...copies]);
    keepToggles(state, r, swap);
    keepSelection(state, r, ends);
    dispatch(r.tr.scrollIntoView());
  }
  return true;
};

// A node's toggles, itself included, in document order.
function togglesIn(node: PMNode): PMNode[] {
  const out = isToggle(node) ? [node] : [];
  node.descendants((n) => {
    if (isToggle(n)) out.push(n);
    return !n.isTextblock;
  });
  return out;
}

/**
 * Deletes the selected blocks, children and all (the block handle's Delete).
 * The cursor goes to the start of the block below, or the end of the one above.
 */
export const deleteBlocks: Command = (state, dispatch) => {
  const run = runAt(state);
  if (!run) return false;
  if (dispatch) {
    const { layout: L, from, to } = run;
    const r = replaceBlocks(state, L, from, to, []);
    keepToggles(state, r, new Map());
    const doc = r.tr.doc;
    const next = L.blocks[to + 1]?.node;
    const prev = L.blocks[from - 1]?.node;
    // They may sit outside the rebuilt stretch (a paragraph's neighbours).
    const nextAt = next ? findNode(doc, 0, doc.content.size, next) : null;
    const prevAt = prev ? findNode(doc, 0, doc.content.size, prev) : null;
    const sel =
      nextAt !== null
        ? Selection.findFrom(doc.resolve(nextAt + 1), 1, true)
        : prevAt !== null
          ? Selection.findFrom(doc.resolve(prevAt + prev!.nodeSize - 1), -1, true)
          : null;
    const at = Math.min(r.from, doc.content.size);
    r.tr.setSelection(sel ?? Selection.near(doc.resolve(at), at > 0 ? -1 : 1));
    dispatch(r.tr.scrollIntoView());
  }
  return true;
};

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

// Before the toggle keys (200): ⌘↵ on a to-do checks it even inside a toggle,
// and Tab in a code block indents its text even right after a toggle.
export const BlockKeysFirst = Extension.create({
  name: "blockKeysFirst",
  priority: 250,
  addKeyboardShortcuts() {
    const run = (cmd: Command) => () => cmd(this.editor.state, this.editor.view.dispatch);
    return {
      "Mod-Enter": run(toggleTodo),
      Tab: run(indentCode),
      "Shift-Tab": run(dedentCode),
    };
  },
});

// After the toggle keys, before the list keymaps (100), which would otherwise
// trap Shift-Tab on a line inside a bullet, and whose Tab moves a line under a
// list only when the cursor is at its start.
export const BlockKeys = Extension.create({
  name: "blockKeys",
  priority: 150,
  addKeyboardShortcuts() {
    const run = (cmd: Command) => () => cmd(this.editor.state, this.editor.view.dispatch);
    return {
      Tab: run(indentBlocks),
      "Shift-Tab": run(outdentBlocks),
      "Mod-Shift-ArrowUp": run(moveBlocks(-1)),
      "Mod-Shift-ArrowDown": run(moveBlocks(1)),
      "Mod-d": run(duplicateBlocks),
    };
  },
});
