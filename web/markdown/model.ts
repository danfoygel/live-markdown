// The source-preservation layer. A markdown file is parsed into top-level
// blocks, each remembering its exact source text. Saving re-serializes only
// the blocks that changed (and, inside a changed list, only the items that
// changed, inside a changed toggle only the blocks that changed); everything
// else goes back to disk byte-for-byte. So a one-word
// edit produces a one-line git diff, and Claude's (or anyone's) formatting is
// never rewritten.

import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type * as M from "mdast";
import { lcsOps, runsOf } from "../lib/lcs";
import {
  blockToJSON,
  blocksToMdast,
  detectStyle,
  groupToggles,
  inlineToMdast,
  makeCtx,
  parseMarkdown,
  stringifyMarkdown,
  toggleHead,
  type MdStyle,
} from "./convert";

export type SourceItem = { key: string; src: string };

export type SourceBlock = {
  key: string;
  src: string;
  /** Present for lists: per-item sources for item-level preservation */
  list?: {
    type: string;
    bullet: string;
    ordered: boolean;
    start: number;
    constantNumber: boolean;
    spread: boolean;
    items: SourceItem[];
    /** itemGaps[j] = text between item j-1 and item j (itemGaps[0] unused) */
    itemGaps: string[];
  };
  /** Present for toggles: the tags around the body, and the body's own blocks */
  toggle?: {
    /** `<details>` through `</summary>`, and the summary and open state it holds */
    head: string;
    headKey: string;
    /** `</details>` */
    tail: string;
    blocks: SourceBlock[];
    gaps: string[];
    /** Text between the head and the first block, and between the last block and the tail */
    lead: string;
    trail: string;
  };
};

export type SourceModel = {
  text: string;
  /** Everything before the first block (frontmatter, leading blank lines) */
  prefix: string;
  /** Everything after the last block (normally the final newline) */
  suffix: string;
  blocks: SourceBlock[];
  /** gaps[i] = text between block i-1 and block i (gaps[0] unused) */
  gaps: string[];
  style: MdStyle;
};

export const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);

export function nodeKey(node: PMNode): string {
  return JSON.stringify(node.toJSON());
}

function offsets(n: M.Nodes): [number, number] {
  return [n.position!.start.offset!, n.position!.end.offset!];
}

// Converts one mdast block, falling back to an exact-source raw block if the
// conversion doesn't produce a node the schema accepts. That fallback is what
// guarantees no markdown is ever lost, whatever the converter gets wrong.
function toNode(child: M.RootContent, ctx: ReturnType<typeof makeCtx>, schema: Schema): PMNode {
  try {
    const node = schema.nodeFromJSON(blockToJSON(child, ctx));
    node.check();
    return node;
  } catch {
    const [s, e] = offsets(child);
    return schema.nodeFromJSON({
      type: "rawBlock",
      attrs: { source: ctx.src.slice(s, e), kind: child.type },
    });
  }
}

// The summary and open state, which the head's source stands for.
function toggleHeadKey(node: PMNode): string {
  return JSON.stringify([node.attrs.open, node.child(0).toJSON()]);
}

