// Toggles: Notion-style collapsible blocks, saved in markdown as `<details>` +
// `<summary>` around ordinary blocks (convert.ts reads and writes them).
//
// - The schema is details > detailsSummary + detailsContent, the same shape as
//   TipTap's own Details extension, so `<details>` HTML pasted from GitHub or
//   Notion becomes a toggle.
// - Whether a toggle is open is view state, never saved: clicking the arrow
//   doesn't touch the file. A toggle starts the way the file has it
//   (`<details open>` starts open), and the plugin below remembers which ones
//   you flipped, mapped through every edit.
// - The selection never sits in a closed toggle's hidden body: anything that
//   puts it there (undo, a comment jump, a search) opens the toggle instead.
//
// Commands are plain ProseMirror commands so the tests can run them without a
// browser. Like schema.ts, nothing here touches the DOM at import time.

import { Extension, Node } from "@tiptap/core";
import { Fragment, type Node as PMNode, type ResolvedPos, type Schema } from "@tiptap/pm/model";
import {
  type Command,
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

type ToggleState = { flipped: number[]; decos: DecorationSet };
export type ToggleMeta = { flip?: number; open?: number[]; close?: number[] };

export const toggleKey = new PluginKey<ToggleState>("toggles");

function flippedOf(state: EditorState): number[] {
  return toggleKey.getState(state)?.flipped ?? [];
}

/** Whether the toggle at `pos` is open in this view. */
export function isOpen(state: EditorState, pos: number): boolean {
  const node = state.doc.nodeAt(pos);
  return Boolean(node?.attrs.open) !== flippedOf(state).includes(pos);
}

/** Positions of the closed toggles whose hidden body holds `$pos`, outermost first. */
export function closedTogglesAround(state: EditorState, $pos: ResolvedPos): number[] {
  const out: number[] = [];
  for (let d = 2; d <= $pos.depth; d++) {
    if ($pos.node(d).type.name !== "detailsContent") continue;
    const at = $pos.before(d - 1);
    if (!isOpen(state, at)) out.push(at);
  }
  return out;
}

/** `pos`, or the start of the closed toggle's summary it is hidden under. */
export function visiblePos(state: EditorState, pos: number): number {
  const [outer] = closedTogglesAround(state, state.doc.resolve(pos));
  return outer === undefined ? pos : outer + 2;
}

/** Opens every closed toggle around `pos`. Null when they all are already. */
export function revealTr(state: EditorState, pos: number): Transaction | null {
  const closed = closedTogglesAround(state, state.doc.resolve(pos));
  return closed.length ? state.tr.setMeta(toggleKey, { open: closed } satisfies ToggleMeta) : null;
}

/** Opens or closes the toggle at `pos`. Closing it moves a selection inside its body to its summary. */
export function flipTr(state: EditorState, pos: number): Transaction {
  const tr = state.tr.setMeta(toggleKey, { flip: pos } satisfies ToggleMeta);
  const node = state.doc.nodeAt(pos);
  if (node && isOpen(state, pos)) {
    const summaryEnd = pos + 1 + node.child(0).nodeSize - 1;
    const { from, to } = state.selection;
    if (to > summaryEnd + 1 && from < pos + node.nodeSize)
      tr.setSelection(TextSelection.create(tr.doc, summaryEnd));
  }
  return tr;
}

const isEmptyPara = (n: PMNode | null | undefined) =>
  n?.type.name === "paragraph" && n.content.size === 0;

function decorate(doc: PMNode, flipped: number[]): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "details") {
      const body = node.child(1);
      const cls = [
        "toggle",
        Boolean(node.attrs.open) !== flipped.includes(pos) && "is-open",
        node.child(0).content.size === 0 && "empty-summary",
        body.childCount === 1 && isEmptyPara(body.firstChild) && "empty-body",
      ];
      decos.push(
        Decoration.node(pos, pos + node.nodeSize, { class: cls.filter(Boolean).join(" ") }),
      );
    }
    return !node.isTextblock;
  });
  return DecorationSet.create(doc, decos);
}

