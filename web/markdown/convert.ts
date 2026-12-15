// mdast <-> TipTap JSON conversion, plus the remark parse/stringify setup.
//
// Fidelity rules (see model.ts for the block-preservation layer on top):
// - Every mdast node maps to something. Nodes with no rich equivalent become
//   rawBlock/rawInline carrying their exact source, so nothing is dropped.
// - Soft line breaks survive as softBreak nodes, list looseness as `spread`,
//   table alignment as a cell attribute.
// - Serialization matches the repo's oxfmt style by default ("-" bullets,
//   "_" emphasis, "**" strong), but follows a file's own markers when it
//   already uses different ones.

import type { JSONContent } from "@tiptap/core";
import type * as M from "mdast";
import { defaultHandlers, type Handle } from "mdast-util-to-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import { unified } from "unified";

// Inline source written back verbatim, like `html`, except that remark keeps a
// line break before it (see inlineLeaf).
declare module "mdast" {
  interface RawInline extends Literal {
    type: "rawInline";
  }
  // A toggle: `<details>` + `<summary>` HTML around ordinary markdown blocks.
  // remark parses those as separate siblings (an html node, the blocks, another
  // html node), and groupToggles folds them into this node.
  interface Toggle extends Parent {
    type: "toggle";
    open: boolean;
    summary: PhrasingContent[];
    /** The summary's source, which `summary`'s positions index into */
    summarySrc: string;
    children: RootContent[];
    /** Source offsets of the opening tags (through `</summary>`) and of `</details>` */
    head?: [number, number];
    tail?: [number, number];
  }
  interface PhrasingContentMap {
    rawInline: RawInline;
  }
  interface BlockContentMap {
    toggle: Toggle;
  }
  interface RootContentMap {
    rawInline: RawInline;
    toggle: Toggle;
  }
}

export type MdStyle = { bullet: "-" | "*" | "+"; emphasis: "_" | "*"; strong: "*" | "_" };

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]);

export function parseMarkdown(src: string): M.Root {
  return parser.parse(src) as M.Root;
}

export function stringifyMarkdown(root: M.Root, style: MdStyle): string {
  return unified()
    .use(remarkGfm)
    .use(remarkStringify, {
      bullet: style.bullet,
      bulletOther: style.bullet === "-" ? "*" : "-",
      emphasis: style.emphasis,
      strong: style.strong,
      fence: "`",
      fences: true,
      rule: "-",
      listItemIndent: "one",
      incrementListMarker: true,
      handlers: {
        emphasis: starInsideWords(defaultHandlers.emphasis, "emphasis"),
        strong: starInsideWords(defaultHandlers.strong, "strong"),
        rawInline: (node: M.RawInline) => node.value,
        toggle: toggleHandler,
      },
    })
    .stringify(root);
}

// ---------------------------------------------------------------------------
// Toggles
// ---------------------------------------------------------------------------

// The opening tags, alone in their HTML block: `<details>` (or `<details open>`)
// and optionally `<summary>...</summary>`. Anything else in the block (body text
// with no blank line before it) leaves the whole thing a raw block.
const DETAILS_OPEN =
  /^<details(\s+open(?:\s*=\s*(?:""|''|"open"|'open'|open))?)?\s*>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*$/i;
const SUMMARY_ONLY = /^<summary>([\s\S]*?)<\/summary>\s*$/i;
const DETAILS_CLOSE = /^<\/details>\s*$/i;

function summaryPhrasing(src: string): M.PhrasingContent[] {
  const [first, ...rest] = parseMarkdown(src).children;
  if (!first) return [];
  if (first.type === "paragraph" && !rest.length) return first.children;
  // Summary text that reads as some other block ("# x", "- x") stays literal.
  return [{ type: "text", value: src, position: first.position }];
}

/**
 * Folds `<details>` ... `</details>` runs of sibling blocks into toggle nodes,
 * nested ones included. A `<details>` with no matching `</details>` among its
 * siblings is left as it was.
 */