// Source blocks and the gaps between them, for mdast blocks and the nodes made from them.
function sourceBlocks(
  children: M.RootContent[],
  nodes: PMNode[],
  text: string,
): { blocks: SourceBlock[]; gaps: string[] } {
  const blocks: SourceBlock[] = [];
  const gaps: string[] = [];
  children.forEach((child, i) => {
    const [s, e] = offsets(child);
    const node = nodes[i];
    const block: SourceBlock = { key: nodeKey(node), src: text.slice(s, e) };
    if (
      child.type === "list" &&
      LIST_TYPES.has(node.type.name) &&
      node.childCount === child.children.length
    ) {
      const items: SourceItem[] = [];
      const itemGaps: string[] = [""];
      child.children.forEach((item, j) => {
        const [is, ie] = offsets(item);
        if (j > 0) itemGaps.push(text.slice(offsets(child.children[j - 1])[1], is));
        items.push({ key: nodeKey(node.child(j)), src: text.slice(is, ie) });
      });
      const numbers = items.map((it) => Number(it.src.match(/^(\d+)[.)]/)?.[1] ?? NaN));
      block.list = {
        type: node.type.name,
        bullet: text[s] ?? "-",
        ordered: Boolean(child.ordered),
        start: child.start ?? 1,
        constantNumber: items.length > 1 && numbers.every((n) => n === numbers[0]),
        spread: Boolean(node.attrs.spread),
        items,
        itemGaps,
      };
    }
    if (child.type === "toggle" && node.type.name === "details" && child.head && child.tail) {
      const kids = child.children;
      const body: PMNode[] = [];
      node.child(1).forEach((c) => body.push(c));
      if (body.length === kids.length || kids.length === 0) {
        const inner = sourceBlocks(kids, body, text);
        const [hs, he] = child.head;
        const [ts, te] = child.tail;
        block.toggle = {
          head: text.slice(hs, he),
          headKey: toggleHeadKey(node),
          tail: text.slice(ts, te),
          ...inner,
          lead: kids.length ? text.slice(he, offsets(kids[0])[0]) : "\n\n",
          trail: kids.length ? text.slice(offsets(kids[kids.length - 1])[1], ts) : "\n\n",
        };
      }
    }
    gaps.push(i === 0 ? "" : text.slice(offsets(children[i - 1])[1], s));
    blocks.push(block);
  });
  return { blocks, gaps };
}

export function parseDocument(text: string, schema: Schema): { doc: PMNode; model: SourceModel } {
  const root = parseMarkdown(text);
  const ctx = makeCtx(text, root);
  const children = groupToggles(root.children.filter((c, i) => !(i === 0 && c.type === "yaml")));
  const nodes = children.map((child) => toNode(child, ctx, schema));
  const { blocks, gaps } = sourceBlocks(children, nodes, text);
  const firstStart = children.length ? offsets(children[0])[0] : text.length;
  const lastEnd = children.length ? offsets(children[children.length - 1])[1] : 0;
  const model: SourceModel = {
    text,
    prefix: text.slice(0, firstStart),
    suffix: children.length ? text.slice(lastEnd) : "",
    blocks,
    gaps,
    style: detectStyle(text),
  };
  const doc = schema.node("doc", null, nodes.length ? nodes : [schema.node("paragraph")]);
  return { doc, model };
}

/** The blocks a save would write: empty paragraphs can't exist in markdown. */
export function contentBlocks(parent: PMNode): PMNode[] {
  const out: PMNode[] = [];
  parent.forEach((n) => {
    if (!(n.type.name === "paragraph" && n.childCount === 0)) out.push(n);
  });
  return out;
}

export function stringifyBlocks(nodes: PMNode[], style: MdStyle): string {
  const root: M.Root = { type: "root", children: blocksToMdast(nodes.map((n) => n.toJSON())) };
  return stringifyMarkdown(root, style).replace(/\n+$/, "");
}

// A serialized stretch of the output, with the original positions (slots) it
// occupies: an unchanged block's own index, or, for a rewritten block, the
// index of the original block it took the place of. Two pieces whose slots
// are adjacent get the original gap between them, so an edited block or list
// item keeps the blank lines around it (a single-word edit once dropped the
// blank line after a list item because the rewritten item got the list's
// usual gap instead).
type Piece = {
  text: string;
  first: number | null;
  last: number | null;
  /** The blocks it writes, at the top level or in a toggle's body */
  nodes?: PMNode[];
  /** Whether `text` was written fresh from `nodes`, rather than kept from the source */
  fresh?: boolean;
};

const UNORDERED = new Set(["bulletList", "taskList"]);

// A top-level item's marker line ("-", "*" or "+"), at most one space in.
// Lines indented further belong to an item's content (code included), so
// they're never taken for one.
const MARKER = /^ ?([-*+])(?=[ \t]|$)/gm;

function lastMarker(text: string): string | null {
  const all = [...text.matchAll(MARKER)];
  return all.length ? all[all.length - 1][1] : null;
}

function firstMarker(text: string): string | null {
  return /^ ?([-*+])(?=[ \t]|$)/.exec(text)?.[1] ?? null;
}

const endsUnordered = (p: Piece | undefined) =>
  UNORDERED.has(p?.nodes?.[p.nodes.length - 1]?.type.name ?? "");
const startsUnordered = (p: Piece | undefined) => UNORDERED.has(p?.nodes?.[0]?.type.name ?? "");