export function togglePlugin(): Plugin<ToggleState> {
  return new Plugin<ToggleState>({
    key: toggleKey,
    state: {
      init: (_, state) => ({ flipped: [], decos: decorate(state.doc, []) }),
      apply(tr, prev, _old, state) {
        let flipped = prev.flipped;
        if (tr.docChanged) {
          // A toggle keeps its state through an edit that ends right before it
          // (the block above rewritten) and through one that replaces it in
          // place (an outside edit inside it), so either side surviving counts.
          flipped = flipped.flatMap((p) => {
            const after = tr.mapping.mapResult(p, 1);
            const before = tr.mapping.mapResult(p, -1);
            const r = !after.deleted ? after : !before.deleted ? before : null;
            return r && state.doc.nodeAt(r.pos)?.type.name === "details" ? [r.pos] : [];
          });
        }
        const openAt = (p: number) =>
          Boolean(state.doc.nodeAt(p)?.attrs.open) !== flipped.includes(p);
        const flip = (p: number) => {
          if (state.doc.nodeAt(p)?.type.name !== "details") return;
          flipped = flipped.includes(p) ? flipped.filter((x) => x !== p) : [...flipped, p];
        };
        const meta = tr.getMeta(toggleKey) as ToggleMeta | undefined;
        if (meta?.flip !== undefined) flip(meta.flip);
        for (const p of meta?.open ?? []) if (!openAt(p)) flip(p);
        for (const p of meta?.close ?? []) if (openAt(p)) flip(p);
        if (tr.selectionSet || tr.docChanged) {
          const $head = state.selection.$head;
          for (let d = 2; d <= $head.depth; d++) {
            if ($head.node(d).type.name !== "detailsContent") continue;
            const at = $head.before(d - 1);
            if (!openAt(at)) flip(at);
          }
        }
        if (!tr.docChanged && flipped === prev.flipped) return prev;
        return { flipped, decos: decorate(state.doc, flipped) };
      },
    },
    props: {
      decorations: (state) => toggleKey.getState(state)?.decos,
    },
  });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Inline content that fits a summary: line breaks become spaces, images are dropped. */
export function summaryContent(schema: Schema, content: Fragment): Fragment {
  const out: PMNode[] = [];
  content.forEach((n) => {
    if (n.type.name === "softBreak" || n.type.name === "hardBreak")
      out.push(schema.text(" ", n.marks));
    else if (n.isText || n.type.name === "rawInline") out.push(n);
  });
  return Fragment.fromArray(out);
}

/** Opens or closes the toggle the cursor is in, the innermost one (Cmd-Enter, as in Notion). */
export const flipToggle: Command = (state, dispatch) => {
  const { $head } = state.selection;
  if ($head.parent.type.spec.code) return false;
  for (let d = $head.depth; d > 0; d--) {
    if ($head.node(d).type.name !== "details") continue;
    if (dispatch) dispatch(flipTr(state, $head.before(d)));
    return true;
  }
  return false;
};

/**
 * Enter in a summary. The text after the cursor moves to a new line: the first
 * line of the body when the toggle is open, the line after it when closed.
 */
export const summaryEnter: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if ($from.parent.type.name !== "detailsSummary" || !$from.sameParent($to)) return false;
  if (dispatch) {
    const pos = $from.before($from.depth - 1);
    const rest = $from.parent.content.cut($to.parentOffset);
    const tr = state.tr.delete($from.pos, $from.end());
    const node = tr.doc.nodeAt(pos)!;
    const para = state.schema.nodes.paragraph.create(null, rest);
    let at: number;
    if (isOpen(state, pos)) {
      at = pos + 1 + node.child(0).nodeSize + 1;
      if (!rest.size && isEmptyPara(node.child(1).firstChild)) {
        dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)).scrollIntoView());
        return true;
      }
    } else {
      at = pos + node.nodeSize;
    }
    tr.insert(at, para);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)).scrollIntoView());
  }
  return true;
};

/** Backspace at the start of a summary turns the toggle back into a paragraph and its body. */
export const unwrapToggle: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "detailsSummary" || $from.parentOffset !== 0)
    return false;
  if (dispatch) {
    const pos = $from.before($from.depth - 1);
    const node = $from.node($from.depth - 1);
    const body = node.child(1);
    const blocks = [state.schema.nodes.paragraph.create(null, $from.parent.content)];
    if (!(body.childCount === 1 && isEmptyPara(body.firstChild)))
      body.forEach((c) => blocks.push(c));
    const tr = state.tr.replaceWith(pos, pos + node.nodeSize, blocks);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  }
  return true;
};