export function groupToggles(nodes: M.RootContent[]): M.RootContent[] {
  type Frame = { open: M.Html; head: M.Html; isOpen: boolean; src: string; kids: M.RootContent[] };
  const out: M.RootContent[] = [];
  const stack: Frame[] = [];
  const target = () => (stack.length ? stack[stack.length - 1].kids : out);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type === "html") {
      const m = n.value.match(DETAILS_OPEN);
      if (m) {
        let head = n;
        let src = m[2];
        const next = nodes[i + 1];
        const sm =
          src === undefined && next?.type === "html" ? next.value.match(SUMMARY_ONLY) : null;
        if (sm) {
          head = next as M.Html;
          src = sm[1];
          i++;
        }
        stack.push({ open: n, head, isOpen: Boolean(m[1]), src: (src ?? "").trim(), kids: [] });
        continue;
      }
      if (stack.length && DETAILS_CLOSE.test(n.value)) {
        const f = stack.pop()!;
        target().push({
          type: "toggle",
          open: f.isOpen,
          summary: summaryPhrasing(f.src),
          summarySrc: f.src,
          children: f.kids,
          head: [f.open.position!.start.offset!, f.head.position!.end.offset!],
          tail: [n.position!.start.offset!, n.position!.end.offset!],
          position: { start: f.open.position!.start, end: n.position!.end },
        });
        continue;
      }
    }
    target().push(n);
  }
  while (stack.length) {
    const f = stack.pop()!;
    target().push(...(f.head === f.open ? [f.open] : [f.open, f.head]), ...f.kids);
  }
  return out;
}

export function toggleHead(open: boolean, summary: M.PhrasingContent[], style: MdStyle): string {
  const text = summary.length
    ? stringifyMarkdown(
        { type: "root", children: [{ type: "paragraph", children: summary }] },
        style,
      )
        .trim()
        .replace(/\n/g, " ")
    : "";
  return `<details${open ? " open" : ""}>\n<summary>${text}</summary>`;
}

// Blank lines around the body, so its first block isn't swallowed by the HTML
// block and GitHub renders it as markdown.
const toggleHandler: Handle = (node: M.Toggle, _parent, state, info) => {
  const { bullet, emphasis, strong } = state.options;
  const head = toggleHead(node.open, node.summary, {
    bullet: bullet ?? "-",
    emphasis: emphasis ?? "_",
    strong: strong ?? "*",
  });
  // The body is a container of its own: without this, a list first in it right
  // after a list beside the toggle (a sub-bullet turned into a toggle) would be
  // written with the other bullet, "*", as remark does for adjacent lists.
  state.bulletLastUsed = undefined;
  const body = state.containerFlow(node, state.createTracker(info).current());
  return `${head}\n\n${body ? `${body}\n\n` : ""}</details>`;
};

// "_" can't open or close emphasis inside a word, so remark would write "Claude
// EDITED" + italic "a lot" as "EDITE&#x44;_&#x61; lot_". Use "*" there, as oxfmt
// does ("EDITED*a lot*").
function starInsideWords(handle: Handle, option: "emphasis" | "strong"): Handle {
  const wrapped: Handle = (node, parent, state, info) => {
    const marker = state.options[option];
    if (marker === "_" && (isWordChar(info.before.slice(-1)) || isWordChar(info.after.charAt(0))))
      state.options[option] = "*";
    try {
      return handle(node, parent, state, info);
    } finally {
      state.options[option] = marker;
    }
  };
  return Object.assign(wrapped, { peek: (handle as Handle & { peek?: Handle }).peek });
}

// Anything that isn't whitespace or punctuation, as CommonMark's flanking rules see it.
const isWordChar = (c: string) => c !== "" && !/[\s\p{P}\p{S}]/u.test(c);

export function detectStyle(src: string): MdStyle {
  const bulletMatch = src.match(/^[ \t]*([-*+])[ \t]+(?![-*+][ \t]*$)\S/m);
  const underscoreEm = /(^|[^\w_])_(?![_\s])[^_\n]+?(?<!\s)_(?![\w_])/m.test(src);
  const starEm = /(^|[^\w*])\*(?![*\s])[^*\n]+?(?<!\s)\*(?![\w*])/m.test(src);
  const underscoreStrong = /__(?!\s)[^_\n]+?(?<!\s)__/.test(src);
  const starStrong = /\*\*(?!\s)[^*\n]+?(?<!\s)\*\*/.test(src);
  return {
    bullet: (bulletMatch?.[1] as MdStyle["bullet"]) ?? "-",
    emphasis: starEm && !underscoreEm ? "*" : "_",
    strong: underscoreStrong && !starStrong ? "_" : "*",
  };
}