/**
 * Two bullet or to-do lists that touch read back as one list when they share a
 * marker (and a to-do anywhere in it makes the whole list to-dos), so one of
 * them switches marker, as remark itself does for neighbouring lists it
 * writes in one go. Turning one bullet of a list into a to-do, or Shift-Tab on
 * a to-do under a bullet, leaves such neighbours. The side written fresh
 * changes, so a list kept from the source keeps its lines.
 */
function separateLists(pieces: Piece[], style: MdStyle): void {
  const write = (p: Piece, bullet: string) =>
    stringifyBlocks(p.nodes!, { ...style, bullet: bullet as MdStyle["bullet"] });
  for (let i = 1; i < pieces.length; i++) {
    const a = pieces[i - 1];
    const b = pieces[i];
    if (!endsUnordered(a) || !startsUnordered(b)) continue;
    const marker = lastMarker(a.text);
    if (!marker || firstMarker(b.text) !== marker) continue;
    const other = marker === "-" ? "*" : "-";
    if (b.fresh) {
      b.text = write(b, other);
      continue;
    }
    // `a` may change only if its first list doesn't then meet the one before it.
    const before = pieces[i - 2];
    const guard = endsUnordered(before) && startsUnordered(a) ? lastMarker(before!.text) : null;
    const rewritten = a.fresh
      ? ["-", "*"]
          .map((bullet) => write(a, bullet))
          .find((t) => lastMarker(t) !== marker && (!guard || firstMarker(t) !== guard))
      : undefined;
    if (rewritten) a.text = rewritten;
    else b.text = b.text.replace(MARKER, (m) => m.replace(/[-*+]/, other));
  }
}

function join(pieces: Piece[], gaps: string[], fallback: string): string {
  let out = pieces[0]?.text ?? "";
  for (let i = 1; i < pieces.length; i++) {
    const a = pieces[i - 1];
    const b = pieces[i];
    const adjacent = a.last !== null && b.first !== null && b.first === a.last + 1;
    out += (adjacent ? gaps[b.first!] : fallback) + b.text;
  }
  return out;
}

// The blocks `cur` written over the source blocks they came from: unchanged
// ones keep their source, and a changed list or toggle keeps its unchanged
// items or blocks. Null when there is nothing to write.
function serializeSeq(
  cur: PMNode[],
  blocks: SourceBlock[],
  gaps: string[],
  style: MdStyle,
): string | null {
  const runs = runsOf(
    lcsOps(
      blocks.map((b) => b.key),
      cur.map(nodeKey),
    ),
  );
  const pieces: Piece[] = [];
  for (const run of runs) {
    if (run.eq) {
      for (const [a, b] of run.pairs)
        pieces.push({ text: blocks[a].src, first: a, last: a, nodes: [cur[b]] });
      continue;
    }
    // Within a change, the k-th new block takes the k-th removed block's slot.
    const slotOf = (b: number): number | null => run.dels[run.inss.indexOf(b)] ?? null;
    const unused = run.dels.filter((a) => blocks[a].list || blocks[a].toggle);
    let fresh: number[] = [];
    const flush = () => {
      if (fresh.length) {
        const nodes = fresh.map((b) => cur[b]);
        pieces.push({
          text: stringifyBlocks(nodes, style),
          first: slotOf(fresh[0]),
          last: slotOf(fresh[fresh.length - 1]),
          nodes,
          fresh: true,
        });
      }
      fresh = [];
    };
    for (const b of run.inss) {
      const node = cur[b];
      const li = unused.findIndex((a) =>
        blocks[a].list ? blocks[a].list.type === node.type.name : node.type.name === "details",
      );
      if (li >= 0) {
        flush();
        const [a] = unused.splice(li, 1);
        const { list, toggle } = blocks[a];
        pieces.push({
          text: list
            ? serializeListItemwise(node, list, style)
            : serializeToggle(node, toggle!, style),
          first: a,
          last: a,
          nodes: [node],
        });
      } else {
        fresh.push(b);
      }
    }
    flush();
  }
  separateLists(pieces, style);
  return pieces.length ? join(pieces, gaps, "\n\n") : null;
}