/** Enter on an empty last line of a toggle's body leaves the toggle, as in a list. */
export const exitToggle: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const d = $from.depth;
  if (!empty || d < 3 || !isEmptyPara($from.parent)) return false;
  const body = $from.node(d - 1);
  if (body.type.name !== "detailsContent" || $from.index(d - 1) !== body.childCount - 1)
    return false;
  if (dispatch) {
    const pos = $from.before(d - 2);
    const tr = state.tr;
    if (body.childCount > 1) tr.delete($from.before(d), $from.after(d));
    const at = tr.mapping.map(pos + $from.node(d - 2).nodeSize);
    tr.insert(at, state.schema.nodes.paragraph.create());
    dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)).scrollIntoView());
  }
  return true;
};

/** Backspace at the start of a toggle's first line joins that line onto the summary. */
export const joinIntoSummary: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const d = $from.depth;
  if (!empty || d < 3 || $from.parentOffset !== 0) return false;
  const block = $from.parent;
  const body = $from.node(d - 1);
  if (body.type.name !== "detailsContent" || $from.index(d - 1) !== 0) return false;
  if (!block.isTextblock || block.type.spec.code) return false;
  if (dispatch) {
    const pos = $from.before(d - 2);
    const summaryEnd = pos + 1 + $from.node(d - 2).child(0).nodeSize - 1;
    const tr = state.tr;
    if (body.childCount > 1) tr.delete($from.before(d), $from.after(d));
    else tr.replaceWith($from.before(d), $from.after(d), state.schema.nodes.paragraph.create());
    tr.insert(summaryEnd, summaryContent(state.schema, block.content));
    dispatch(tr.setSelection(TextSelection.create(tr.doc, summaryEnd)).scrollIntoView());
  }
  return true;
};

// The textblock the selection is in, when it's a direct child of a block
// container (not a list item's text, which lists indent themselves).
function selectedBlock(state: EditorState) {
  const { $from, $to } = state.selection;
  if (!$from.parent.isTextblock || !$from.sameParent($to) || $from.depth < 1) return null;
  const d = $from.depth;
  const parent = $from.node(d - 1);
  if (parent.type.name === "listItem" || parent.type.name === "taskItem") return null;
  return { $from, $to, d, parent, index: $from.index(d - 1), pos: $from.before(d) };
}

/** Tab on a line right after a toggle moves it into the end of that toggle, as in Notion. */
export const nestIntoToggle: Command = (state, dispatch) => {
  const sel = selectedBlock(state);
  if (!sel || sel.index === 0) return false;
  const prev = sel.parent.child(sel.index - 1);
  if (prev.type.name !== "details") return false;
  if (dispatch) {
    const block = sel.$from.parent;
    const prevPos = sel.pos - prev.nodeSize;
    const tr = state.tr.delete(sel.pos, sel.pos + block.nodeSize);
    // The end of the toggle's body is two tokens before the line (its closing
    // tags); an empty body's lone empty paragraph is replaced.
    const end = sel.pos - 2;
    const body = prev.child(1);
    const at = body.childCount === 1 && isEmptyPara(body.firstChild) ? end - 2 : end;
    tr.replaceWith(at, end, block);
    const shift = at + 1 - (sel.pos + 1);
    tr.setSelection(TextSelection.create(tr.doc, sel.$from.pos + shift, sel.$to.pos + shift));
    dispatch(tr.setMeta(toggleKey, { open: [prevPos] } satisfies ToggleMeta).scrollIntoView());
  }
  return true;
};

/**
 * Shift-Tab on a line in a toggle's body moves it out to just after the
 * toggle, taking the lines below it along so the order on screen holds.
 */
