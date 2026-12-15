// The block handle, as in Notion (Jesse, 2026-11-01). Hovering a block shows
// "+" and a grip in the gutter beside it:
//
// - "+" adds an empty line below the block (above it with ⌥) and opens the "/"
//   menu there. Beside a list item the new line is an item of the same kind.
// - Clicking the grip opens a menu that turns the block into another kind,
//   duplicates, moves or deletes it (blocks.ts and turnInto.ts do the work).
//   With a selection across several blocks that includes this one, the menu
//   acts on all of them.
// - Dragging the grip moves the block, with what's nested under it, through
//   ProseMirror's own drop handling (the drop cursor shows where it lands).
//
// The handle and menu are plain DOM on document.body, fixed over the page, so
// the document's own layout never changes. Only runs in a browser.

import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  type Command,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { blockAt, deleteBlocks, duplicateBlocks, moveBlocks } from "./blocks";
import { currentKind, KINDS, turnIntoAll } from "./turnInto";

const ACTIONS: { title: string; keys: string; cmd: Command }[] = [
  { title: "Duplicate", keys: "⌘D", cmd: duplicateBlocks },
  { title: "Move up", keys: "⌘⇧↑", cmd: moveBlocks(-1) },
  { title: "Move down", keys: "⌘⇧↓", cmd: moveBlocks(1) },
  { title: "Delete", keys: "", cmd: deleteBlocks },
];

const GRIP =
  '<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true"><g fill="currentColor"><circle cx="2.5" cy="3" r="1.4"/><circle cx="7.5" cy="3" r="1.4"/><circle cx="2.5" cy="8" r="1.4"/><circle cx="7.5" cy="8" r="1.4"/><circle cx="2.5" cy="13" r="1.4"/><circle cx="7.5" cy="13" r="1.4"/></g></svg>';
const PLUS =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2.5v11M2.5 8h11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

const ITEMS = new Set(["listItem", "taskItem"]);

// The picked block (while its menu is open) gets a highlight, as in Notion.
const pickedKey = new PluginKey<number | null>("pickedBlock");

type Hovered = { pos: number; node: PMNode };

// Puts the selection in the block: a cursor at the start of its text, or the
// block itself when it has no text or is a table (whose cells the block
// commands leave to the table keys). A text selection that reaches into the
// block stays, so the menu acts on everything selected.
function selectBlock(view: EditorView, b: Hovered): void {
  const { state } = view;
  const sel = state.selection;
  const end = b.pos + b.node.nodeSize;
  if (!sel.empty && !(sel instanceof NodeSelection) && sel.from < end && sel.to > b.pos) return;
  const inside = Selection.findFrom(state.doc.resolve(b.pos + 1), 1, true);
  const next =
    inside && inside.from < end && b.node.type.spec.tableRole !== "table"
      ? TextSelection.create(state.doc, inside.from)
      : NodeSelection.create(state.doc, b.pos);
  view.dispatch(state.tr.setSelection(next));
}

class HandleView {
  private handle = document.createElement("div");
  private menu: HTMLDivElement | null = null;
  private hovered: Hovered | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  constructor(private view: EditorView) {
    this.handle.className = "block-handle";
    this.handle.innerHTML = `<button type="button" class="block-add" title="Add a line below (⌥: above)">${PLUS}</button><div class="block-grip" role="button" draggable="true" title="Drag to move, click for options">${GRIP}</div>`;
    this.handle.style.display = "none";
    document.body.appendChild(this.handle);

    // "+" keeps the editor's focus. The grip lets its mousedown through, and
    // is a div rather than a button: a browser may not start a drag from a
    // cancelled mousedown, and Firefox never drags a button.
    this.add.addEventListener("mousedown", (e) => e.preventDefault());
    this.handle.addEventListener("mouseenter", () => clearTimeout(this.hideTimer));
    this.handle.addEventListener("mouseleave", this.hideSoon);
    this.add.addEventListener("click", (e) => this.addLine(e.altKey));
    this.grip.addEventListener("click", () => (this.menu ? this.closeMenu() : this.openMenu()));
    this.grip.addEventListener("dragstart", this.dragStart);
    this.grip.addEventListener("dragend", this.dragEnd);
    // On the document: TipTap builds the view before it's in the page, so the
    // scrolling element isn't known yet, and scroll events don't bubble (the
    // capture phase sees them all).
    document.addEventListener("mousemove", this.onMove);
    document.documentElement.addEventListener("mouseleave", this.hideSoon);
    document.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
    view.dom.addEventListener("keydown", this.onKey);
  }

