// The document schema: TipTap extensions plus three custom nodes that let any
// markdown file round-trip without loss, and toggles (web/editor/toggle.ts).
//
// - rawBlock / rawInline hold markdown the editor has no rich node for (HTML,
//   footnotes, reference definitions, math). They render as a read-only chip
//   and serialize back byte-for-byte.
// - softBreak is a newline inside a paragraph (hard-wrapped prose, common in
//   CLAUDE.md files). It renders as a space but serializes back to "\n", so
//   editing one word in a wrapped paragraph doesn't unwrap the whole thing.
//
// This file must stay DOM-free at import time: the tests and the diff engine
// build the schema in Bun without a browser.

import {
  Extension,
  getSchema,
  mergeAttributes,
  Node,
  type AnyExtension,
  type Editor,
} from "@tiptap/core";
import Image from "@tiptap/extension-image";
import Code from "@tiptap/extension-code";
import { BulletList, ListItem, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { TableCell, TableHeader, TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import StarterKit from "@tiptap/starter-kit";
import { BlockKeys, BlockKeysFirst } from "../editor/blocks";
import { itemNesting, sinkKeepingChildren } from "../editor/listIndent";
import { blockSelectRange } from "../editor/selectBlock";
import { Details, DetailsContent, DetailsSummary, ToggleKeys } from "../editor/toggle";
import { TurnIntoShortcuts } from "../editor/turnInto";

// Maps an image's markdown src to the URL the browser loads. The web app
// points local paths at the server's /api/asset route for the open file (see
// web/editor/images.ts); the tests and diff engine keep the identity default.
let resolveImageSrc: (src: string) => string = (src) => src;
export function setImageSrcResolver(fn: (src: string) => string): void {
  resolveImageSrc = fn;
}

// The markdown src stays in the node (and in data-src), so the rewritten URL
// never leaks back into the file, even through copy and paste.
const LocalImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (el: HTMLElement) => el.getAttribute("data-src") ?? el.getAttribute("src"),
        renderHTML: (attrs: { src?: string | null }) =>
          attrs.src ? { src: resolveImageSrc(attrs.src), "data-src": attrs.src } : {},
      },
    };
  },
  // In the editor an image shows its alt text underneath as a caption, since the
  // alt text is what becomes the caption in Notion (Jesse, 2026-10-03). Selecting
  // the image opens a toolbar to edit it (EditorView.tsx). Only runs in a browser.
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("span");
      dom.className = "img-figure";
      const img = document.createElement("img");
      const caption = document.createElement("span");
      caption.className = "img-caption";
      const render = (n: typeof node) => {
        const src = String(n.attrs.src ?? "");
        const alt = String(n.attrs.alt ?? "");
        img.src = resolveImageSrc(src);
        img.dataset.src = src;
        img.alt = alt;
        caption.textContent = alt || "Add a caption";
        caption.classList.toggle("no-caption", !alt);
      };
      render(node);
      dom.append(img, caption);
      return {
        dom,
        update: (n) => {
          if (n.type !== node.type) return false;
          render(n);
          return true;
        },
      };
    };
  },
});

export const RawBlock = Node.create({
  name: "rawBlock",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return { source: { default: "" }, kind: { default: "raw" } };
  },
  parseHTML() {
    return [{ tag: "div[data-raw-block]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-raw-block": "",
        class: "raw-block",
        title: `${node.attrs.kind} (kept as-is, edit in raw mode)`,
      }),
      ["span", { class: "raw-kind" }, String(node.attrs.kind)],
      ["pre", {}, String(node.attrs.source)],
    ];
  },
});

export const RawInline = Node.create({
  name: "rawInline",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { source: { default: "" } };
  },
  parseHTML() {
    return [{ tag: "span[data-raw-inline]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-raw-inline": "", class: "raw-inline" }),
      String(node.attrs.source),
    ];
  },
});

export const SoftBreak = Node.create({
  name: "softBreak",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  parseHTML() {
    return [{ tag: "span[data-soft-break]" }];
  },
  renderHTML() {
    return ["span", { "data-soft-break": "", class: "soft-break" }, " "];
  },
  renderText() {
    return " ";
  },
});

// Lists remember whether they were loose (blank lines between items), and
// items whether their children were, so an edited list keeps its spacing.
const spreadAttr = { default: false, rendered: false };

// Table cells remember their column alignment (markdown `:---:`) so an edited
// table doesn't lose it.
const alignAttr = {
  align: {
    default: null as string | null,
    parseHTML: (el: HTMLElement) => el.style.textAlign || null,
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs.align ? { style: `text-align: ${attrs.align}` } : {},
  },
};