export const liftOutOfToggle: Command = (state, dispatch) => {
  const sel = selectedBlock(state);
  if (!sel || sel.parent.type.name !== "detailsContent") return false;
  if (dispatch) {
    const { $from, d, parent: body, index } = sel;
    const moved: PMNode[] = [];
    for (let i = index; i < body.childCount; i++) moved.push(body.child(i));
    const pos = $from.before(d - 2);
    const after = pos + $from.node(d - 2).nodeSize;
    const tr = state.tr;
    const end = $from.end(d - 1);
    if (index > 0) tr.delete(sel.pos, end);
    else tr.replaceWith(sel.pos, end, state.schema.nodes.paragraph.create());
    const at = tr.mapping.map(after);
    tr.insert(at, moved);
    const shift = at - sel.pos;
    tr.setSelection(TextSelection.create(tr.doc, $from.pos + shift, sel.$to.pos + shift));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);
const ITEMS = new Set(["listItem", "taskItem"]);

/**
 * A list item holding a toggle reads back as loose (the toggle's blank lines),
 * and convert.ts writes it loose, so the editor marks it loose too; one that no
 * longer holds a toggle goes back to its list's spacing. `pos` is inside the item.
 */
export function fitItemSpacing(tr: Transaction, pos: number): void {
  const $pos = tr.doc.resolve(pos);
  for (let d = $pos.depth; d > 0; d--) {
    const item = $pos.node(d);
    if (!ITEMS.has(item.type.name)) continue;
    let holds = false;
    item.forEach((c) => {
      if (c.type.name === "details") holds = true;
    });
    const spread = holds || Boolean($pos.node(d - 1).attrs.spread);
    if (spread !== Boolean(item.attrs.spread))
      tr.setNodeMarkup($pos.before(d), undefined, { ...item.attrs, spread });
    return;
  }
}

// The toggle whose title holds the selection.
function titleToggle(state: EditorState) {
  const { $from, $to } = state.selection;
  if ($from.parent.type.name !== "detailsSummary" || !$from.sameParent($to)) return null;
  const d = $from.depth - 1;
  return {
    $from,
    $to,
    d,
    node: $from.node(d),
    pos: $from.before(d),
    parent: $from.node(d - 1),
    index: $from.index(d - 1),
  };
}

// `toggle` with `extra` blocks added to the end of its body, as in Notion: the
// blocks below a block that moves out become its children.
function withBody(toggle: PMNode, extra: PMNode[]): PMNode {
  if (!extra.length) return toggle;
  const body = toggle.child(1);
  const kids: PMNode[] = [];
  if (!(body.childCount === 1 && isEmptyPara(body.firstChild))) body.forEach((c) => kids.push(c));
  return toggle.type.create(toggle.attrs, [
    toggle.child(0),
    body.type.create(body.attrs, [...kids, ...extra]),
  ]);
}

// Moves the selection along with a toggle that now starts at `at`, keeps it
// open if it was, and dispatches.
function finishMove(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  tr: Transaction,
  t: NonNullable<ReturnType<typeof titleToggle>>,
  at: number,
  open: number[],
): void {
  const shift = at - t.pos;
  tr.setSelection(TextSelection.create(tr.doc, t.$from.pos + shift, t.$to.pos + shift));
  const keep = isOpen(state, t.pos) ? [at] : [];
  dispatch(
    tr.setMeta(toggleKey, { open: [...keep, ...open] } satisfies ToggleMeta).scrollIntoView(),
  );
}

/**
 * Tab in a toggle's title tucks the toggle under the block above it, as in
 * Notion: into the last bullet of a list above (after its sub-bullets), or into
 * the end of a toggle above. Above anything else it does nothing, and it never
 * indents the bullet the toggle sits in.
 */
export const indentToggle: Command = (state, dispatch) => {
  const t = titleToggle(state);
  if (!t) return false;
  const prev = t.index > 0 ? t.parent.child(t.index - 1) : null;
  if (!prev || !(LISTS.has(prev.type.name) || prev.type.name === "details")) return true;
  if (dispatch) {
    // The end of the last item's content, or of the toggle's body: two closing
    // tokens before the toggle.
    const end = t.pos - 2;
    const prevBody = prev.type.name === "details" ? prev.child(1) : null;
    const at =
      prevBody && prevBody.childCount === 1 && isEmptyPara(prevBody.firstChild) ? end - 2 : end;
    const tr = state.tr.delete(t.pos, t.pos + t.node.nodeSize);
    tr.replaceWith(at, end, t.node);
    fitItemSpacing(tr, at);
    finishMove(state, dispatch, tr, t, at, prevBody ? [t.pos - prev.nodeSize] : []);
  }
  return true;
};

/**
 * Shift-Tab in a toggle's title moves the toggle out of the bullet or toggle it
 * is in, to just after it, as in Notion. The blocks below it there come along
 * as its body. At the top level it does nothing.
 */
export const outdentToggle: Command = (state, dispatch) => {
  const t = titleToggle(state);
  if (!t) return false;
  const inItem = ITEMS.has(t.parent.type.name);
  if (!inItem && t.parent.type.name !== "detailsContent") return true;
  if (dispatch) {
    // Small steps rather than rebuilding the list or toggle around it, so other
    // toggles in there keep their open state.
    const { $from, d, parent, index } = t;
    const below: PMNode[] = [];
    parent.forEach((c, _, i) => {
      if (i > index) below.push(c);
    });
    const moved = withBody(t.node, below);
    const tr = state.tr;
    // Take the toggle and the blocks below it out (a toggle's body can't be empty).
    if (index > 0) tr.delete(t.pos, $from.end(d - 1));
    else tr.replaceWith(t.pos, $from.end(d - 1), state.schema.nodes.paragraph.create());
    let at: number;
    if (inItem) {
      // Just after the item: split its list there, unless it's the last item.
      const list = $from.node(d - 2);
      const itemIndex = $from.index(d - 2);
      if (itemIndex === list.childCount - 1) {
        at = tr.mapping.map($from.after(d - 2));
      } else {
        // The numbered items after it keep their numbers.
        const attrs =
          list.type.name === "orderedList"
            ? { ...list.attrs, start: Number(list.attrs.start ?? 1) + itemIndex + 1 }
            : list.attrs;
        const split = tr.mapping.map($from.after(d - 1));
        tr.split(split, 1, [{ type: list.type, attrs }]);
        at = split + 1;
      }
      fitItemSpacing(tr, at - 2);
    } else {
      at = tr.mapping.map($from.after(d - 2));
    }
    tr.insert(at, moved);
    fitItemSpacing(tr, at);
    finishMove(state, dispatch, tr, t, at, below.length ? [at] : []);
  }
  return true;
};

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export const Details = Node.create({
  name: "details",
  group: "block",
  content: "detailsSummary detailsContent",
  defining: true,
  isolating: true,
  addAttributes() {
    return {
      // `<details open>` in the file: the toggle starts open. Clicking the
      // arrow never changes it (see the plugin).
      open: {
        default: false,
        parseHTML: (el: HTMLElement) => el.hasAttribute("open"),
        renderHTML: (attrs: { open?: boolean }) => (attrs.open ? { open: "" } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "details" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["details", HTMLAttributes, 0];
  },
  // Only runs in a browser.
  addNodeView() {
    return ({ editor, getPos }) => {
      const dom = document.createElement("div");
      dom.className = "toggle";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "toggle-btn";
      button.contentEditable = "false";
      button.tabIndex = -1;
      button.title = "Open or close";
      button.innerHTML =
        '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M5 3.2v9.6L12.2 8z" fill="currentColor"/></svg>';
      button.addEventListener("mousedown", (e) => e.preventDefault());
      button.addEventListener("click", () => {
        const pos = getPos();
        if (typeof pos === "number") editor.view.dispatch(flipTr(editor.state, pos));
      });
      const contentDOM = document.createElement("div");
      contentDOM.className = "toggle-body";
      dom.append(button, contentDOM);
      return {
        dom,
        contentDOM,
        update: (node) => node.type.name === "details",
        ignoreMutation: (m) => m.type !== "selection" && button.contains(m.target as HTMLElement),
      };
    };
  },
});

export const DetailsSummary = Node.create({
  name: "detailsSummary",
  // One line of text (markdown keeps a summary inside its HTML tag).
  content: "(text | rawInline)*",
  defining: true,
  isolating: true,
  selectable: false,
  parseHTML() {
    return [{ tag: "summary" }];
  },
  renderHTML() {
    return ["summary", { class: "toggle-summary" }, 0];
  },
});

export const DetailsContent = Node.create({
  name: "detailsContent",
  content: "block+",
  defining: true,
  selectable: false,
  parseHTML() {
    return [{ tag: 'div[data-type="detailsContent"]' }];
  },
  renderHTML() {
    return ["div", { "data-type": "detailsContent", class: "toggle-content" }, 0];
  },
});

// Keys and the view-state plugin. Above the default priority so these run
// before the stock Enter, Backspace and Mod-Enter handling; each one passes
// when it doesn't apply. The "> " shortcut is in turnInto.ts.
export const ToggleKeys = Extension.create({
  name: "toggleKeys",
  priority: 200,
  addKeyboardShortcuts() {
    const run = (cmd: Command) => () => cmd(this.editor.state, this.editor.view.dispatch);
    return {
      "Mod-Enter": run(flipToggle),
      Enter: () => run(summaryEnter)() || run(exitToggle)(),
      Backspace: () => run(unwrapToggle)() || run(joinIntoSummary)(),
      Tab: () => run(indentToggle)() || run(nestIntoToggle)(),
      "Shift-Tab": () => run(outdentToggle)() || run(liftOutOfToggle)(),
    };
  },
  addProseMirrorPlugins() {
    return [togglePlugin()];
  },
});
