// "/" command menu (Notion-style), built on @tiptap/suggestion with a small
// vanilla-DOM popup.

import { Extension, type Editor, type Range } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion";
import { turnInto, type Target } from "./turnInto";

type Item = {
  title: string;
  hint: string;
  keywords: string;
  run: (editor: Editor, range: Range) => void;
  /** Inserts a block rather than changing the current one, so not offered in a toggle's title */
  inserts?: boolean;
};

// Turns the block the cursor is in into `target`, whatever it is (turnInto.ts).
// The space typed before "/" after a word (the menu needs one) goes too, or it
// would be saved as a trailing "&#x20;".
const turn = (target: Target) => (e: Editor, r: Range) => {
  const space = e.state.doc.textBetween(Math.max(0, r.from - 1), r.from) === " ";
  e.chain()
    .focus()
    .deleteRange({ from: space ? r.from - 1 : r.from, to: r.to })
    .run();
  e.commands.command(({ state, dispatch }) => turnInto(target)(state, dispatch));
};

const ITEMS: Item[] = [
  {
    title: "Text",
    hint: "Plain paragraph",
    keywords: "paragraph p",
    run: turn({ type: "paragraph" }),
  },
  {
    title: "Heading 1",
    hint: "#",
    keywords: "h1 title",
    run: turn({ type: "heading", level: 1 }),
  },
  {
    title: "Heading 2",
    hint: "##",
    keywords: "h2 subtitle",
    run: turn({ type: "heading", level: 2 }),
  },
  {
    title: "Heading 3",
    hint: "###",
    keywords: "h3",
    run: turn({ type: "heading", level: 3 }),
  },
  {
    title: "Bulleted list",
    hint: "-",
    keywords: "ul bullet unordered",
    run: turn({ type: "bulletList" }),
  },
  {
    title: "Numbered list",
    hint: "1.",
    keywords: "ol ordered number",
    run: turn({ type: "orderedList" }),
  },
  {
    title: "To-do list",
    hint: "[ ]",
    keywords: "task todo checkbox",
    run: turn({ type: "taskList" }),
  },
  {
    title: "Toggle",
    hint: ">",
    keywords: "toggle collapse collapsible details expand fold",
    run: turn({ type: "details" }),
  },
  {
    title: "Quote",
    hint: '"',
    keywords: "blockquote",
    run: turn({ type: "blockquote" }),
  },
  {
    title: "Code block",
    hint: "```",
    keywords: "code pre",
    run: turn({ type: "codeBlock" }),
  },
  {
    title: "Divider",
    hint: "---",
    keywords: "hr rule line separator",
    run: (e, r) => e.chain().focus().deleteRange(r).setHorizontalRule().run(),
    inserts: true,
  },
  {
    title: "Table",
    hint: "3 × 3",
    keywords: "grid",
    run: (e, r) =>
      e.chain().focus().deleteRange(r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
    inserts: true,
  },
];

function filter(query: string, inTitle: boolean): Item[] {
  const q = query.toLowerCase().trim();
  return ITEMS.filter(
    (i) => !(inTitle && i.inserts) && (!q || `${i.title} ${i.keywords}`.toLowerCase().includes(q)),
  );
}

function renderer() {
  let el: HTMLDivElement | null = null;
  let items: Item[] = [];
  let index = 0;
  let props: SuggestionProps<Item> | null = null;

  const draw = () => {
    if (!el || !props) return;
    el.innerHTML = "";
    if (!items.length) {
      el.innerHTML = `<div class="slash-empty">No matches</div>`;
    }
    items.forEach((item, i) => {
      const b = document.createElement("button");
      b.className = `slash-item${i === index ? " active" : ""}`;
      b.innerHTML = `<span>${item.title}</span><span class="slash-hint">${item.hint}</span>`;
      b.onmousedown = (ev) => {
        ev.preventDefault();
        props?.command(item);
      };
      el!.appendChild(b);
    });
    const rect = props.clientRect?.();
    if (rect) {
      el.style.left = `${rect.left + window.scrollX}px`;
      el.style.top = `${rect.bottom + window.scrollY + 6}px`;
    }
  };

  return {
    onStart(p: SuggestionProps<Item>) {
      props = p;
      items = p.items;
      index = 0;
      el = document.createElement("div");
      el.className = "slash-menu";
      document.body.appendChild(el);
      draw();
    },
    onUpdate(p: SuggestionProps<Item>) {
      props = p;
      items = p.items;
      index = Math.min(index, Math.max(0, items.length - 1));
      draw();
    },
    onKeyDown({ event }: { event: KeyboardEvent }) {
      if (event.key === "ArrowDown") {
        index = (index + 1) % Math.max(1, items.length);
        draw();
        return true;
      }
      if (event.key === "ArrowUp") {
        index = (index - 1 + items.length) % Math.max(1, items.length);
        draw();
        return true;
      }
      if (event.key === "Enter") {
        if (items[index]) props?.command(items[index]);
        return true;
      }
      if (event.key === "Escape") {
        el?.remove();
        el = null;
        return true;
      }
      return false;
    },
    onExit() {
      el?.remove();
      el = null;
    },
  };
}

export const SlashCommands = Extension.create({
  name: "slashCommands",
  // While the menu is open, its keys (Enter, arrows, Escape) come first, ahead
  // of the toggle keys (priority 200) that would otherwise take Enter in a
  // toggle's title. When it's closed it passes every key on.
  priority: 300,
  addProseMirrorPlugins() {
    return [
      Suggestion<Item>({
        editor: this.editor,
        pluginKey: new PluginKey("slash"),
        char: "/",
        startOfLine: false,
        allow: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          return $from.parent.type.name !== "codeBlock";
        },
        items: ({ query, editor }) =>
          filter(query, editor.state.selection.$from.parent.type.name === "detailsSummary"),
        command: ({ editor, range, props }) => props.run(editor, range),
        render: renderer,
      }),
    ];
  },
});
