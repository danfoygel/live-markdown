// Rendered-markdown diff. Both versions are parsed to mdast and flattened to
// "units" (paragraphs, headings, list items, code blocks, tables...) that
// keep their formatting. Units are aligned with LCS, changed units are paired
// by similarity, and paired units get a word-level diff over formatted tokens
// (so bold, links and code survive into the diff), cleaned up semantically so
// it reads as phrases rather than scattered single words.
//
// Hunks are computed separately on the source text, at top-level-block
// granularity (list items within a changed list), and power per-change undo.

import DiffMatchPatch from "diff-match-patch";
import type * as M from "mdast";
import { lcsOps, runsOf } from "../lib/lcs";
import { groupToggles, parseMarkdown } from "../markdown/convert";

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export type Token = { text: string; marks: string; href?: string; img?: string; br?: boolean };

const WORD = /\s+|[\p{L}\p{N}_'’]+|[^\s\p{L}\p{N}_'’]/gu;

function tokenizeInline(nodes: M.PhrasingContent[], marks: string[] = [], href?: string): Token[] {
  const out: Token[] = [];
  const m = () => marks.slice().sort().join(",");
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        for (const w of n.value.replace(/\n/g, " ").match(WORD) ?? [])
          out.push({ text: w, marks: m(), href });
        break;
      case "inlineCode":
        for (const w of n.value.replace(/\n/g, " ").match(WORD) ?? [])
          out.push({ text: w, marks: [...marks, "code"].sort().join(","), href });
        break;
      case "strong":
        out.push(...tokenizeInline(n.children, [...marks, "bold"], href));
        break;
      case "emphasis":
        out.push(...tokenizeInline(n.children, [...marks, "italic"], href));
        break;
      case "delete":
        out.push(...tokenizeInline(n.children, [...marks, "strike"], href));
        break;
      case "link":
        out.push(...tokenizeInline(n.children, [...marks, `link`], n.url));
        break;
      case "linkReference":
        out.push(...tokenizeInline(n.children, [...marks, "link"], href));
        break;
      case "break":
        out.push({ text: "\n", marks: m(), br: true });
        break;
      case "image":
        out.push({ text: `[${n.alt || "image"}]`, marks: m(), img: n.url });
        break;
      default:
        if ("value" in n)
          out.push({ text: String(n.value), marks: [...marks, "raw"].sort().join(",") });
    }
  }
  return out;
}

const tokenKey = (t: Token) => `${t.text}\u0001${t.marks}\u0001${t.href ?? ""}`;

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

export type Unit = {
  kind: "heading" | "para" | "item" | "toggle" | "code" | "hr" | "raw" | "table" | "front";
  level?: number;
  depth: number;
  quote: number;
  marker?: string;
  listKind?: "ul" | "ol" | "task";
  tokens?: Token[];
  value?: string;
  lang?: string | null;
  rows?: Token[][][];
  align?: (string | null)[];
  key: string;
  start: number;
  end: number;
};

type Ctx = { depth: number; quote: number; src: string };

function span(n: M.Nodes): [number, number] {
  return [n.position?.start.offset ?? 0, n.position?.end.offset ?? 0];
}

function unitKey(u: Omit<Unit, "key">): string {
  const body = u.tokens
    ? u.tokens.map(tokenKey).join("\u0002")
    : u.rows
      ? u.rows
          .map((r) => r.map((c) => c.map(tokenKey).join("\u0002")).join("\u0003"))
          .join("\u0004")
      : (u.value ?? "");
  return [
    u.kind,
    u.level ?? "",
    u.depth,
    u.quote,
    u.listKind ?? "",
    u.marker === "☑" ? "x" : "",
    u.lang ?? "",
    body,
  ].join("|");
}

function push(out: Unit[], u: Omit<Unit, "key">): void {
  out.push({ ...u, key: unitKey(u) });
}