  // The element the document scrolls in, found when needed.
  private get scroller(): HTMLElement {
    return (this.view.dom.closest(".doc-scroll") as HTMLElement | null) ?? document.documentElement;
  }

  private get add() {
    return this.handle.firstElementChild as HTMLButtonElement;
  }
  private get grip() {
    return this.handle.lastElementChild as HTMLElement;
  }

  private onMove = (e: MouseEvent) => {
    if (this.menu || !this.view.editable || !this.view.dom.isConnected) return;
    // Held still while a button is down: moving the grip under a drag that's
    // starting cancels it in Chrome, and the handle shouldn't follow a text
    // selection being dragged out either.
    if (e.buttons) return;
    // Over the handle itself it stays where it is.
    if (this.handle.contains(e.target as Node)) return;
    const box = this.view.dom.getBoundingClientRect();
    // From the gutter up to a short way left of the text, as in Notion.
    if (
      e.clientX < box.left - 90 ||
      e.clientX > box.right ||
      e.clientY < box.top ||
      e.clientY > box.bottom
    )
      return this.hideSoon();
    const left = Math.min(Math.max(e.clientX, box.left + 4), box.right - 4);
    const at = this.view.posAtCoords({ left, top: e.clientY });
    const b = at ? blockAt(this.view.state.doc, at.inside >= 0 ? at.inside : at.pos) : null;
    if (!b) return this.hideSoon();
    clearTimeout(this.hideTimer);
    this.hovered = b;
    this.place();
  };

  private onScroll = (e: Event) => {
    if (this.menu?.contains(e.target as Node)) return;
    if (this.menu) this.closeMenu();
    if (this.hovered) this.place();
  };

  // Typing hides the handle until the mouse moves again.
  private onKey = () => {
    if (!this.menu) this.hide();
  };