// Tab and Shift-Tab on a list or task item (Jesse, 2026-10-12). Tab indents the item
// without pushing its sub-items deeper (listIndent.ts). Shift-Tab unindents a nested
// item and does nothing on a top-level one, rather than turning it into a paragraph.
function indentKeys(editor: Editor, name: string) {
  return {
    Tab: () =>
      editor.commands.command(({ state, dispatch }) =>
        sinkKeepingChildren(state, dispatch, name),
      ) || editor.commands.sinkListItem(name),
    "Shift-Tab": () => {
      const nesting = itemNesting(editor.state, name);
      if (nesting === "none") return false;
      return nesting === "top" || editor.commands.liftListItem(name) || true;
    },
  };
}

// Tab and Shift-Tab only ever indent or unindent. Where neither is possible they do
// nothing, instead of letting the browser move focus out of the editor (Jesse,
// 2026-10-12). Lowest priority, so the list and table keymaps get the key first.
const TabTrap = Extension.create({
  name: "tabTrap",
  priority: 1,
  addKeyboardShortcuts: () => ({ Tab: () => true, "Shift-Tab": () => true }),
});

// Cmd-A selects the current block's text first, then the whole document on a second
// press (selectBlock.ts). High priority, so it runs before the core select-all.
const BlockSelectAll = Extension.create({
  name: "blockSelectAll",
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      "Mod-a": () => {
        const range = blockSelectRange(this.editor.state);
        return range ? this.editor.commands.setTextSelection(range) : false;
      },
    };
  },
});

export function baseExtensions(opts: { placeholder?: boolean } = {}): AnyExtension[] {
  const exts: AnyExtension[] = [
    StarterKit.configure({
      link: { openOnClick: false, autolink: true, linkOnPaste: true },
      codeBlock: { HTMLAttributes: { class: "code-block" } },
      underline: false, // markdown has no underline
      code: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
    }),
    ListItem.extend({
      addAttributes: () => ({ spread: spreadAttr }),
      addKeyboardShortcuts() {
        return { ...this.parent?.(), ...indentKeys(this.editor, this.name) };
      },
    }),
    // Stock Code excludes every other mark, which would silently drop the
    // link from [`lab/foo`](url), a pattern all over this repo's docs.
    Code.extend({ excludes: "" }),
    BulletList.extend({ addAttributes: () => ({ spread: spreadAttr }) }),
    OrderedList.extend({
      addAttributes() {
        return { ...this.parent?.(), spread: spreadAttr };
      },
    }),
    LocalImage.configure({ inline: true }),
    TaskList.extend({ addAttributes: () => ({ spread: spreadAttr }) }),
    TaskItem.configure({ nested: true }).extend({
      addAttributes() {
        return { ...this.parent?.(), spread: spreadAttr };
      },
      addKeyboardShortcuts() {
        return { ...this.parent?.(), ...indentKeys(this.editor, this.name) };
      },
    }),
    TableKit.configure({
      // The block handle selects a whole table to move, copy or delete it
      // (handle.ts). Without this the table plugin turns that into a
      // selection of its cells.
      table: { resizable: false, allowTableNodeSelection: true },
      tableCell: false,
      tableHeader: false,
    }),
    tableCellWithAlign(),
    tableHeaderWithAlign(),
    RawBlock,
    RawInline,
    SoftBreak,
    Details,
    DetailsSummary,
    DetailsContent,
    ToggleKeys,
    BlockKeysFirst,
    BlockKeys,
    TurnIntoShortcuts,
    TabTrap,
    BlockSelectAll,
  ];
  if (opts.placeholder) {
    exts.push(
      Placeholder.configure({
        // An empty toggle has its own placeholders (styles.css).
        placeholder: ({ node }) =>
          node.type.name === "heading"
            ? "Heading"
            : node.type.name === "details"
              ? ""
              : "Type '/' for commands",
      }),
    );
  }
  return exts;
}

function tableCellWithAlign() {
  return TableCell.extend({
    addAttributes() {
      return { ...this.parent?.(), ...alignAttr };
    },
  });
}

function tableHeaderWithAlign() {
  return TableHeader.extend({
    addAttributes() {
      return { ...this.parent?.(), ...alignAttr };
    },
  });
}

let cachedSchema: ReturnType<typeof getSchema> | null = null;

export function editorSchema() {
  cachedSchema ??= getSchema(baseExtensions());
  return cachedSchema;
}