// ---------------------------------------------------------------------------
// mdast -> TipTap JSON
// ---------------------------------------------------------------------------

type MarkJSON = { type: string; attrs?: Record<string, unknown> };

export type ToJsonCtx = {
  src: string;
  definitions: Map<string, M.Definition>;
};

export function makeCtx(src: string, root: M.Root): ToJsonCtx {
  const definitions = new Map<string, M.Definition>();
  const visit = (n: M.Nodes) => {
    if (n.type === "definition") definitions.set(n.identifier, n);
    if ("children" in n) for (const c of n.children) visit(c as M.Nodes);
  };
  visit(root);
  return { src, definitions };
}

// The node's exact source, with continuation lines dedented by the node's own
// start column so a raw block nested in a list doesn't gain indentation when
// the surrounding list is re-serialized.
function sourceOf(node: M.Nodes, ctx: ToJsonCtx): string {
  const p = node.position;
  if (!p || p.start.offset == null || p.end.offset == null) return "";
  const text = ctx.src.slice(p.start.offset, p.end.offset);
  const indent = p.start.column - 1;
  if (indent <= 0) return text;
  const pad = new RegExp(`^[ \\t]{0,${indent}}`);
  return text
    .split("\n")
    .map((line, i) => (i === 0 ? line : line.replace(pad, "")))
    .join("\n");
}

function raw(node: M.Nodes, ctx: ToJsonCtx): JSONContent {
  const source = node.type === "html" ? (node as M.Html).value : sourceOf(node, ctx);
  return { type: "rawBlock", attrs: { source, kind: node.type } };
}

export function blockToJSON(node: M.RootContent, ctx: ToJsonCtx): JSONContent {
  switch (node.type) {
    case "paragraph":
      return { type: "paragraph", content: inlineToJSON(node.children, [], ctx) };
    case "heading":
      return {
        type: "heading",
        attrs: { level: node.depth },
        content: inlineToJSON(node.children, [], ctx),
      };
    case "thematicBreak":
      return { type: "horizontalRule" };
    case "blockquote": {
      const content = groupToggles(node.children).map((c) => blockToJSON(c, ctx));
      return { type: "blockquote", content: content.length ? content : [{ type: "paragraph" }] };
    }
    case "toggle": {
      const summary = inlineToJSON(node.summary, [], { ...ctx, src: node.summarySrc });
      const body = node.children.map((c) => blockToJSON(c, ctx));
      return {
        type: "details",
        attrs: { open: node.open },
        content: [
          { type: "detailsSummary", content: summaryLine(summary) },
          { type: "detailsContent", content: body.length ? body : [{ type: "paragraph" }] },
        ],
      };
    }
    case "list":
      return listToJSON(node, ctx);
    case "code":
      if (node.meta) return raw(node, ctx);
      return {
        type: "codeBlock",
        attrs: { language: node.lang ?? null },
        content: node.value ? [{ type: "text", text: node.value }] : [],
      };
    case "table":
      return tableToJSON(node, ctx);
    default:
      return raw(node as M.Nodes, ctx);
  }
}

function listToJSON(node: M.List, ctx: ToJsonCtx): JSONContent {
  const spread = Boolean(node.spread);
  const isTask =
    node.children.length > 0 && node.children.some((i) => typeof i.checked === "boolean");
  const items = node.children.map((item) => ({
    type: isTask ? "taskItem" : "listItem",
    attrs: isTask
      ? { checked: Boolean(item.checked), spread: Boolean(item.spread) }
      : { spread: Boolean(item.spread) },
    content: listItemContent(item, ctx),
  }));
  if (isTask) return { type: "taskList", attrs: { spread }, content: items };
  if (node.ordered) {
    return { type: "orderedList", attrs: { start: node.start ?? 1, spread }, content: items };
  }
  return { type: "bulletList", attrs: { spread }, content: items };
}