export function serializeDocument(doc: PMNode, model: SourceModel): string {
  const body = serializeSeq(contentBlocks(doc), model.blocks, model.gaps, model.style);
  if (body === null) return model.blocks.length ? model.prefix.replace(/\n+$/, "\n") : model.prefix;
  let prefix = model.prefix;
  if (!model.blocks.length && prefix.trim()) {
    prefix = prefix.replace(/\n*$/, "\n\n");
  }
  const suffix = model.blocks.length ? model.suffix : "\n";
  // A rule written "---" on the file's first line would open frontmatter on
  // reload, hiding everything up to the next "---" rule, so it's written "***"
  // then. Only then: a first "---" with no closing one reads back as a rule,
  // and keeps its line.
  let text = body;
  if (
    !prefix &&
    contentBlocks(doc)[0]?.type.name === "horizontalRule" &&
    parseMarkdown(body + suffix).children[0]?.type === "yaml"
  )
    text = text.replace(/^ {0,3}-[ \t]*-[ \t]*-[- \t]*(?=\n|$)/, "***");
  return prefix + text + suffix;
}

// A changed toggle: its tags keep their source unless the summary or open
// state changed, and its body is written like a document of its own.
function serializeToggle(
  node: PMNode,
  toggle: NonNullable<SourceBlock["toggle"]>,
  style: MdStyle,
): string {
  const head =
    toggleHeadKey(node) === toggle.headKey
      ? toggle.head
      : toggleHead(
          Boolean(node.attrs.open),
          inlineToMdast(node.child(0).toJSON().content ?? []),
          style,
        );
  const body = serializeSeq(contentBlocks(node.child(1)), toggle.blocks, toggle.gaps, style);
  if (body === null) return `${head}\n\n${toggle.tail}`;
  return head + toggle.lead + body + toggle.trail + toggle.tail;
}

// A numbered item's source with its number set to `n`. When the number's
// width changes (9 to 10), the item's other lines move by the same amount, or
// they'd fall short of (or past) its content column: "10. Foo" above "   - sub"
// would leave the sub-bullet out of the item.
function renumber(text: string, n: number): string {
  const m = /^( *)(\d+)(?=[.)])/.exec(text);
  if (!m) return text;
  const delta = String(n).length - m[2].length;
  const lines = text.split("\n");
  lines[0] = `${m[1]}${n}${lines[0].slice(m[0].length)}`;
  if (delta)
    for (let i = 1; i < lines.length; i++) {
      // Lines at column 0 are lazy continuations, which need no indent.
      if (!lines[i].startsWith(" ")) continue;
      lines[i] =
        delta > 0
          ? " ".repeat(delta) + lines[i]
          : lines[i].replace(new RegExp(`^ {1,${-delta}}`), "");
    }
  return lines.join("\n");
}

function serializeListItemwise(
  node: PMNode,
  list: NonNullable<SourceBlock["list"]>,
  style: MdStyle,
): string {
  const items: PMNode[] = [];
  node.forEach((c) => items.push(c));
  const runs = runsOf(
    lcsOps(
      list.items.map((i) => i.key),
      items.map(nodeKey),
    ),
  );
  const itemStyle: MdStyle = {
    ...style,
    bullet: (["-", "*", "+"].includes(list.bullet)
      ? list.bullet
      : style.bullet) as MdStyle["bullet"],
  };
  // The editor's numbering wins: a list can start elsewhere once items join
  // or leave it at the top.
  const ordered = node.type.name === "orderedList";
  const start = ordered ? Number(node.attrs.start ?? list.start) : list.start;
  const pieces: Piece[] = [];
  for (const run of runs) {
    if (run.eq) {
      for (const [a] of run.pairs) pieces.push({ text: list.items[a].src, first: a, last: a });
      continue;
    }
    run.inss.forEach((b, k) => {
      const number = list.constantNumber ? start : start + b;
      const single = node.type.create({ ...node.attrs, start: number }, [items[b]]);
      const slot = run.dels[k] ?? null;
      pieces.push({ text: stringifyBlocks([single], itemStyle), first: slot, last: slot });
    });
  }
  // Kept items take their new numbers once items join, leave or move (only
  // the first one's counts when markdown is read, but "1. B" then "3. C" reads
  // oddly). Each piece is one item, in order.
  if (ordered)
    pieces.forEach((p, k) => (p.text = renumber(p.text, list.constantNumber ? start : start + k)));
  const joiner = mostCommon(list.itemGaps.slice(1)) ?? (list.spread ? "\n\n" : "\n");
  return join(pieces, list.itemGaps, joiner);
}