  private hideSoon = () => {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (!this.menu) this.hide();
    }, 250);
  };

  private hide() {
    this.handle.style.display = "none";
    this.hovered = null;
  }

  // Beside the block's first line, left of its bullet, checkbox or arrow.
  private place() {
    const b = this.hovered;
    const dom = b && (this.view.nodeDOM(b.pos) as HTMLElement | null);
    if (!b || !dom || !(dom instanceof HTMLElement)) return this.hide();
    const box = (
      ITEMS.has(b.node.type.name) ? (dom.parentElement ?? dom) : dom
    ).getBoundingClientRect();
    let top = dom.getBoundingClientRect().top;
    let bottom = top + 24;
    const text = Selection.findFrom(this.view.state.doc.resolve(b.pos + 1), 1, true);
    if (text && text.from < b.pos + b.node.nodeSize) {
      try {
        const c = this.view.coordsAtPos(text.from);
        top = c.top;
        bottom = c.bottom;
      } catch {
        // keep the block's own top
      }
    }
    const view = this.scroller.getBoundingClientRect();
    if (bottom < view.top || top > view.bottom) return this.hide();
    this.handle.style.display = "flex";
    const w = this.handle.offsetWidth;
    const h = this.handle.offsetHeight;
    this.handle.style.left = `${Math.max(2, box.left - w - 4)}px`;
    this.handle.style.top = `${(top + bottom) / 2 - h / 2}px`;
  }

  private run(cmd: Command) {
    const b = this.hovered;
    if (!b) return;
    selectBlock(this.view, b);
    cmd(this.view.state, this.view.dispatch);
    this.view.focus();
  }

  private addLine(above: boolean) {
    const b = this.hovered;
    if (!b) return;
    const { state } = this.view;
    const { schema } = state;
    const item = ITEMS.has(b.node.type.name);
    const line = item
      ? b.node.type.create(null, schema.nodes.paragraph.create())
      : schema.nodes.paragraph.create();
    const at = above ? b.pos : b.pos + b.node.nodeSize;
    const tr = state.tr.insert(at, line);
    tr.setSelection(TextSelection.create(tr.doc, at + (item ? 2 : 1)));
    // "/" opens the command menu, as Notion's "+" does.
    tr.insertText("/");
    this.view.dispatch(tr.scrollIntoView());
    this.view.focus();
    this.hide();
  }

  private dragStart = (e: DragEvent) => {
    const b = this.hovered;
    if (!b || !e.dataTransfer) return;
    const sel = NodeSelection.create(this.view.state.doc, b.pos);
    this.view.dispatch(this.view.state.tr.setSelection(sel));
    // ProseMirror's drop reads its own drag state: the slice, that it moves,
    // and the node to delete from where it was.
    this.view.dragging = {
      slice: sel.content(),
      move: true,
      node: sel,
    } as typeof this.view.dragging;
    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData("text/plain", b.node.textContent);
    const dom = this.view.nodeDOM(b.pos);
    if (dom instanceof HTMLElement) e.dataTransfer.setDragImage(dom, 0, 0);
  };

  // ProseMirror clears its drag state on a dragend inside the editor, and the
  // grip is outside it. Left set, a drag dropped elsewhere would make the next
  // dropped image file read as this block moving.
  private dragEnd = () => {
    const dragging = this.view.dragging;
    setTimeout(() => {
      if (this.view.dragging === dragging) this.view.dragging = null;
    }, 50);
    this.hide();
  };

  private openMenu() {
    const b = this.hovered;
    if (!b) return;
    selectBlock(this.view, b);
    this.view.dispatch(this.view.state.tr.setMeta(pickedKey, b.pos));
    const kind = JSON.stringify(currentKind(this.view.state));
    const menu = document.createElement("div");
    menu.className = "slash-menu block-menu";
    const rows: { el: HTMLButtonElement; run: () => void }[] = [];
    const section = (title: string) => {
      const h = document.createElement("div");
      h.className = "block-menu-title";
      h.textContent = title;
      menu.appendChild(h);
    };
    const row = (title: string, hint: string, run: () => void, on = false) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `slash-item${on ? " on" : ""}`;
      el.innerHTML = `<span></span><span class="slash-hint"></span>`;
      (el.firstChild as HTMLElement).textContent = (on ? "✓ " : "") + title;
      (el.lastChild as HTMLElement).textContent = hint;
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", () => this.choose(run));
      el.addEventListener("mouseenter", () => this.activate(rows.findIndex((r) => r.el === el)));
      rows.push({ el, run });
      menu.appendChild(el);
    };
    section("Turn into");
    for (const k of KINDS)
      row(
        k.title,
        k.digit ? `⌘⌥${k.digit}` : "",
        () => this.run(turnIntoAll(k.target)),
        JSON.stringify(k.target) === kind,
      );
    section("Block");
    for (const a of ACTIONS) row(a.title, a.keys, () => this.run(a.cmd));
    document.body.appendChild(menu);
    const r = this.grip.getBoundingClientRect();
    const top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8);
    menu.style.position = "fixed";
    menu.style.left = `${Math.max(8, r.left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    this.menu = menu;
    this.rows = rows;
    this.activate(0);
    window.addEventListener("keydown", this.menuKey, true);
    window.addEventListener("mousedown", this.outside, true);
  }

  private rows: { el: HTMLButtonElement; run: () => void }[] = [];
  private active = 0;

  private activate(i: number) {
    this.rows[this.active]?.el.classList.remove("active");
    this.active = (i + this.rows.length) % this.rows.length;
    this.rows[this.active]?.el.classList.add("active");
    this.rows[this.active]?.el.scrollIntoView({ block: "nearest" });
  }

  private menuKey = (e: KeyboardEvent) => {
    // Keys typed somewhere else (the find bar) aren't the menu's.
    const target = e.target as HTMLElement | null;
    if (target && !this.view.dom.contains(target) && target.closest?.("input, textarea")) {
      this.closeMenu();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp")
      this.activate(this.active + (e.key === "ArrowDown" ? 1 : -1));
    else if (e.key === "Enter") {
      const row = this.rows[this.active];
      if (row) this.choose(row.run);
      else this.closeMenu();
    } else if (e.key === "Escape") {
      this.closeMenu();
      this.view.focus();
    } else {
      // Any other key closes the menu and goes where it was headed.
      if (!["Shift", "Meta", "Control", "Alt"].includes(e.key)) this.closeMenu();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  // Runs a menu row on the picked block, found again where its highlight is
  // now: an edit while the menu was open (Claude's, say) may have moved it.
  private choose(run: () => void) {
    const at = pickedKey.getState(this.view.state);
    const node = at === null || at === undefined ? null : this.view.state.doc.nodeAt(at);
    this.closeMenu();
    if (!node) return;
    this.hovered = { pos: at!, node };
    run();
  }

  private outside = (e: MouseEvent) => {
    if (this.menu?.contains(e.target as Node) || this.grip.contains(e.target as Node)) return;
    this.closeMenu();
  };

  private closeMenu() {
    this.menu?.remove();
    this.menu = null;
    this.rows = [];
    window.removeEventListener("keydown", this.menuKey, true);
    window.removeEventListener("mousedown", this.outside, true);
    if (!this.destroyed && pickedKey.getState(this.view.state) !== null)
      this.view.dispatch(this.view.state.tr.setMeta(pickedKey, null));
  }

  update() {
    if (this.menu) {
      // The picked block was deleted (an outside edit): nothing to act on.
      if (pickedKey.getState(this.view.state) === null) this.closeMenu();
    } else if (this.hovered) {
      // The block may have moved or gone (an outside edit can shrink the
      // document past it); the next mouse move finds it again.
      const { doc } = this.view.state;
      const node = this.hovered.pos < doc.content.size ? doc.nodeAt(this.hovered.pos) : null;
      if (node !== this.hovered.node) this.hide();
    }
  }

  destroy() {
    this.destroyed = true;
    this.closeMenu();
    clearTimeout(this.hideTimer);
    this.handle.remove();
    document.removeEventListener("mousemove", this.onMove);
    document.documentElement.removeEventListener("mouseleave", this.hideSoon);
    document.removeEventListener("scroll", this.onScroll, { capture: true });
    this.view.dom.removeEventListener("keydown", this.onKey);
  }
}

export const BlockHandle = Extension.create({
  name: "blockHandle",
  addProseMirrorPlugins() {
    return [
      new Plugin<number | null>({
        key: pickedKey,
        state: {
          init: () => null,
          apply(tr, prev) {
            const meta = tr.getMeta(pickedKey) as number | null | undefined;
            if (meta !== undefined) return meta;
            if (prev === null) return null;
            // Gone when the block itself was deleted.
            const r = tr.mapping.mapResult(prev);
            return r.deletedAfter ? null : r.pos;
          },
        },
        props: {
          decorations(state) {
            const at = pickedKey.getState(state);
            const node = at === null || at === undefined ? null : state.doc.nodeAt(at);
            return node
              ? DecorationSet.create(state.doc, [
                  Decoration.node(at!, at! + node.nodeSize, { class: "block-picked" }),
                ])
              : null;
          },
        },
        view: (view) => new HandleView(view),
      }),
    ];
  },
});
