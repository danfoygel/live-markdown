// Drawing proposed changes over the editor. Claude's aren't in the document:
// what they'd remove is struck through where it stands, and what they'd add is
// drawn in after it. The user's are already typed, so it's the other way
// around: their additions are marked, and what they removed is drawn in,
// struck through.

import { DOMSerializer, type Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Decoration } from "@tiptap/pm/view";
import { locate } from "../../shared/proposals";
import type { ProposalView } from "../../shared/types";
import { contentBlocks, parseDocument, type SourceModel } from "../markdown/model";
import { type DocChange, docChanges } from "./changes";

export type Drawn = { decos: Decoration[]; positions: Map<string, number> };

type Look = { cls: string; id?: string };

/** Content the document doesn't have, drawn at a position in it. */
function ghost(at: number, content: Fragment, tag: "ins" | "del", block: boolean, look: Look, side: number) {
  const key = `${tag} ${look.cls} ${JSON.stringify(content.toJSON())}`;
  return Decoration.widget(
    at,
    (view) => {
      const el = document.createElement(block ? "div" : "span");
      el.className = `prop prop-${tag} ${block ? "prop-block" : ""} ${look.cls}`;
      el.contentEditable = "false";
      el.append(DOMSerializer.fromSchema(view.state.schema).serializeFragment(content));
      return el;
    },
    { side, key, proposal: look.id, ignoreSelection: true },
  );
}

/** Marks content the document has. */
function mark(doc: PMNode, from: number, to: number, tag: "ins" | "del", block: boolean, look: Look): Decoration[] {
  const attrs = { class: `prop prop-${tag} ${look.cls}` };
  const spec = { proposal: look.id, inclusiveEnd: tag === "ins" };
  if (!block) return [Decoration.inline(from, to, attrs, spec)];
  const out: Decoration[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (pos < from) return true;
    out.push(Decoration.node(pos, pos + node.nodeSize, { class: `${attrs.class} prop-block` }, spec));
    return false;
  });
  return out;
}

const drawOver = (doc: PMNode, c: DocChange, look: Look): Decoration[] => [
  ...(c.a.size ? mark(doc, c.aFrom, c.aTo, "del", c.block, look) : []),
  ...(c.b.size ? [ghost(c.aTo, c.b, "ins", c.block, look, 1)] : []),
];
const drawUnder = (doc: PMNode, c: DocChange, look: Look): Decoration[] => [
  ...(c.a.size ? [ghost(c.bFrom, c.a, "del", c.block, look, -1)] : []),
  ...(c.b.size ? mark(doc, c.bFrom, c.bTo, "ins", c.block, look) : []),
];

/** The block, or list item, a place in the markdown is in, as a document position. */
export function sourceToPos(doc: PMNode, model: SourceModel, offset: number): number {
  let at = model.prefix.length;
  const blocks = contentBlocks(doc);
  const starts = new Map<PMNode, number>();
  doc.forEach((n, pos) => starts.set(n, pos));
  for (let i = 0; i < model.blocks.length; i++) {
    const b = model.blocks[i];
    if (i) at += model.gaps[i].length;
    if (offset <= at + b.src.length || i === model.blocks.length - 1) {
      const node = blocks[Math.min(i, blocks.length - 1)];
      const pos = node ? (starts.get(node) ?? 0) : 0;
      if (!b.list || !node || node.childCount !== b.list.items.length) return pos + 1;
      let inside = pos + 1;
      for (let j = 0; j < b.list.items.length; j++) {
        if (j) at += b.list.itemGaps[j].length;
        at += b.list.items[j].src.length;
        if (offset <= at || j === b.list.items.length - 1) return inside + 1;
        inside += node.child(j).nodeSize;
      }
      return pos + 1;
    }
    at += b.src.length;
  }
  return 0;
}

const parsed = new Map<string, PMNode>();
function docOf(text: string, doc: PMNode): PMNode {
  const key = text;
  const had = parsed.get(key);
  if (had && had.type.schema === doc.type.schema) return had;
  const made = parseDocument(text, doc.type.schema).doc;
  if (parsed.size > 40) parsed.clear();
  parsed.set(key, made);
  return made;
}

/** Claude's proposals, over the document, whose markdown is now `text`. */
export function drawClaudes(
  doc: PMNode,
  model: SourceModel,
  text: string,
  proposals: ProposalView[],
  active: string | null,
): Drawn {
  const decos: Decoration[] = [];
  const positions = new Map<string, number>();
  for (const p of proposals) {
    // Not found where the user has a change of their own waiting on the
    // passage: the card then shows the proposal instead.
    const at = p.now === undefined ? locate(text, p) : null;
    const look = { cls: `by-claude${p.id === active ? " active" : ""}`, id: p.id };
    let first: number | null = null;
    if (at) {
      const next = docOf(text.slice(0, at.from) + p.after + text.slice(at.to), doc);
      for (const c of docChanges(doc, next)) {
        first ??= c.block ? Math.min(c.aFrom + 1, doc.content.size) : c.aFrom;
        decos.push(...drawOver(doc, c, look));
      }
    }
    positions.set(p.id, first ?? sourceToPos(doc, model, at?.from ?? p.at));
  }
  return { decos, positions };
}

/** What the user changed from `file` that's still waiting. */
export function drawMine(doc: PMNode, file: string): Decoration[] {
  return docChanges(docOf(file, doc), doc).flatMap((c) => drawUnder(doc, c, { cls: "by-you" }));
}

/** Whether a proposal shows in the page as it is, so its card needn't repeat it. */
export const showsInPage = (text: string, p: ProposalView) => p.now === undefined && locate(text, p) !== null;