function flattenBlock(node: M.RootContent, ctx: Ctx, out: Unit[]): void {
  const [start, end] = span(node);
  const base = { depth: ctx.depth, quote: ctx.quote, start, end };
  switch (node.type) {
    case "yaml":
      push(out, { ...base, kind: "front", value: node.value });
      return;
    case "paragraph":
      push(out, { ...base, kind: "para", tokens: tokenizeInline(node.children) });
      return;
    case "heading":
      push(out, {
        ...base,
        kind: "heading",
        level: node.depth,
        tokens: tokenizeInline(node.children),
      });
      return;
    case "thematicBreak":
      push(out, { ...base, kind: "hr" });
      return;
    case "code":
      push(out, { ...base, kind: "code", value: node.value, lang: node.lang ?? null });
      return;
    case "blockquote":
      for (const c of groupToggles(node.children))
        flattenBlock(c, { ...ctx, quote: ctx.quote + 1 }, out);
      return;
    case "toggle": {
      // The summary is the unit (spanning the opening tags, which is what a
      // hunk replaces), and the body is shown open, one level in.
      const [hs, he] = node.head ?? [start, end];
      push(out, {
        ...base,
        start: hs,
        end: he,
        kind: "toggle",
        tokens: tokenizeInline(node.summary),
      });
      for (const c of node.children) flattenBlock(c, { ...ctx, depth: ctx.depth + 1 }, out);
      return;
    }
    case "table":
      push(out, {
        ...base,
        kind: "table",
        align: node.align ?? [],
        rows: node.children.map((row) => row.children.map((cell) => tokenizeInline(cell.children))),
      });
      return;
    case "list":
      node.children.forEach((item, i) => {
        const task = typeof item.checked === "boolean";
        const marker = task
          ? item.checked
            ? "☑"
            : "☐"
          : node.ordered
            ? `${(node.start ?? 1) + i}.`
            : "•";
        const listKind = task ? "task" : node.ordered ? "ol" : "ul";
        const [first, ...rest] = item.children;
        const [is, ie] = span(item);
        if (first?.type === "paragraph") {
          push(out, {
            kind: "item",
            depth: ctx.depth,
            quote: ctx.quote,
            start: is,
            end: ie,
            marker,
            listKind,
            tokens: tokenizeInline(first.children),
          });
        } else {
          push(out, {
            kind: "item",
            depth: ctx.depth,
            quote: ctx.quote,
            start: is,
            end: ie,
            marker,
            listKind,
            tokens: [],
          });
        }
        const children = first?.type === "paragraph" ? rest : item.children;
        for (const c of groupToggles(children as M.RootContent[]))
          flattenBlock(c, { ...ctx, depth: ctx.depth + 1 }, out);
      });
      return;
    default:
      push(out, { ...base, kind: "raw", value: ctx.src.slice(start, end) });
  }
}

export function flatten(src: string): Unit[] {
  const out: Unit[] = [];
  const root = parseMarkdown(src);
  for (const c of groupToggles(root.children)) flattenBlock(c, { depth: 0, quote: 0, src }, out);
  return out;
}

// ---------------------------------------------------------------------------
// Alignment
// ---------------------------------------------------------------------------

export type TokenOp = { op: "eq" | "del" | "ins"; tokens: Token[] };

export type Row =
  | { type: "eq"; a: Unit; b: Unit }
  | { type: "mod"; a: Unit; b: Unit; ops?: TokenOp[]; lineOps?: TokenOp[] }
  | { type: "del"; a: Unit }
  | { type: "ins"; b: Unit };

const dmp = new DiffMatchPatch();

// Diffs two token lists with diff-match-patch by mapping each distinct token
// to one character, then applying semantic cleanup so the result groups into
// readable phrases.
export function diffTokens(a: Token[], b: Token[]): TokenOp[] {
  const codes = new Map<string, string>();
  const byCode: Token[] = [];
  const enc = (list: Token[]) =>
    list
      .map((t) => {
        const k = tokenKey(t);
        let c = codes.get(k);
        if (!c) {
          c = String.fromCharCode(0xe000 + byCode.length);
          codes.set(k, c);
          byCode.push(t);
        }
        return c;
      })
      .join("");
  const diffs = dmp.diff_main(enc(a), enc(b), false);
  dmp.diff_cleanupSemantic(diffs);
  return diffs.map(([op, s]) => ({
    op: op === 0 ? "eq" : op === -1 ? "del" : "ins",
    tokens: [...s].map((ch) => byCode[ch.charCodeAt(0) - 0xe000]),
  }));
}

