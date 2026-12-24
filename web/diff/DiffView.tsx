// Rendered diff, inline or side by side. Unchanged stretches fold away; each
// change has an undo button that restores the baseline's version of that
// block (or list item).
//
// Comments work here as in the editor (Jesse, 2026-10-12): select text and
// comment (⌘⇧M, or the button over the selection), and threads show as
// highlights with their cards in the margin. They anchor to the file's
// rendered text (textmap.ts), so a thread started here shows in the editor
// too. Selected removed text gets a comment on the spot it was removed from,
// carrying the removed text for Claude.
//
// Clicking a block edits it in place (BlockEditor, editor/blockEdit.ts). The
// diff holds still while you type and catches up when you finish.
//
// The old side can also be another document (another file, or another
// section of this one). Then it's read-only: comments and edits only go on
// the new side, the open file's text.

import type { Node as PMNode } from "@tiptap/pm/model";
import {
  Fragment as F,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { THUMBS_UP, type Anchor, type Thread } from "../../shared/types";
import type { FindRequest, FindStatus } from "../components/FindBar";
import { domMatches, paintMatches } from "../lib/domFind";
import { firstFrom, scrollRectIntoView } from "../lib/findText";
import { MarginCards, NEEDS_REPO, ThumbsUpButton, useCommentMargin } from "../components/Margin";
import { locate, makeAnchor, makePointAnchor } from "../editor/anchor";
import type { BlockEdit } from "../editor/blockEdit";
import type { PlainText } from "../editor/plaintext";
import { api } from "../lib/api";
import { useHeldThreads } from "../lib/drafts";
import { BlockEditor, type BlockEditorHandle } from "./BlockEditor";
import {
  applyUndo,
  diffDocs,
  hunkForRow,
  type Hunk,
  type Row,
  type Token,
  type TokenOp,
  type Unit,
} from "./engine";
import {
  caretAt,
  domRanges,
  elementRange,
  findNear,
  offsetMap,
  offsetMapInto,
  pointOffset,
  readDiffText,
  rectAt,
  type DiffText,
  type OffsetMap,
} from "./textmap";

type Side = "old" | "new";

// Attributes that tell textmap.ts which side a piece of text belongs to.
const NEW = { "data-side": "new" } as const;
const REMOVED = { "data-side": "old", "data-del": "" } as const;
const SKIP = { "data-skip": "" } as const;

function renderTokens(tokens: Token[], wrap?: "ins" | "del"): ReactNode[] {
  // Group consecutive tokens with the same formatting so links and bold
  // render as one element.
  const out: ReactNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    let j = i + 1;
    while (
      j < tokens.length &&
      tokens[j].marks === t.marks &&
      tokens[j].href === t.href &&
      !tokens[j].br &&
      !t.br
    )
      j++;
    const text = tokens
      .slice(i, j)
      .map((x) => x.text)
      .join("");
    let node: ReactNode = t.br ? <br /> : text;
    const marks = t.marks ? t.marks.split(",") : [];
    if (marks.includes("code")) node = <code>{node}</code>;
    if (marks.includes("strike")) node = <s>{node}</s>;
    if (marks.includes("italic")) node = <em>{node}</em>;
    if (marks.includes("bold")) node = <strong>{node}</strong>;
    if (marks.includes("raw")) node = <span className="raw-inline">{node}</span>;
    if (marks.includes("link"))
      node = (
        <a href={t.href} target="_blank" rel="noreferrer">
          {node}
        </a>
      );
    if (wrap === "ins") node = <ins {...NEW}>{node}</ins>;
    if (wrap === "del") node = <del {...REMOVED}>{node}</del>;
    out.push(<F key={i}>{node}</F>);
    i = j;
  }
  return out;
}

function renderOps(ops: TokenOp[], side: Side | "both"): ReactNode[] {
  const out: ReactNode[] = [];
  ops.forEach((o, k) => {
    if (o.op === "eq") out.push(<F key={k}>{renderTokens(o.tokens)}</F>);
    else if (o.op === "del" && side !== "new")
      out.push(<F key={k}>{renderTokens(o.tokens, "del")}</F>);
    else if (o.op === "ins" && side !== "old")
      out.push(<F key={k}>{renderTokens(o.tokens, "ins")}</F>);
  });
  return out;
}