function listItemContent(item: M.ListItem, ctx: ToJsonCtx): JSONContent[] {
  const content = groupToggles(item.children as M.RootContent[]).map((c) => blockToJSON(c, ctx));
  // listItem/taskItem content is "paragraph block*".
  if (content.length === 0 || content[0].type !== "paragraph")
    content.unshift({ type: "paragraph" });
  // A whitespace-only first paragraph ("- &#x20;", see guardEmptyNestedItems) is an
  // empty item.
  const first = content[0].content;
  if (first?.length && first.every((n) => n.type === "text" && !n.text?.trim()))
    content[0] = { type: "paragraph" };
  return content;
}

// A summary is one line: line breaks read as spaces.
function summaryLine(nodes: JSONContent[]): JSONContent[] {
  return nodes.map((n) =>
    n.type === "softBreak" || n.type === "hardBreak" ? { ...n, type: "text", text: " " } : n,
  );
}

function tableToJSON(node: M.Table, ctx: ToJsonCtx): JSONContent {
  return {
    type: "table",
    content: node.children.map((row, r) => ({
      type: "tableRow",
      content: row.children.map((cell, c) => ({
        type: r === 0 ? "tableHeader" : "tableCell",
        attrs: { align: node.align?.[c] ?? null },
        content: [{ type: "paragraph", content: inlineToJSON(cell.children, [], ctx) }],
      })),
    })),
  };
}

function withMarks(node: JSONContent, marks: MarkJSON[]): JSONContent {
  return marks.length ? { ...node, marks: marks.map((m) => ({ ...m })) } : node;
}