function words(u: Unit): Set<string> {
  const text = u.tokens
    ? u.tokens.map((t) => t.text).join("")
    : u.rows
      ? u.rows
          .flat(2)
          .map((t) => t.text)
          .join(" ")
      : (u.value ?? "");
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function similarity(a: Unit, b: Unit): number {
  const textual = (u: Unit) =>
    u.kind === "heading" || u.kind === "para" || u.kind === "item" || u.kind === "toggle"
      ? "text"
      : u.kind;
  if (textual(a) !== textual(b)) return 0;
  if (a.kind === "hr") return 1;
  const wa = words(a);
  const wb = words(b);
  if (!wa.size && !wb.size) return a.kind === b.kind ? 1 : 0.5;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / Math.max(1, Math.min(wa.size, wb.size) + 0.5 * Math.abs(wa.size - wb.size));
}

function lineTokens(value: string): Token[] {
  return value.split("\n").map((l) => ({ text: l, marks: "line" }));
}

export function alignUnits(a: Unit[], b: Unit[]): Row[] {
  const rows: Row[] = [];
  for (const run of runsOf(
    lcsOps(
      a.map((u) => u.key),
      b.map((u) => u.key),
    ),
  )) {
    if (run.eq) {
      for (const [i, j] of run.pairs) rows.push({ type: "eq", a: a[i], b: b[j] });
      continue;
    }
    // Pair deletions with insertions in order, by similarity.
    let next = 0;
    for (const i of run.dels) {
      let best = -1;
      let bestScore = 0.34;
      for (let k = next; k < run.inss.length; k++) {
        const s = similarity(a[i], b[run.inss[k]]);
        if (s > bestScore) {
          best = k;
          bestScore = s;
        }
      }
      if (best < 0) {
        rows.push({ type: "del", a: a[i] });
        continue;
      }
      for (let k = next; k < best; k++) rows.push({ type: "ins", b: b[run.inss[k]] });
      const ua = a[i];
      const ub = b[run.inss[best]];
      const row: Row = { type: "mod", a: ua, b: ub };
      if (ua.tokens && ub.tokens) row.ops = diffTokens(ua.tokens, ub.tokens);
      else if (ua.value !== undefined && ub.value !== undefined)
        row.lineOps = diffTokens(lineTokens(ua.value), lineTokens(ub.value));
      rows.push(row);
      next = best + 1;
    }
    for (let k = next; k < run.inss.length; k++) rows.push({ type: "ins", b: b[run.inss[k]] });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Hunks (for undo)
// ---------------------------------------------------------------------------

export type Hunk = {
  id: number;
  /** Range of the new text to replace */
  from: number;
  to: number;
  /** Text to put there to restore the old version */
  replacement: string;
  /** Source ranges covered, used to attach rows to hunks */
  newSpan: [number, number];
  oldSpan: [number, number];
};

type Block = { start: number; end: number; src: string; node: M.RootContent | M.ListItem };

function topBlocks(src: string): Block[] {
  return parseMarkdown(src).children.map((n) => {
    const [start, end] = span(n);
    return { start, end, src: src.slice(start, end), node: n };
  });
}

function blockWords(b: Block): Set<string> {
  return new Set(b.src.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function blockSimilarity(a: Block, b: Block): number {
  if (a.node.type !== b.node.type) return 0;
  if (a.node.type === "list") return 1;
  const wa = blockWords(a);
  const wb = blockWords(b);
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / Math.max(1, Math.min(wa.size, wb.size) + 0.5 * Math.abs(wa.size - wb.size));
}

type BlockRow =
  | { type: "eq" | "mod"; o: number; n: number }
  | { type: "del"; o: number }
  | { type: "ins"; n: number };

function alignBlocks(oldBlocks: Block[], newBlocks: Block[]): BlockRow[] {
  const rows: BlockRow[] = [];
  for (const run of runsOf(
    lcsOps(
      oldBlocks.map((b) => b.src),
      newBlocks.map((b) => b.src),
    ),
  )) {
    if (run.eq) {
      for (const [o, n] of run.pairs) rows.push({ type: "eq", o, n });
      continue;
    }
    let next = 0;
    for (const o of run.dels) {
      let best = -1;
      let bestScore = 0.3;
      for (let k = next; k < run.inss.length; k++) {
        const sc = blockSimilarity(oldBlocks[o], newBlocks[run.inss[k]]);
        if (sc > bestScore) {
          best = k;
          bestScore = sc;
        }
      }
      if (best < 0) {
        rows.push({ type: "del", o });
        continue;
      }
      for (let k = next; k < best; k++) rows.push({ type: "ins", n: run.inss[k] });
      rows.push({ type: "mod", o, n: run.inss[best] });
      next = best + 1;
    }
    for (let k = next; k < run.inss.length; k++) rows.push({ type: "ins", n: run.inss[k] });
  }
  return rows;
}

function hunksOver(
  oldSrc: string,
  newSrc: string,
  oldBlocks: Block[],
  newBlocks: Block[],
  out: Hunk[],
  docStartNew: number,
): void {
  const rows = alignBlocks(oldBlocks, newBlocks);
  const oldToNew = new Map<number, number>();
  for (const r of rows) if (r.type === "eq" || r.type === "mod") oldToNew.set(r.o, r.n);
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.type === "eq") {
      i++;
      continue;
    }
    if (r.type === "mod") {
      const ob = oldBlocks[r.o];
      const nb = newBlocks[r.n];
      const ol = ob.node.type === "list" ? (ob.node as M.List) : null;
      const nl = nb.node.type === "list" ? (nb.node as M.List) : null;
      if (ol && nl && Boolean(ol.ordered) === Boolean(nl.ordered)) {
        const items = (l: M.List, src: string): Block[] =>
          l.children.map((it) => {
            const [a, b] = span(it);
            return { start: a, end: b, src: src.slice(a, b), node: it };
          });
        hunksOver(oldSrc, newSrc, items(ol, oldSrc), items(nl, newSrc), out, nb.start);
      } else {
        out.push({
          id: out.length,
          from: nb.start,
          to: nb.end,
          replacement: oldSrc.slice(ob.start, ob.end),
          newSpan: [nb.start, nb.end],
          oldSpan: [ob.start, ob.end],
        });
      }
      i++;
      continue;
    }
    // Group consecutive unpaired insertions and deletions into one hunk.
    let j = i;
    while (j < rows.length && (rows[j].type === "ins" || rows[j].type === "del")) j++;
    const group = rows.slice(i, j);
    const dels = group
      .filter((g): g is { type: "del"; o: number } => g.type === "del")
      .map((g) => g.o);
    const inss = group
      .filter((g): g is { type: "ins"; n: number } => g.type === "ins")
      .map((g) => g.n);
    if (dels.length && inss.length) {
      const nb0 = newBlocks[inss[0]];
      const nb1 = newBlocks[inss[inss.length - 1]];
      const ob0 = oldBlocks[dels[0]];
      const ob1 = oldBlocks[dels[dels.length - 1]];
      out.push({
        id: out.length,
        from: nb0.start,
        to: nb1.end,
        replacement: oldSrc.slice(ob0.start, ob1.end),
        newSpan: [nb0.start, nb1.end],
        oldSpan: [ob0.start, ob1.end],
      });
    } else if (inss.length) {
      const first = inss[0];
      const last = inss[inss.length - 1];
      const prev = newBlocks[first - 1];
      const after = newBlocks[last + 1];
      const from = prev ? prev.end : newBlocks[first].start;
      const to = prev ? newBlocks[last].end : after ? after.start : newBlocks[last].end;
      out.push({
        id: out.length,
        from,
        to,
        replacement: "",
        newSpan: [newBlocks[first].start, newBlocks[last].end],
        oldSpan: [-1, -1],
      });
    } else {
      const first = dels[0];
      const last = dels[dels.length - 1];
      const prevNew = oldToNew.get(first - 1);
      const nextNew = oldToNew.get(last + 1);
      const oldSpan: [number, number] = [oldBlocks[first].start, oldBlocks[last].end];
      if (first > 0 && prevNew !== undefined) {
        const at = newBlocks[prevNew].end;
        out.push({
          id: out.length,
          from: at,
          to: at,
          replacement: oldSrc.slice(oldBlocks[first - 1].end, oldBlocks[last].end),
          newSpan: [at, at],
          oldSpan,
        });
      } else if (nextNew !== undefined) {
        const at = newBlocks[nextNew].start;
        out.push({
          id: out.length,
          from: at,
          to: at,
          replacement: oldSrc.slice(oldBlocks[first].start, oldBlocks[last + 1].start),
          newSpan: [at, at],
          oldSpan,
        });
      } else {
        const at = newBlocks.length ? newBlocks[newBlocks.length - 1].end : docStartNew;
        const lead = newBlocks.length ? "\n\n" : "";
        out.push({
          id: out.length,
          from: at,
          to: at,
          replacement: lead + oldSrc.slice(oldBlocks[first].start, oldBlocks[last].end),
          newSpan: [at, at],
          oldSpan,
        });
      }
    }
    i = j;
  }
}

export function computeHunks(oldSrc: string, newSrc: string): Hunk[] {
  const out: Hunk[] = [];
  hunksOver(oldSrc, newSrc, topBlocks(oldSrc), topBlocks(newSrc), out, 0);
  return out;
}

export function applyUndo(newSrc: string, h: Hunk): string {
  return newSrc.slice(0, h.from) + h.replacement + newSrc.slice(h.to);
}

/** Which hunk a row belongs to (by source position), if any. */
export function hunkForRow(row: Row, hunks: Hunk[]): Hunk | undefined {
  if (row.type === "eq") return undefined;
  if (row.type === "del") {
    return hunks.find(
      (h) => row.a.start >= h.oldSpan[0] && row.a.start < Math.max(h.oldSpan[1], h.oldSpan[0] + 1),
    );
  }
  const u = row.b;
  return hunks.find(
    (h) => u.start >= h.newSpan[0] && u.start < Math.max(h.newSpan[1], h.newSpan[0] + 1),
  );
}

export function diffDocs(oldSrc: string, newSrc: string): { rows: Row[]; hunks: Hunk[] } {
  return {
    rows: alignUnits(flatten(oldSrc), flatten(newSrc)),
    hunks: computeHunks(oldSrc, newSrc),
  };
}