// ---------------------------------------------------------------------------
// Block-level three-way merge, for when the file changed on disk while the
// editor had unsaved edits. Non-overlapping changes merge cleanly, including
// edits to neighbouring blocks and to different items of one list (pass
// `baseItems`, each base block's list item keys, for the latter). When both
// sides changed the same block or item, the editor's version wins (you were
// typing there) and the disk version stays recoverable from history.
// `dropped` holds the disk side of each such conflict, a whole top-level
// block, so the editor can tell a watching Claude session its edit was lost.
// ---------------------------------------------------------------------------

export function mergeBlocks(
  baseKeys: string[],
  ours: PMNode[],
  theirs: PMNode[],
  baseItems?: (string[] | undefined)[],
): { nodes: PMNode[]; conflicts: number; dropped: PMNode[][] } {
  const oursKeys = ours.map(nodeKey);
  const theirsKeys = theirs.map(nodeKey);
  const mO = new Map<number, number>();
  const mT = new Map<number, number>();
  for (const o of lcsOps(baseKeys, oursKeys)) if (o.op === "eq") mO.set(o.a, o.b);
  for (const o of lcsOps(baseKeys, theirsKeys)) if (o.op === "eq") mT.set(o.a, o.b);
  const out: PMNode[] = [];
  const dropped: PMNode[][] = [];
  let i = 0;
  let o = 0;
  let t = 0;
  const same = (x: string[], y: string[]) =>
    x.length === y.length && x.every((k, idx) => k === y[idx]);
  // One block both sides changed. A list whose items changed on different
  // sides merges item by item; anything else keeps ours and reports theirs.
  const mergeOne = (b: number, our: PMNode, their: PMNode): PMNode => {
    const bk = baseKeys[b];
    const ok = nodeKey(our);
    const tk = nodeKey(their);
    if (ok === bk) return their;
    if (tk === bk || ok === tk) return our;
    const items = baseItems?.[b];
    if (items && LIST_TYPES.has(our.type.name) && our.type === their.type) {
      const kids = (n: PMNode) => {
        const c: PMNode[] = [];
        n.forEach((x) => c.push(x));
        return c;
      };
      const inner = mergeBlocks(items, kids(our), kids(their));
      if (!inner.dropped.length) return our.type.create(our.attrs, inner.nodes);
    }
    dropped.push([their]);
    return our;
  };
  const resolve = (bEnd: number, oEnd: number, tEnd: number) => {
    const bSlice = baseKeys.slice(i, bEnd);
    const oSlice = oursKeys.slice(o, oEnd);
    const tSlice = theirsKeys.slice(t, tEnd);
    const oursChanged = !same(bSlice, oSlice);
    const theirsChanged = !same(bSlice, tSlice);
    if (theirsChanged && !oursChanged) out.push(...theirs.slice(t, tEnd));
    else if (!oursChanged || !theirsChanged || same(oSlice, tSlice)) {
      out.push(...ours.slice(o, oEnd));
    } else if (bSlice.length === oSlice.length && oSlice.length === tSlice.length) {
      // Same number of blocks on all three sides: merge them pairwise, so
      // edits to neighbouring blocks both survive.
      for (let k = 0; k < bSlice.length; k++) out.push(mergeOne(i + k, ours[o + k], theirs[t + k]));
    } else {
      dropped.push(theirs.slice(t, tEnd));
      out.push(...ours.slice(o, oEnd));
    }
  };
  for (let k = 0; k < baseKeys.length; k++) {
    const ok = mO.get(k);
    const tk = mT.get(k);
    if (ok === undefined || tk === undefined || ok < o || tk < t) continue;
    resolve(k, ok, tk);
    out.push(ours[ok]);
    i = k + 1;
    o = ok + 1;
    t = tk + 1;
  }
  resolve(baseKeys.length, ours.length, theirs.length);
  return { nodes: out, conflicts: dropped.length, dropped };
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | undefined;
  for (const [v, c] of counts) if (best === undefined || c > counts.get(best)!) best = v;
  return best;
}