function Table({ u, cls }: { u: Unit; cls: string }) {
  const [head, ...body] = u.rows ?? [];
  return (
    <table className={cls} {...(cls === "d-del" ? REMOVED : cls === "d-ins" ? NEW : {})}>
      {head && (
        <thead>
          <tr>
            {head.map((c, i) => (
              <th
                key={i}
                data-block=""
                style={{ textAlign: (u.align?.[i] as "left") ?? undefined }}
              >
                {renderTokens(c)}
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {body.map((r, ri) => (
          <tr key={ri}>
            {r.map((c, i) => (
              <td
                key={i}
                data-block=""
                style={{ textAlign: (u.align?.[i] as "left") ?? undefined }}
              >
                {renderTokens(c)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Blocks that can be edited in place: one textblock each in the editor.
const EDITABLE = new Set<Unit["kind"]>(["para", "heading", "item", "code"]);
const hasText = (u: Unit) =>
  u.tokens ? u.tokens.some((t) => t.text.trim()) : Boolean(u.value?.trim());

const indent = (u: Unit) => ({ marginLeft: `${u.depth * 1.6 + (u.quote ? 0.9 : 0)}em` });

// One unit rendered as document content. `content` overrides the unit's own
// tokens (used for word-level diffs).
function UnitView({
  u,
  cls,
  side,
  content,
}: {
  u: Unit;
  cls: string;
  side: Side | "both";
  content?: ReactNode;
}) {
  const style = indent(u);
  const quoteCls = u.quote ? " in-quote" : "";
  const body = content ?? (u.tokens ? renderTokens(u.tokens) : null);
  const attrs = {
    "data-block": "",
    ...(cls === "d-del" ? REMOVED : cls === "d-ins" ? NEW : {}),
    ...(side !== "old" && cls !== "d-del" && EDITABLE.has(u.kind) && hasText(u)
      ? { "data-edit": "" }
      : {}),
  };
  switch (u.kind) {
    case "heading": {
      const H = `h${Math.min(u.level ?? 1, 4)}` as "h1";
      return (
        <H className={`${cls}${quoteCls}`} style={style} {...attrs}>
          {body}
        </H>
      );
    }
    case "item":
      return (
        <div className={`d-item ${cls}${quoteCls}`} style={style} {...attrs}>
          <span className="d-marker" {...SKIP}>
            {u.marker}
          </span>
          <div>{body}</div>
        </div>
      );
    case "toggle":
      // Shown open, with its body indented below. Not editable in place: the
      // summary isn't a block the block editor can hold.
      return (
        <div className={`d-item d-toggle ${cls}${quoteCls}`} style={style} {...attrs}>
          <span className="d-marker" {...SKIP}>
            ▾
          </span>
          <div>{body}</div>
        </div>
      );
    case "code":
      return (
        <pre className={`code-block ${cls}`} style={style} {...attrs}>
          {content ?? u.value}
        </pre>
      );
    case "hr":
      return <hr className={cls} />;
    case "table":
      return <Table u={u} cls={cls} />;
    case "front":
    case "raw":
      // Not part of the editor's text (frontmatter isn't shown, raw blocks
      // are atoms), so comments can't anchor here.
      return (
        <pre className={`raw-block ${cls}`} style={style} {...SKIP}>
          {u.value}
        </pre>
      );
    default:
      return (
        <p
          className={`${cls}${quoteCls}`}
          style={u.depth || u.quote ? style : undefined}
          {...attrs}
        >
          {body}
        </p>
      );
  }
}

// The block being edited, in the unit's place and indentation.
function EditingUnit({ u, children }: { u: Unit; children: ReactNode }) {
  const quoteCls = u.quote ? " in-quote" : "";
  if (u.kind === "item") {
    return (
      <div className={`d-item${quoteCls}`} style={indent(u)} {...SKIP}>
        <span className="d-marker">{u.marker}</span>
        <div className="block-edit-host">{children}</div>
      </div>
    );
  }
  return (
    <div
      className={`block-edit-host${quoteCls}`}
      style={u.depth || u.quote ? indent(u) : undefined}
      {...SKIP}
    >
      {children}
    </div>
  );
}

function lineOpsNode(ops: TokenOp[], side: Side | "both"): ReactNode {
  return ops.flatMap((o, k) => {
    if (o.op === "del" && side === "new") return [];
    if (o.op === "ins" && side === "old") return [];
    const cls = o.op === "eq" ? "" : o.op === "ins" ? "line-ins" : "line-del";
    const attrs = o.op === "ins" ? NEW : o.op === "del" ? REMOVED : {};
    return o.tokens.map((t, i) => (
      <span key={`${k}-${i}`} className={`code-line ${cls}`} {...attrs}>
        {t.text || " "}
        {"\n"}
      </span>
    ));
  });
}

function RowView({ row, side }: { row: Row; side: Side | "both" }) {
  if (row.type === "eq") return <UnitView u={side === "old" ? row.a : row.b} cls="" side={side} />;
  if (row.type === "del")
    return side === "new" ? (
      <div className="gap" />
    ) : (
      <UnitView u={row.a} cls="d-del" side={side} />
    );
  if (row.type === "ins")
    return side === "old" ? (
      <div className="gap" />
    ) : (
      <UnitView u={row.b} cls="d-ins" side={side} />
    );
  const u = side === "old" ? row.a : row.b;
  if (row.ops) return <UnitView u={u} cls="d-mod" side={side} content={renderOps(row.ops, side)} />;
  if (row.lineOps)
    return <UnitView u={u} cls="d-mod" side={side} content={lineOpsNode(row.lineOps, side)} />;
  if (side === "both") {
    return (
      <>
        <UnitView u={row.a} cls="d-del" side={side} />
        <UnitView u={row.b} cls="d-ins" side={side} />
      </>
    );
  }
  return <UnitView u={u} cls={side === "old" ? "d-del" : "d-ins"} side={side} />;
}

type Item =
  | { kind: "row"; row: Row; index: number; hunk?: Hunk; first: boolean }
  | { kind: "fold"; from: number; to: number };

export function changeCount(rows: Row[]): { ins: number; del: number; mod: number } {
  const c = { ins: 0, del: 0, mod: 0 };
  for (const r of rows) if (r.type !== "eq") c[r.type]++;
  return c;
}

export type DiffHandle = {
  commentOnSelection(): void;
  /** Commits a block being edited in place, so a save that follows includes it. */
  finishEdit(): void;
};

type Props = {
  oldText: string;
  newText: string;
  mode: "inline" | "split";
  oldLabel: string;
  onUndo?: (newText: string) => void;
  /** Comments and editing; without them the diff is read-only */
  review?: Review;
  /** ⌘F, while the bar is open and this view is showing */
  find?: FindRequest | null;
  onFindStatus?: (s: FindStatus) => void;
};

type Review = {
  path: string;
  /** False for a file outside a git repo, which can't be commented on */
  canComment: boolean;
  threads: Thread[];
  showResolved: boolean;
  listening: boolean;
  /** The file's rendered text, which comments anchor to */
  plain: () => PlainText | null;
  beginBlockEdit: (plain: number) => BlockEdit | null;
  /** A block edit went into the document */
  onEdited: () => void;
  onThreadsChanged: () => void;
  onError: (message: string) => void;
  /**
   * When the new side shows one section of the file: the span of the file's
   * rendered text it covers. Threads elsewhere in the file are left out.
   */
  plainRange?: () => [number, number] | null;
  /** The old side is another document, which takes no comments */
  otherDoc?: boolean;
  /** Changes whenever the file's text does */
  version?: string;
};

// Whether a DOM point is in old-side text (a removed span, or the left column).
const onOldSide = (n: Node) =>
  (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement)
    ?.closest("[data-side]")
    ?.getAttribute("data-side") === "old";

const NO_THREADS: Thread[] = [];

type Editing = { id: number; row: number; edit: BlockEdit; frozen: string };

// The rendered text and its maps: new side <-> the file's plain text, and
// old side <-> new side. `range` is the plain-text span of the section shown,
// when the new side is one section.
type TextModel = {
  sides: DiffText;
  pt: PlainText;
  toPlain: OffsetMap;
  oldNew: OffsetMap;
  range: [number, number] | null;
};

// Where a thread shows: a highlight on the new side, on removed text (old
// side), or neither (its text is folded away, or being edited), plus a new-side
// offset to place its card at.
type Loc = { newRange: [number, number] | null; oldRange: [number, number] | null; at: number };

// What a mousedown landed on, recorded before an open block editor's blur
// re-renders the diff, and resolved by the click that follows.
type Intent = { thread?: string; unit?: { text: string; offset: number; row: number } };

let editingId = 0;

export const DiffView = forwardRef<DiffHandle, Props>(function DiffView(props, ref) {
  const review = props.review;
  const threads = review?.threads ?? NO_THREADS;
  const [editing, setEditing] = useState<Editing | null>(null);
  const editingRef = useRef<Editing | null>(null);
  editingRef.current = editing;
  const newText = editing ? editing.frozen : props.newText;
  const { rows, hunks } = useMemo(() => diffDocs(props.oldText, newText), [props.oldText, newText]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  // While ⌘F has a query, nothing folds, so every match is on the page.
  const unfoldAll = Boolean(props.find?.query);

  const items = useMemo(() => {
    // Short documents read better whole, so only long ones fold, and only
    // long unchanged stretches, with a few blocks of context either side.
    const NO_FOLD_BELOW = 30;
    const CONTEXT = 3;
    const MIN_FOLD = 6;
    const keep = rows.map((r) => r.type !== "eq");
    const near = rows.map((_, i) => {
      if (rows.length < NO_FOLD_BELOW || unfoldAll) return true;
      for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++)
        if (keep[k]) return true;
      return false;
    });
    for (let i = 0; i < rows.length; ) {
      if (near[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < rows.length && !near[j]) j++;
      if (j - i < MIN_FOLD) for (let k = i; k < j; k++) near[k] = true;
      i = j;
    }
    const out: Item[] = [];
    const seen = new Set<number>();
    let i = 0;
    while (i < rows.length) {
      if (near[i] || expanded.has(i)) {
        const hunk = hunkForRow(rows[i], hunks);
        const first = hunk ? !seen.has(hunk.id) : false;
        if (hunk) seen.add(hunk.id);
        out.push({ kind: "row", row: rows[i], index: i, hunk, first });
        i++;
      } else {
        let j = i;
        while (j < rows.length && !near[j] && !expanded.has(j)) j++;
        out.push({ kind: "fold", from: i, to: j });
        i = j;
      }
    }
    return out;
  }, [rows, hunks, expanded, unfoldAll]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const diffRef = useRef<HTMLDivElement>(null);
  const marginRef = useRef<HTMLDivElement>(null);
  const blockRef = useRef<BlockEditorHandle>(null);
  const intentRef = useRef<Intent | null>(null);
  const [model, setModel] = useState<TextModel | null>(null);
  // The model read from the DOM as it is now. `model` lags it by one render:
  // a render that changes the diff's text commits with the model of the DOM
  // before it, and only the re-render the effect below asks for has the new
  // one. React changes a text node in place, so until then `model` can record
  // more characters than a node holds.
  const freshModel = useRef<TextModel | null>(null);
  const modelStale = () => freshModel.current !== model;
  const [active, setActive] = useState<string | null>(null);
  const held = useHeldThreads();
  const [composing, setComposing] = useState<Anchor | null>(null);
  const [bubble, setBubble] = useState<{ top: number; left: number } | null>(null);

  // Read the rendered text back whenever it changes.
  const buildModel = (): TextModel | null => {
    const root = diffRef.current;
    const pt = review?.plain() ?? null;
    if (!root || !pt) return null;
    const sides = readDiffText(root);
    const range = review?.plainRange?.() ?? null;
    return {
      sides,
      pt,
      toPlain: range
        ? offsetMapInto(sides.new.text, pt.text, range[0], range[1])
        : offsetMap(sides.new.text, pt.text),
      oldNew: offsetMap(sides.old.text, sides.new.text),
      range,
    };
  };
  // In a one-section view the rest of the file can change (Claude editing
  // another section) while this section's text, and so `items`, stays the
  // same, hence `version`.
  useLayoutEffect(
    () => {
      freshModel.current = buildModel();
      setModel(freshModel.current);
    },
    [items, props.mode, editing, review?.version], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // What clicks and comments use: in a one-section view, built afresh, so an
  // offset never comes from a file text the editor has since moved on from.
  const liveModel = () => (review?.plainRange ? (buildModel() ?? model) : model);

  const shown = threads.filter(
    (t) => t.state !== "resolved" || review?.showResolved || held.has(t.id),
  );
  const locs = useMemo(() => {
    const out = new Map<string, Loc>();
    if (!model) return out;
    const find = (a: Anchor): Loc | null => {
      const loc = locate(model.pt, a);
      if (!loc) return null;
      if (model.range && (loc.to < model.range[0] || loc.from > model.range[1])) return null;
      if (loc.from < loc.to) {
        const r = model.toPlain.backRange(loc.from, loc.to);
        return { newRange: r[1] > r[0] ? r : null, oldRange: null, at: r[0] };
      }
      const at = model.toPlain.back(loc.from);
      // Removed text is only looked for in an older version of this file.
      const old =
        a.removed && !review?.otherDoc
          ? findNear(model.sides.old.text, a.removed, model.oldNew.back(at))
          : null;
      return { newRange: null, oldRange: old, at };
    };
    for (const t of shown) {
      const l = find(t.anchor);
      if (l) out.set(t.id, l);
    }
    if (composing) {
      const l = find(composing);
      if (l) out.set("new", l);
    }
    return out;
  }, [model, threads, held, review?.showResolved, review?.otherDoc, composing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Highlights go through the CSS Custom Highlight API, which paints ranges
  // without touching the DOM React owns.
  useEffect(() => {
    if (!model || typeof CSS === "undefined" || !("highlights" in CSS)) return;
    // Painted by the re-render that has the new model.
    if (modelStale()) return;
    const groups: Record<string, Range[]> = {
      "diff-cm": [],
      "diff-cm-resolved": [],
      "diff-cm-active": [],
    };
    for (const [id, l] of locs) {
      const t = threads.find((x) => x.id === id);
      const name =
        id === "new" || id === active
          ? "diff-cm-active"
          : t?.state === "resolved"
            ? "diff-cm-resolved"
            : "diff-cm";
      if (l.newRange) groups[name].push(...domRanges(model.sides.new, ...l.newRange));
      if (l.oldRange) groups[name].push(...domRanges(model.sides.old, ...l.oldRange));
    }
    for (const [name, ranges] of Object.entries(groups)) {
      const h = new Highlight(...ranges);
      if (name === "diff-cm-active") h.priority = 1;
      CSS.highlights.set(name, h);
    }
    return () => {
      for (const name of Object.keys(groups)) CSS.highlights.delete(name);
    };
  }, [model, locs, active, threads]);

  const narrow = useCommentMargin({
    gridRef: wrapRef,
    marginRef,
    gridWidth: props.mode === "split" ? 1400 : 800,
    // This effect runs after the one that reads the model, in the same commit,
    // so on a commit that changed the text it would place cards from offsets
    // into the old text. Before 2026-11-23 it did, and when Claude shortened a
    // commented line the range ran past the end of its text node and threw,
    // which blanked the page.
    stale: modelStale,
    topOf: (key) => {
      const l = locs.get(key);
      if (!l || !model) return null;
      const range = l.oldRange
        ? domRanges(model.sides.old, ...l.oldRange)[0]
        : l.newRange
          ? domRanges(model.sides.new, ...l.newRange)[0]
          : null;
      const rect = range
        ? (range.getClientRects()[0] ?? range.getBoundingClientRect())
        : rectAt(model.sides.new, l.at);
      return rect ? rect.top : null;
    },
  });

  // The comment button over a selection in the diff.
  useEffect(() => {
    const update = () => {
      const root = diffRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || !sel.rangeCount || !review) return setBubble(null);
      const r = sel.getRangeAt(0);
      const common = r.commonAncestorContainer;
      const el = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
      if (!root.contains(common) || el?.closest("[data-skip]")) return setBubble(null);
      if (review.otherDoc && oldOnly(r, el)) return setBubble(null);
      const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
      setBubble({ top: Math.max(4, rect.top - 40), left: rect.left });
    };
    document.addEventListener("selectionchange", update);
    const scroll = wrapRef.current?.closest(".doc-scroll");
    scroll?.addEventListener("scroll", update, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", update);
      scroll?.removeEventListener("scroll", update);
    };
  }, [review !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  // An anchor for a selection: its new-side text (a selection on the old
  // side alone stands for its counterpart on the new side), carrying any
  // removed text it covers. Removed text alone gets a point anchor at the
  // spot it was removed from.
  const anchorFor = (m: TextModel, range: Range): Anchor | null => {
    const { sides, pt } = m;
    const at = (st: DiffText["new"], edge: "start" | "end") =>
      edge === "start"
        ? pointOffset(st, range.startContainer, range.startOffset, "start")
        : pointOffset(st, range.endContainer, range.endOffset, "end");
    let [nf, nt] = [at(sides.new, "start"), at(sides.new, "end")];
    if (review?.otherDoc) {
      // Only the open file's own text: a selection on the old side alone is
      // another document's text, which mustn't land on its look-alike here.
      if (oldOnly(range)) return null;
      if (nt <= nf || !sides.new.text.slice(nf, nt).trim()) return null;
      const [a, b] = m.toPlain.forwardRange(nf, nt);
      const anchor = makeAnchor(pt, a, b);
      return anchor.exact.trim() ? anchor : null;
    }
    const [of, ot] = [at(sides.old, "start"), at(sides.old, "end")];
    const parts: string[] = [];
    let lastEnd = -1;
    for (const s of sides.old.segs) {
      if (!s.del) continue;
      const a = Math.max(of, s.off);
      const b = Math.min(ot, s.off + s.len);
      if (a >= b) continue;
      const piece = sides.old.text.slice(a, b);
      if (a === lastEnd) parts[parts.length - 1] += piece;
      else parts.push(piece);
      lastEnd = b;
    }
    const removed = parts
      .map((p) => p.trim())
      .filter(Boolean)
      .join(" … ");
    if ((nt <= nf || !sides.new.text.slice(nf, nt).trim()) && ot > of)
      [nf, nt] = m.oldNew.forwardRange(of, ot);
    if (nt > nf && sides.new.text.slice(nf, nt).trim()) {
      const [a, b] = m.toPlain.forwardRange(nf, nt);
      const anchor = makeAnchor(pt, a, b);
      if (!anchor.exact.trim()) return null;
      return removed ? { ...anchor, removed, removedFrom: props.oldLabel } : anchor;
    }
    if (!removed) return null;
    const spot = m.toPlain.forward(m.oldNew.forward(of));
    return makePointAnchor(pt, spot, sides.old.text.slice(of, ot).trim(), props.oldLabel);
  };

  const finishEdit = (nodes: PMNode[]) => {
    const e = editingRef.current;
    if (!e) return;
    editingRef.current = null;
    try {
      if (e.edit.commit(nodes)) review?.onEdited();
    } catch (err) {
      const text = nodes.map((n) => n.textContent).join("\n\n");
      void navigator.clipboard?.writeText(text).catch(() => {});
      review?.onError(
        `${err instanceof Error ? err.message : String(err)} Your text is on the clipboard.`,
      );
    }
    setEditing(null);
  };

  // A selection that holds only the old side's text. Side by side, the DOM
  // runs through both columns row by row, so a selection with both ends in
  // the left column is the left column's text whatever lies between. Inline,
  // the DOM order is what you see, so only a selection inside struck-through
  // text is old text alone.
  const oldOnly = (r: Range, el?: Element | null) => {
    if (props.mode === "split") return onOldSide(r.startContainer) && onOldSide(r.endContainer);
    const c = el ?? r.commonAncestorContainer;
    return onOldSide(c);
  };

  const postComment = async (anchor: Anchor, body: string) => {
    if (!review) return null;
    const r = await api<{ thread: Thread }>("/api/threads", { path: review.path, anchor, body });
    review.onThreadsChanged();
    return r.thread;
  };

  // Opens the composer on `anchor`, or with `body`, posts that comment right
  // away and deselects, which closes the bubble.
  const startComment = (anchor: Anchor, body?: string) => {
    if (body) {
      window.getSelection()?.removeAllRanges();
      postComment(anchor, body).catch((e) =>
        review?.onError(e instanceof Error ? e.message : String(e)),
      );
      return;
    }
    setComposing(anchor);
    setActive(null);
  };

  const commentOnSelection = (body?: string) => {
    if (review && !review.canComment) {
      review.onError(NEEDS_REPO);
      return;
    }
    // In a block being edited: finish the edit, then comment on the
    // selection in it (or the whole block).
    const e = editingRef.current;
    if (e) {
      const be = blockRef.current;
      if (!be) return;
      const r = be.range();
      be.finish();
      const anchor = e.edit.anchor(r.from, r.to);
      if (anchor?.exact.trim()) startComment(anchor, body);
      return;
    }
    const root = diffRef.current;
    const sel = window.getSelection();
    const model = liveModel();
    if (!root || !model || !sel?.rangeCount) return;
    let range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    if (range.collapsed) {
      if (body) return; // the second click of a double-click on 👍
      // Nothing selected: the whole block the cursor is in.
      const c = range.startContainer;
      const el = (c.nodeType === Node.ELEMENT_NODE ? (c as Element) : c.parentElement)?.closest(
        "[data-block]",
      );
      if (!el || !root.contains(el)) return;
      range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const anchor = anchorFor(model, range);
    if (!anchor) {
      if (review?.otherDoc && onOldSide(range.startContainer))
        review.onError(
          props.mode === "split"
            ? `The left side (${props.oldLabel}) is read-only. Comment on the right side, the open file's text.`
            : `Struck-through text is from ${props.oldLabel}, which is read-only. Comment on the open file's text.`,
        );
      return;
    }
    startComment(anchor, body);
  };

  useImperativeHandle(ref, () => ({
    commentOnSelection,
    finishEdit: () => {
      if (editingRef.current) blockRef.current?.finish();
    },
  }));

  // ---- Find (⌘F) -------------------------------------------------------------
  // Matches come from the rendered DOM (lib/domFind.ts) and are found again
  // whenever it changes (a block edit, Claude editing the file). A new query
  // starts at the previous current match, or at the first one below the top of
  // the window, as in the editor.
  const findRef = useRef({ query: "", nav: 0, ranges: [] as Range[], current: -1 });
  const runFind = useRef<() => void>(() => {});
  runFind.current = () => {
    const root = diffRef.current;
    const f = props.find;
    const prev = findRef.current;
    if (!f && !prev.ranges.length) return;
    const ranges = f && root ? domMatches(root, f.query) : [];
    const was = prev.ranges[prev.current];
    const scroller = root?.closest(".doc-scroll") ?? null;
    let current = -1;
    let moved = false;
    if (f && ranges.length) {
      moved = f.query !== prev.query || f.nav.n !== prev.nav;
      if (f.query !== prev.query) {
        const top = scroller?.getBoundingClientRect().top ?? 0;
        current = was?.startContainer.isConnected
          ? firstFrom(ranges, (r) => r.compareBoundaryPoints(Range.START_TO_START, was) >= 0)
          : firstFrom(ranges, (r) => r.getBoundingClientRect().bottom > top);
      } else if (f.nav.n !== prev.nav) {
        current =
          prev.current < 0
            ? f.nav.dir === 1
              ? 0
              : ranges.length - 1
            : (prev.current + f.nav.dir + ranges.length) % ranges.length;
      } else current = Math.min(Math.max(prev.current, 0), ranges.length - 1);
    }
    findRef.current = { query: f?.query ?? "", nav: f?.nav.n ?? 0, ranges, current };
    if (f) props.onFindStatus?.({ count: ranges.length, current });
    paintMatches(ranges, current);
    if (moved) scrollRectIntoView(scroller, ranges[current].getBoundingClientRect());
  };
  useEffect(() => runFind.current(), [props.find, items, props.mode]);
  useEffect(() => {
    const root = diffRef.current;
    if (!root || !unfoldAll) return;
    let frame = 0;
    const obs = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => runFind.current());
    });
    obs.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      obs.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [unfoldAll]);
  useEffect(
    () => () => {
      if (findRef.current.ranges.length) paintMatches([], -1);
    },
    [],
  );

  // A mousedown records what it landed on (a highlight, or a spot in an
  // editable block) while the DOM still matches the text model: if a block
  // is being edited, the blur that follows re-renders the diff.
  const onMouseDown = (e: MouseEvent) => {
    intentRef.current = null;
    const m = model;
    const target = e.target as HTMLElement;
    if (!m || e.button !== 0 || target.closest("a, button, [data-skip]")) return;
    const caret = caretAt(e.clientX, e.clientY);
    if (caret?.node.nodeType === Node.TEXT_NODE) {
      const node = caret.node as Text;
      const ns = m.sides.new.byNode.get(node);
      const os = m.sides.old.byNode.get(node);
      const within = (x: number, r: [number, number] | null) =>
        r !== null && x >= r[0] && x <= r[1];
      for (const [id, l] of locs) {
        if (id === "new" || id === active) continue;
        if (
          (ns && within(ns.off + caret.offset, l.newRange)) ||
          (os && within(os.off + caret.offset, l.oldRange))
        ) {
          intentRef.current = { thread: id };
          return;
        }
      }
    }
    const unit = target.closest<HTMLElement>("[data-edit]");
    const row = unit?.closest<HTMLElement>("[data-row]");
    const span = unit ? elementRange(m.sides.new, unit) : null;
    if (!unit || !row || !span) return;
    const q =
      caret && unit.contains(caret.node)
        ? pointOffset(m.sides.new, caret.node, caret.offset, "start")
        : span[0];
    intentRef.current = {
      unit: {
        text: m.sides.new.text.slice(span[0], span[1]),
        offset: Math.max(0, Math.min(q, span[1]) - span[0]),
        row: Number(row.dataset.row),
      },
    };
  };

  const onClick = () => {
    const intent = intentRef.current;
    intentRef.current = null;
    const sel = window.getSelection();
    if (!intent || (sel && !sel.isCollapsed)) return; // a drag that selected text
    if (intent.thread) {
      setActive(intent.thread);
      setComposing(null);
      return;
    }
    if (narrow) setActive(null);
    const root = diffRef.current;
    const m = liveModel();
    if (!intent.unit || !root || !m || !review || editingRef.current) return;
    // Find the block again by its text, near the row it was in (rows can
    // shift when a block edit that just finished re-renders the diff).
    const { text, offset, row } = intent.unit;
    for (const d of [0, -1, 1, -2, 2, -3, 3]) {
      const rowEl = root.querySelector<HTMLElement>(`[data-row="${row + d}"]`);
      const unit = rowEl?.querySelector<HTMLElement>("[data-edit]");
      const span = unit ? elementRange(m.sides.new, unit) : null;
      if (!rowEl || !span || m.sides.new.text.slice(span[0], span[1]) !== text) continue;
      const edit = review.beginBlockEdit(m.toPlain.forward(span[0] + offset));
      if (!edit) return;
      sel?.removeAllRanges();
      setEditing({ id: ++editingId, row: row + d, edit, frozen: props.newText });
      return;
    }
  };

  const located = shown.filter((t) => locs.has(t.id));
  // Threads whose text is gone sit at the top, except in a one-section view,
  // which leaves out everything it can't place in the section, unless a reply
  // is being typed there.
  const detached = shown.filter((t) => !locs.has(t.id) && (!model?.range || held.has(t.id)));
  const hasCards = located.length > 0 || detached.length > 0 || composing !== null;

  const counts = changeCount(rows);
  if (counts.ins + counts.del + counts.mod === 0) {
    const empty = <div className="diff-empty">No changes compared with {props.oldLabel}.</div>;
    return review ? <div className={`diff-wrap ${props.mode}`}>{empty}</div> : empty;
  }

  const unfold = (from: number, to: number) =>
    setExpanded((s) => {
      const n = new Set(s);
      for (let k = from; k < to; k++) n.add(k);
      return n;
    });

  const undoButton = (it: Extract<Item, { kind: "row" }>) =>
    it.hunk && it.first && props.onUndo && !editing ? (
      <button
        className="undo-btn"
        title="Restore the old version of this block"
        aria-label="Undo"
        {...SKIP}
        onClick={() => props.onUndo!(applyUndo(newText, it.hunk!))}
      >
        {/* With cards in the margin, a small icon fits between the text and them. */}
        {hasCards && props.mode === "inline" ? "↶" : "Undo"}
      </button>
    ) : null;

  const blockEditor = (it: Extract<Item, { kind: "row" }>) =>
    editing && it.index === editing.row && it.row.type !== "del" ? (
      <EditingUnit u={it.row.b}>
        <BlockEditor
          key={editing.id}
          ref={blockRef}
          node={editing.edit.node}
          caret={editing.edit.caret}
          onDone={finishEdit}
        />
      </EditingUnit>
    ) : null;

  const diff = (
    <div
      className={`diff diff-${props.mode}${review ? " editable" : ""}`}
      ref={diffRef}
      onMouseDown={review ? onMouseDown : undefined}
      onClick={review ? onClick : undefined}
    >
      {items.map((it, k) => {
        if (it.kind === "fold")
          return (
            <button
              key={`f${k}`}
              className="diff-fold"
              {...SKIP}
              onClick={() => unfold(it.from, it.to)}
            >
              {it.to - it.from} unchanged block{it.to - it.from === 1 ? "" : "s"}
            </button>
          );
        const ed = blockEditor(it);
        return props.mode === "inline" ? (
          <div
            key={it.index}
            className={`diff-row ${it.row.type}${ed ? " editing" : ""}`}
            data-row={it.index}
            data-change={it.row.type !== "eq" ? "1" : undefined}
          >
            {undoButton(it)}
            {ed ?? <RowView row={it.row} side="both" />}
          </div>
        ) : (
          <div
            key={it.index}
            className={`diff-row split ${it.row.type}${ed ? " editing" : ""}`}
            data-row={it.index}
            data-change={it.row.type !== "eq" ? "1" : undefined}
          >
            <div className="split-cell old" data-side="old">
              <RowView row={it.row} side="old" />
            </div>
            <div className="split-cell new" data-side="new">
              {undoButton(it)}
              {ed ?? <RowView row={it.row} side="new" />}
            </div>
          </div>
        );
      })}
    </div>
  );
  if (!review) return diff;

  return (
    <div className={`diff-wrap ${props.mode}${hasCards ? " with-cards" : ""}`} ref={wrapRef}>
      {diff}
      <div className={`margin-col${narrow ? " narrow" : ""}`} ref={marginRef}>
        <MarginCards
          threads={[...detached, ...located]}
          narrow={narrow}
          active={active}
          listening={review.listening}
          composing={composing !== null}
          onActivate={(id) => {
            setActive(id);
            setComposing(null);
          }}
          onChanged={review.onThreadsChanged}
          onCancelNew={() => setComposing(null)}
          onError={review.onError}
          onSubmitNew={async (body) => {
            if (!composing) return;
            const t = await postComment(composing, body);
            setComposing(null);
            if (t) setActive(t.id);
          }}
        />
      </div>
      {bubble && (
        <div className="bubble diff-bubble" style={{ top: bubble.top, left: bubble.left }}>
          <button
            title="Comment (⌘⇧M)"
            onMouseDown={(e) => {
              e.preventDefault();
              commentOnSelection();
            }}
          >
            Comment
          </button>
          <ThumbsUpButton onClick={() => commentOnSelection(THUMBS_UP)} />
        </div>
      )}
    </div>
  );
});
