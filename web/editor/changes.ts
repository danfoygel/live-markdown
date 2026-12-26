// What differs between two versions of a document, in the positions of both, so
// proposed changes can be drawn over the live editor: text one version lacks is
// drawn beside it, text it has is marked in place. Unchanged blocks are
// matched whole, a changed paragraph word by word, and lists and other
// containers by what's in them.

import DiffMatchPatch from "diff-match-patch";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { lcsOps, runsOf } from "../lib/lcs";
import { nodeKey } from "../markdown/model";

export type DocChange = {
  /** The changed content in the old document; empty when text was only added */
  aFrom: number;
  aTo: number;
  a: Fragment;
  /** And in the new one; empty when text was only removed */
  bFrom: number;
  bTo: number;
  b: Fragment;
  /** Whole blocks rather than text in one */
  block: boolean;
};

type At = { node: PMNode; pos: number };

const isEmpty = (n: PMNode) => n.type.name === "paragraph" && n.childCount === 0;

/** A node's children with their positions, less the empty paragraphs markdown can't hold. */
function kids(parent: PMNode, start: number): At[] {
  const out: At[] = [];
  parent.forEach((node, offset) => {
    if (!isEmpty(node)) out.push({ node, pos: start + offset });
  });
  return out;
}

// List spacing and numbering aren't anything the user sees as a change.
const HIDDEN = new Set(["spread", "start"]);
const look = (n: PMNode) =>
  JSON.stringify([n.type.name, Object.entries(n.attrs).filter(([k]) => !HIDDEN.has(k))]);
const words = (n: PMNode) => new Set(n.textContent.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

function alike(a: PMNode, b: PMNode): boolean {
  if (look(a) !== look(b) || a.isAtom || a.type.name === "table") return false;
  if (/List$/.test(a.type.name) || a.type.name === "detailsContent") return true;
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return true;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  // A word being typed or corrected shares nothing yet.
  return shared / Math.min(wa.size, wb.size) > 0.3 || (wa.size <= 2 && wb.size <= 2);
}

const fragment = (list: At[]) => Fragment.from(list.map((x) => x.node));

function walk(a: At[], b: At[], aEnd: number, bEnd: number, out: DocChange[]): void {
  const runs = runsOf(lcsOps(a.map((x) => nodeKey(x.node)), b.map((x) => nodeKey(x.node))));
  // Where content missing from one side would go: before its next node.
  let ai = 0;
  let bi = 0;
  const posA = () => a[ai]?.pos ?? aEnd;
  const posB = () => b[bi]?.pos ?? bEnd;
  const blocks = (as: At[], bs: At[]) => {
    if (!as.length && !bs.length) return;
    const end = (l: At[]) => l[l.length - 1].pos + l[l.length - 1].node.nodeSize;
    const [aFrom, bFrom] = [posA(), posB()];
    out.push({
      aFrom,
      aTo: as.length ? end(as) : aFrom,
      a: fragment(as),
      bFrom,
      bTo: bs.length ? end(bs) : bFrom,
      b: fragment(bs),
      block: true,
    });
    ai += as.length;
    bi += bs.length;
  };
  for (const run of runs) {
    if (run.eq) {
      ai += run.pairs.length;
      bi += run.pairs.length;
      continue;
    }
    let next = 0;
    let loose: At[] = [];
    for (const i of run.dels) {
      const k = run.inss.findIndex((j, at) => at >= next && alike(a[i].node, b[j].node));
      if (k < 0) {
        loose.push(a[i]);
        continue;
      }
      blocks(loose, run.inss.slice(next, k).map((j) => b[j]));
      loose = [];
      const [x, y] = [a[i], b[run.inss[k]]];
      if (x.node.isTextblock) inline(x, y, out);
      else
        walk(
          kids(x.node, x.pos + 1),
          kids(y.node, y.pos + 1),
          x.pos + x.node.nodeSize - 1,
          y.pos + y.node.nodeSize - 1,
          out,
        );
      ai++;
      bi++;
      next = k + 1;
    }
    blocks(loose, run.inss.slice(next).map((j) => b[j]));
  }
}

const WORD = /\s+|[\p{L}\p{N}_'’]+|[^\s\p{L}\p{N}_'’]/gu;
const dmp = new DiffMatchPatch();

function inline(x: At, y: At, out: DocChange[]): void {
  const codes = new Map<string, string>();
  // One character per distinct word or inline node, formatting included.
  const read = (n: PMNode) => {
    const sizes: number[] = [];
    let text = "";
    const add = (key: string, size: number) => {
      if (!codes.has(key)) codes.set(key, String.fromCharCode(0xe000 + codes.size));
      text += codes.get(key);
      sizes.push(size);
    };
    n.forEach((c) => {
      const marks = JSON.stringify(c.marks.map((m) => m.toJSON()));
      if (c.isText) for (const w of c.text!.match(WORD) ?? []) add(`${w}\0${marks}`, w.length);
      else add(`\0${nodeKey(c)}`, c.nodeSize);
    });
    return { text, sizes };
  };
  const [ta, tb] = [read(x.node), read(y.node)];
  const diffs = dmp.diff_main(ta.text, tb.text, false);
  dmp.diff_cleanupSemantic(diffs);
  const total = (sizes: number[], from: number, n: number) =>
    sizes.slice(from, from + n).reduce((s, k) => s + k, 0);
  let [ia, ib, a, b] = [0, 0, 0, 0];
  let open: DocChange | null = null;
  for (const [op, s] of diffs) {
    const da = op <= 0 ? total(ta.sizes, ia, s.length) : 0;
    const db = op >= 0 ? total(tb.sizes, ib, s.length) : 0;
    if (op === 0) open = null;
    else {
      if (!open) {
        const [aFrom, bFrom] = [x.pos + 1 + a, y.pos + 1 + b];
        open = { aFrom, aTo: aFrom, a: Fragment.empty, bFrom, bTo: bFrom, b: Fragment.empty, block: false };
        out.push(open);
      }
      open.aTo += da;
      open.bTo += db;
      open.a = x.node.content.cut(open.aFrom - x.pos - 1, open.aTo - x.pos - 1);
      open.b = y.node.content.cut(open.bFrom - y.pos - 1, open.bTo - y.pos - 1);
    }
    if (op <= 0) ia += s.length;
    if (op >= 0) ib += s.length;
    a += da;
    b += db;
  }
}

export function docChanges(a: PMNode, b: PMNode): DocChange[] {
  const out: DocChange[] = [];
  walk(kids(a, 0), kids(b, 0), a.content.size, b.content.size, out);
  return out;
}