export function inlineToJSON(
  nodes: M.PhrasingContent[],
  marks: MarkJSON[],
  ctx: ToJsonCtx,
): JSONContent[] {
  const out: JSONContent[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case "text": {
        const lines = n.value.split("\n");
        lines.forEach((line, i) => {
          if (i > 0) out.push(withMarks({ type: "softBreak" }, marks));
          if (line) out.push(withMarks({ type: "text", text: line }, marks));
        });
        break;
      }
      case "emphasis":
        out.push(...inlineToJSON(n.children, [...marks, { type: "italic" }], ctx));
        break;
      case "strong":
        out.push(...inlineToJSON(n.children, [...marks, { type: "bold" }], ctx));
        break;
      case "delete":
        out.push(...inlineToJSON(n.children, [...marks, { type: "strike" }], ctx));
        break;
      case "inlineCode":
        // A code span's line ending renders as a space (CommonMark), and
        // remark writes it back as one, so normalize it here.
        if (n.value) {
          out.push(
            withMarks({ type: "text", text: n.value.replace(/\n/g, " ") }, [
              ...marks,
              { type: "code" },
            ]),
          );
        }
        break;
      case "break":
        out.push(withMarks({ type: "hardBreak" }, marks));
        break;
      case "link":
        out.push(
          ...inlineToJSON(
            n.children,
            [...marks, { type: "link", attrs: { href: n.url, title: n.title ?? null } }],
            ctx,
          ),
        );
        break;
      case "linkReference": {
        const def = ctx.definitions.get(n.identifier);
        if (def) {
          out.push(
            ...inlineToJSON(
              n.children,
              [...marks, { type: "link", attrs: { href: def.url, title: def.title ?? null } }],
              ctx,
            ),
          );
        } else {
          out.push(withMarks({ type: "rawInline", attrs: { source: sourceOf(n, ctx) } }, marks));
        }
        break;
      }
      case "image":
        out.push(
          withMarks(
            { type: "image", attrs: { src: n.url, alt: n.alt ?? null, title: n.title ?? null } },
            marks,
          ),
        );
        break;
      case "imageReference": {
        const def = ctx.definitions.get(n.identifier);
        out.push(
          def
            ? withMarks(
                {
                  type: "image",
                  attrs: { src: def.url, alt: n.alt ?? null, title: def.title ?? null },
                },
                marks,
              )
            : withMarks({ type: "rawInline", attrs: { source: sourceOf(n, ctx) } }, marks),
        );
        break;
      }
      case "html":
        out.push(withMarks({ type: "rawInline", attrs: { source: n.value } }, marks));
        break;
      default:
        out.push(
          withMarks({ type: "rawInline", attrs: { source: sourceOf(n as M.Nodes, ctx) } }, marks),
        );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// TipTap JSON -> mdast
// ---------------------------------------------------------------------------

export function blockToMdast(node: JSONContent): M.RootContent | null {
  const content = node.content ?? [];
  switch (node.type) {
    case "paragraph":
      if (content.length === 0) return null;
      return { type: "paragraph", children: inlineToMdast(content) };
    case "heading":
      return {
        type: "heading",
        depth: Number(node.attrs?.level ?? 1) as M.Heading["depth"],
        children: inlineToMdast(content),
      };
    case "horizontalRule":
      return { type: "thematicBreak" };
    case "blockquote":
      return { type: "blockquote", children: blocksToMdast(content) as M.BlockContent[] };
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const spread = Boolean(node.attrs?.spread);
      return {
        type: "list",
        ordered: node.type === "orderedList",
        start: node.type === "orderedList" ? Number(node.attrs?.start ?? 1) : null,
        spread,
        children: content.map((item) => ({
          type: "listItem",
          spread:
            Boolean(item.attrs?.spread) ||
            itemNeedsLoose(
              (item.content ?? []).map((c) => ({
                type: c.type ?? "",
                start: c.attrs?.start as number | undefined,
                source: c.attrs?.source as string | undefined,
              })),
            ),
          checked: item.type === "taskItem" ? Boolean(item.attrs?.checked) : null,
          children: guardEmptyNestedItems(blocksToMdast(item.content ?? []) as M.BlockContent[]),
        })),
      };
    }
    case "codeBlock":
      return {
        type: "code",
        lang: (node.attrs?.language as string | null) || null,
        meta: null,
        value: content.map((c) => c.text ?? "").join(""),
      };
    case "table": {
      const rows = content;
      const align = (rows[0]?.content ?? []).map(
        (cell) => (cell.attrs?.align as M.AlignType | undefined) ?? null,
      );
      return {
        type: "table",
        align,
        children: rows.map((row) => ({
          type: "tableRow",
          children: (row.content ?? []).map((cell) => ({
            type: "tableCell",
            children: cellInline(cell),
          })),
        })),
      };
    }
    case "rawBlock":
      return { type: "html", value: String(node.attrs?.source ?? "") };
    case "details": {
      const [summary, body] = content;
      return {
        type: "toggle",
        open: Boolean(node.attrs?.open),
        summary: inlineToMdast(summary?.content ?? []),
        summarySrc: "",
        children: blocksToMdast(body?.content ?? []),
      };
    }
    default:
      return null;
  }
}

// A table cell holds blocks, markdown cells hold one line of inline content:
// join multiple paragraphs with hard breaks.
function cellInline(cell: JSONContent): M.PhrasingContent[] {
  const out: M.PhrasingContent[] = [];
  for (const [i, block] of (cell.content ?? []).entries()) {
    if (i > 0) out.push({ type: "break" });
    out.push(...inlineToMdast(block.content ?? []));
  }
  return out;
}

export function blocksToMdast(nodes: JSONContent[]): M.RootContent[] {
  return nodes.map(blockToMdast).filter((n): n is M.RootContent => n !== null);
}

/** A block in a list item, as much as `itemNeedsLoose` needs to know of it. */
export type ItemChild = { type: string; start?: number; source?: string };

// Blocks that end on their own line, so nothing after them runs into them.
const SELF_ENDING = new Set(["heading", "codeBlock", "horizontalRule"]);
const UNORDERED_LISTS = new Set(["bulletList", "taskList"]);
const LIST_TYPES_ALL = new Set(["bulletList", "orderedList", "taskList"]);

// Whether `next` would be read as part of `prev` written on the line right
// after it, with no blank line between.
function runsInto(prev: ItemChild, next: ItemChild): boolean {
  if (next.type === "details") return true;
  if (SELF_ENDING.has(prev.type)) return false;
  if (prev.type === "paragraph") {
    // Only blocks that can interrupt a paragraph stay apart. A rule is
    // written "---", which under a line makes it a heading, and a numbered
    // list can only interrupt one when it starts at 1.
    const interrupts =
      next.type === "codeBlock" ||
      next.type === "heading" ||
      next.type === "blockquote" ||
      UNORDERED_LISTS.has(next.type) ||
      (next.type === "orderedList" && (next.start ?? 1) === 1) ||
      (next.type === "rawBlock" && opensHtmlBlock(next.source ?? ""));
    return !interrupts;
  }
  // A list, quote or table: a line of text after it is a lazy continuation
  // or a table row, and a quote after a quote is the same quote.
  if (prev.type === "blockquote" && next.type === "blockquote") return true;
  if (prev.type === "table" && next.type === "table") return true;
  if (LIST_TYPES_ALL.has(prev.type) || prev.type === "blockquote" || prev.type === "table") {
    if (next.type === "rawBlock") return !opensHtmlBlock(next.source ?? "");
    return next.type === "paragraph" || next.type === "table";
  }
  // Most raw HTML runs on to the next blank line; a comment or the like ends itself.
  if (prev.type === "rawBlock") return parseMarkdown(`${prev.source ?? ""}\nx`).children.length < 2;
  return false;
}

/**
 * Whether a list item holding these blocks has to be written loose (blank
 * lines between its blocks), however it was read: some block in it would
 * otherwise run into the one above (a paragraph into a paragraph or a list as
 * a lazy continuation, a table into a table, a quote into a quote, a rule
 * under text into a heading), or it holds a toggle, whose blank lines make
 * the item read back loose anyway. A tight item can hold a paragraph after a
 * heading, a code fence or a rule, and a list or quote after a paragraph,
 * which the files in this repo do, so those stay tight.
 */
export function itemNeedsLoose(children: ItemChild[]): boolean {
  return children.some((c, i) => c.type === "details" || (i > 0 && runsInto(children[i - 1], c)));
}

// Inside a list item, a nested list that starts with an empty item would be written
// as a bare "-" under the paragraph's text, which CommonMark reads as a setext
// heading underline, so the paragraph comes back as a heading (Jesse, 2026-10-10).
// Give that item a single space, written as "- &#x20;" and read back as empty by
// listItemContent.
function guardEmptyNestedItems(children: M.BlockContent[]): M.BlockContent[] {
  children.forEach((child, i) => {
    if (i === 0 || child.type !== "list" || children[i - 1].type !== "paragraph") return;
    const first = child.children[0];
    if (first && first.children.length === 0)
      first.children = [{ type: "paragraph", children: [{ type: "text", value: " " }] }];
  });
  return children;
}

const MARK_RANK: Record<string, number> = { link: 0, bold: 1, italic: 2, strike: 3 };

function sameMark(a: MarkJSON, b: MarkJSON): boolean {
  if (a.type !== b.type) return false;
  if (a.type !== "link") return true;
  return a.attrs?.href === b.attrs?.href && (a.attrs?.title ?? null) === (b.attrs?.title ?? null);
}

function wrapperMarks(n: JSONContent): MarkJSON[] {
  return ((n.marks ?? []) as MarkJSON[])
    .filter((m) => m.type in MARK_RANK)
    .sort((a, b) => MARK_RANK[a.type] - MARK_RANK[b.type]);
}

const hasMark = (list: MarkJSON[], m: MarkJSON) => list.some((x) => sameMark(x, m));

// Emphasis can't open or close next to whitespace ("**foo **" isn't bold), so
// move boundary whitespace out of any mark that starts or ends on it.
function hoistBoundaryWhitespace(nodes: JSONContent[]): JSONContent[] {
  const out: JSONContent[] = [];
  nodes.forEach((n, i) => {
    if (n.type !== "text" || !n.text || (n.marks ?? []).some((m) => m.type === "code")) {
      out.push(n);
      return;
    }
    const marks = (n.marks ?? []) as MarkJSON[];
    const prevMarks = wrapperMarks(nodes[i - 1] ?? {});
    const nextMarks = wrapperMarks(nodes[i + 1] ?? {});
    const opening = marks.filter(
      (m) => m.type in MARK_RANK && m.type !== "link" && !hasMark(prevMarks, m),
    );
    const closing = marks.filter(
      (m) => m.type in MARK_RANK && m.type !== "link" && !hasMark(nextMarks, m),
    );
    const [, lead, body, trail] = n.text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    const keep = (drop: MarkJSON[]) => marks.filter((m) => !drop.some((d) => sameMark(d, m)));
    if (lead && opening.length) out.push({ ...n, text: lead, marks: keep(opening) });
    else if (lead) out.push({ ...n, text: lead });
    if (body) out.push({ ...n, text: body });
    if (trail && closing.length) out.push({ ...n, text: trail, marks: keep(closing) });
    else if (trail) out.push({ ...n, text: trail });
  });
  return out;
}

export function inlineToMdast(nodes: JSONContent[]): M.PhrasingContent[] {
  const root: M.PhrasingContent[] = [];
  const stack: { mark: MarkJSON; children: M.PhrasingContent[] }[] = [];
  const container = () => (stack.length ? stack[stack.length - 1].children : root);
  const flat = hoistBoundaryWhitespace(nodes);
  const runLength = (from: number, m: MarkJSON) => {
    let i = from;
    while (i < flat.length && hasMark(wrapperMarks(flat[i]), m)) i++;
    return i - from;
  };

  for (const [i, n] of flat.entries()) {
    const marks = wrapperMarks(n);
    // Keep the open marks this node still has, up to the first it doesn't.
    let k = 0;
    while (k < stack.length && hasMark(marks, stack[k].mark)) k++;
    stack.length = k;
    // Open the rest with the longest-running outermost, so "~~**A** B~~" stays
    // that way instead of "**~~A~~**~~ B~~", whose "~~ " can't open. Ties keep
    // MARK_RANK's order (the sort is stable).
    const opening = marks
      .filter((m) => !stack.some((s) => sameMark(s.mark, m)))
      .map((m) => ({ m, run: runLength(i, m) }))
      .sort((a, b) => b.run - a.run)
      .map(({ m }) => m);
    for (const m of opening) {
      const children: M.PhrasingContent[] = [];
      let parent: M.PhrasingContent;
      if (m.type === "link") {
        parent = {
          type: "link",
          url: String(m.attrs?.href ?? ""),
          title: (m.attrs?.title as string | null) ?? null,
          children: children as M.Link["children"],
        };
      } else if (m.type === "bold") parent = { type: "strong", children };
      else if (m.type === "italic") parent = { type: "emphasis", children };
      else parent = { type: "delete", children };
      container().push(parent);
      stack.push({ mark: m, children });
    }
    const leaf = inlineLeaf(n);
    if (!leaf) continue;
    const c = container();
    const prev = c[c.length - 1];
    if (leaf.type === "text" && prev?.type === "text") prev.value += leaf.value;
    else if (leaf.type === "inlineCode" && prev?.type === "inlineCode") prev.value += leaf.value;
    else c.push(leaf);
  }
  return root;
}

function inlineLeaf(n: JSONContent): M.PhrasingContent | null {
  const isCode = (n.marks ?? []).some((m) => m.type === "code");
  switch (n.type) {
    case "text":
      return isCode
        ? { type: "inlineCode", value: n.text ?? "" }
        : { type: "text", value: n.text ?? "" };
    case "softBreak":
      return { type: "text", value: "\n" };
    case "hardBreak":
      return { type: "break" };
    case "image":
      return {
        type: "image",
        url: String(n.attrs?.src ?? ""),
        alt: (n.attrs?.alt as string | null) ?? null,
        title: (n.attrs?.title as string | null) ?? null,
      };
    case "rawInline": {
      // remark writes a line break before inline HTML as a space, since `<table>`
      // or `<!--` at the start of a line would open an HTML block. Most inline
      // sources can't (`<session>`, `<br>`, `[^1]`), so they keep their line break.
      const value = String(n.attrs?.source ?? "");
      return opensHtmlBlock(value) ? { type: "html", value } : { type: "rawInline", value };
    }
    default:
      return null;
  }
}

// Whether `source` at the start of a paragraph's next line would end the
// paragraph, asked of the same parser that reads the file back.
function opensHtmlBlock(source: string): boolean {
  return parseMarkdown(`x\n${source}`).children.length > 1;
}
