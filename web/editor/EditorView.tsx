// The editing surface: TipTap bound to one markdown file.
//
// Sync model: the file on disk is the truth. The editor autosaves 400ms after
// you stop typing, sending the hash it started from. If the file changed in
// between (Claude edited it), the server refuses and the editor merges block
// by block. External edits that arrive while you're idle are applied as a
// minimal replacement, so your cursor and scroll position stay put, and the
// changed blocks flash briefly.

import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  THUMBS_UP,
  type Anchor,
  type Author,
  type FileInfo,
  type ReviewState,
  type Thread,
} from "../../shared/types";
import type { FindRequest, FindStatus } from "../components/FindBar";
import { MarginCards, NEEDS_REPO, ThumbsUpButton, useCommentMargin } from "../components/Margin";
import { ProposalCard, ProposalMarker } from "../components/Proposals";
import { api, onConnection, onServerEvent } from "../lib/api";
import { useHeldThreads } from "../lib/drafts";
import { firstFrom, scrollRectIntoView } from "../lib/findText";
import { setImageSrcResolver } from "../markdown/schema";
import { imageFiles, imageSrcResolver, insertImages } from "./images";
import {
  contentBlocks,
  mergeBlocks,
  nodeKey,
  parseDocument,
  serializeDocument,
  stringifyBlocks,
  type SourceModel,
} from "../markdown/model";
import { baseExtensions, editorSchema } from "../markdown/schema";
import { locate, makeAnchor } from "./anchor";
import { replaceBlock, type BlockEdit } from "./blockEdit";
import {
  claudesKey,
  commentKey,
  DecorationLayers,
  findKey,
  flashKey,
  lockKey,
  mineKey,
} from "./decorations";
import { findMatches, type FindMatch } from "./find";
import { BlockHandle } from "./handle";
import { plainText, plainToPos, plainToRanges, posToPlain, type PlainText } from "./plaintext";
import { drawClaudes, drawMine, showsInPage, sourceToPos } from "./proposals";
import { SlashCommands } from "./slash";
import { revealTr, toggleKey, visiblePos } from "./toggle";
import { currentKind, KINDS, turnIntoAll } from "./turnInto";

export type SaveState = "saved" | "saving" | "unsaved" | "error";

export type ExternalChange = {
  author: Author;
  blocks: number;
  snapshot?: string;
  merged: boolean;
  conflicts: number;
};

export type EditorHandle = {
  editor: Editor | null;
  text(): string;
  replaceText(text: string, label: string): Promise<void>;
  flush(): Promise<void>;
  scrollToPos(pos: number): void;
  commentOnSelection(): void;
  selectionText(): string;
  /** The document's rendered text, which comments anchor to */
  plain(): PlainText | null;
  /** Starts editing the textblock at a rendered-text offset (from the diff view) */
  beginBlockEdit(plain: number): BlockEdit | null;
  /** Closing ⌘F: selects the current match and focuses the editor */
  endFind(): void;
};

type Props = {
  file: FileInfo;
  threads: Thread[];
  /** Both parties' modes and the changes waiting for approval; null until loaded */
  review: ReviewState | null;
  showResolved: boolean;
  listening: boolean;
  onSaveState: (s: SaveState, detail?: string) => void;
  onSaved: (text: string, hash: string) => void;
  onExternal: (c: ExternalChange) => void;
  onDocChange: (editor: Editor) => void;
  onThreadsChanged: () => void;
  onError: (message: string) => void;
  /** ⌘F, while the bar is open and this view is showing */
  find: FindRequest | null;
  onFindStatus: (s: FindStatus) => void;
};

const MD_HINT = /^(#{1,6} |[-*+] |\d+[.)] |> |```)|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)/m;

// Debounce for reporting the selection to the server (for `cli.ts context`).
const onSelTimer: { t?: ReturnType<typeof setTimeout> } = {};

function children(doc: PMNode): PMNode[] {
  const out: PMNode[] = [];
  doc.forEach((n) => out.push(n));
  return out;
}

const isEmptyPara = (n: PMNode | undefined) => n?.type.name === "paragraph" && n.childCount === 0;

type Changed = { from: number; to: number; count: number; ranges: { from: number; to: number }[] };

// Common prefix and suffix lengths of two node lists (by structural equality).
function trim(a: PMNode[], b: PMNode[], aEnd = a.length): [number, number] {
  let pre = 0;
  while (pre < aEnd && pre < b.length && a[pre].eq(b[pre])) pre++;
  let suf = 0;
  while (suf < aEnd - pre && suf < b.length - pre && a[aEnd - 1 - suf].eq(b[b.length - 1 - suf]))
    suf++;
  return [pre, suf];
}

const sizeOf = (nodes: PMNode[]) => nodes.reduce((s, n) => s + n.nodeSize, 0);

// Replaces only what differs: the top-level blocks between the common prefix
// and suffix, or, when a single list changed, only its changed items. Done as
// one non-undoable transaction so decorations elsewhere (comment
// highlights) survive. Returns the changed ranges.
function applyNodes(editor: Editor, next: PMNode[]): Changed | null {
  const cur = children(editor.state.doc);
  let curEnd = cur.length;
  if (isEmptyPara(cur[curEnd - 1]) && !isEmptyPara(next[next.length - 1])) curEnd--;
  const target = next.length ? next : [editor.schema.nodes.paragraph.create()];
  const [pre, suf] = trim(cur, target, curEnd);
  if (pre === curEnd && pre === target.length) return null;
  const from = sizeOf(cur.slice(0, pre));
  const removed = cur.slice(pre, curEnd - suf);
  const inserted = target.slice(pre, target.length - suf);
  const to = from + sizeOf(removed);
  let tr = editor.state.tr;
  let ranges: { from: number; to: number }[];
  let count = Math.max(inserted.length, removed.length);
  const oneList =
    inserted.length === 1 &&
    removed.length === 1 &&
    inserted[0].type === removed[0].type &&
    inserted[0].type.name.endsWith("List") &&
    JSON.stringify(inserted[0].attrs) === JSON.stringify(removed[0].attrs);
  if (oneList) {
    const oldItems = children(removed[0]);
    const newItems = children(inserted[0]);
    const [ip, is] = trim(oldItems, newItems);
    const ifrom = from + 1 + sizeOf(oldItems.slice(0, ip));
    const ito = ifrom + sizeOf(oldItems.slice(ip, oldItems.length - is));
    const mid = newItems.slice(ip, newItems.length - is);
    tr = mid.length ? tr.replaceWith(ifrom, ito, mid) : tr.delete(ifrom, ito);
    ranges = [];
    let pos = ifrom;
    for (const item of mid) {
      ranges.push({ from: pos, to: pos + item.nodeSize });
      pos += item.nodeSize;
    }
    count = Math.max(mid.length, oldItems.length - ip - is);
  } else {
    tr = inserted.length ? tr.replaceWith(from, to, inserted) : tr.delete(from, to);
    ranges = [{ from, to: from + sizeOf(inserted) }];
  }
  tr.setMeta("external", true).setMeta("addToHistory", false);
  editor.view.dispatch(tr);
  return { from, to: from + sizeOf(inserted), count, ranges };
}

export const EditorView = forwardRef<EditorHandle, Props>(function EditorView(props, ref) {
  const { file } = props;
  // Local image paths load through the server, relative to this file. Set
  // during render so the first paint (and the diff view) already uses it.
  setImageSrcResolver(imageSrcResolver(file.path));
  const initial = useMemo(() => parseDocument(file.text, editorSchema()), [file.path]); // eslint-disable-line react-hooks/exhaustive-deps
  const modelRef = useRef<SourceModel>(initial.model);
  const baseHash = useRef(file.hash);
  const dirty = useRef(false);
  const saving = useRef(false);
  const pendingExt = useRef<{
    text: string;
    hash: string;
    author: Author;
    snapshot?: string;
    quiet?: boolean;
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const propsRef = useRef(props);
  propsRef.current = props;
  const editorRef = useRef<Editor | null>(null);
  // Blocks being edited from the diff view, mapped through every edit since.
  const blockMaps = useRef(new Set<Mapping>());

  const [composing, setComposing] = useState<{ anchor: Anchor; pos: number } | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const held = useHeldThreads();
  const [positions, setPositions] = useState<Map<string, number>>(new Map());
  // Threads whose quoted text is gone, pinned where it was (anchor.ts `lost`).
  const [lost, setLost] = useState<Set<string>>(new Set());
  const [linkMode, setLinkMode] = useState(false);
  // The toolbar's "Turn into" list, open or not.
  const [kindMenu, setKindMenu] = useState(false);
  const [linkValue, setLinkValue] = useState("");
  // The image the selection is on, if any: its toolbar edits the caption (alt text).
  const [imageSel, setImageSel] = useState<{ pos: number; alt: string } | null>(null);
  const [captionValue, setCaptionValue] = useState("");
  const [docVersion, setDocVersion] = useState(0);
  // Opening or closing a toggle moves the comment anchors below it without a
  // document change, so it re-renders to lay the margin out again.
  const flippedRef = useRef<readonly number[] | undefined>(undefined);
  const [, setToggleTick] = useState(0);

  // The paragraphs (text blocks, by start position, mapped through every
  // change) the user typed in since their edits last went to Claude. Once the
  // cursor is in none of them, or the editor loses focus, the edits are saved
  // and the server sends them on (server/edits.ts): Claude sees a paragraph
  // when the user has moved on from it, not while they're mid-sentence.
  const editedBlocks = useRef<number[]>([]);
  const blockStart = (ed: Editor) => {
    const $h = ed.state.selection.$head;
    return $h.parent.isTextblock ? $h.start() : -1;
  };
  const sendEdits = async () => {
    if (!editedBlocks.current.length) return;
    editedBlocks.current = [];
    // Their last keystrokes go to disk first, so the diff has them.
    for (let i = 0; i < 50 && (dirty.current || saving.current); i++) {
      if (!saving.current) await save();
      else await new Promise((r) => setTimeout(r, 100));
    }
    void api("/api/edits/flush", { path: file.path }).catch(() => {});
  };

  const scheduleSave = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), 400);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const flash = (changed: Changed | null) => {
    const ed = editorRef.current;
    if (!ed || !changed) return;
    const decos: Decoration[] = [];
    for (const r of changed.ranges) {
      ed.state.doc.nodesBetween(r.from, r.to, (node, pos) => {
        if (pos < r.from) return true; // descend into the list to reach the item
        decos.push(Decoration.node(pos, pos + node.nodeSize, { class: "flash" }));
        return false;
      });
    }
    ed.view.dispatch(ed.state.tr.setMeta(flashKey, DecorationSet.create(ed.state.doc, decos)));
    setTimeout(() => {
      const e = editorRef.current;
      if (e && !e.isDestroyed) e.view.dispatch(e.state.tr.setMeta(flashKey, DecorationSet.empty));
    }, 2600);
  };

  const mergeWith = (
    text: string,
    hash: string,
    author: Author,
    snapshot?: string,
    quiet = false,
  ) => {
    const ed = editorRef.current!;
    // Only the file under the user's pending changes moved: what the editor
    // started from is the same.
    if (text === modelRef.current.text) {
      baseHash.current = hash;
      scheduleSave();
      return;
    }
    const theirs = parseDocument(text, ed.schema);
    const { nodes, conflicts, dropped } = mergeBlocks(
      modelRef.current.blocks.map((b) => b.key),
      contentBlocks(ed.state.doc),
      contentBlocks(theirs.doc),
      modelRef.current.blocks.map((b) => b.list?.items.map((it) => it.key)),
    );
    if (dropped.length && !quiet) {
      // Tell the watching Claude session which of its edits the merge threw
      // away, as the markdown it wrote, so it can reapply them.
      const src = new Map(theirs.model.blocks.map((b) => [b.key, b.src]));
      const texts = dropped.map((group) =>
        group.length
          ? group
              .map((n) => src.get(nodeKey(n)) ?? stringifyBlocks([n], theirs.model.style))
              .join("\n\n")
          : "(deleted on disk, kept because you had edited it)",
      );
      void api("/api/merge/dropped", { path: file.path, dropped: texts }).catch(() => {});
    }
    const range = applyNodes(ed, nodes);
    modelRef.current = theirs.model;
    baseHash.current = hash;
    dirty.current = serializeDocument(ed.state.doc, theirs.model) !== text;
    if (dirty.current) scheduleSave();
    flash(range);
    if (quiet) return;
    propsRef.current.onExternal({
      author,
      blocks: range?.count ?? 0,
      snapshot,
      merged: true,
      conflicts,
    });
  };

  const handleExternal = (ev: {
    text: string;
    hash: string;
    author: Author;
    snapshot?: string;
    quiet?: boolean;
  }) => {
    const ed = editorRef.current;
    if (!ed || ev.hash === baseHash.current) return;
    if (saving.current) {
      pendingExt.current = ev;
      return;
    }
    if (dirty.current) {
      mergeWith(ev.text, ev.hash, ev.author, ev.snapshot, ev.quiet);
      return;
    }
    const parsed = parseDocument(ev.text, ed.schema);
    const range = applyNodes(ed, children(parsed.doc));
    modelRef.current = parsed.model;
    baseHash.current = ev.hash;
    flash(range);
    if (ev.quiet) return;
    propsRef.current.onExternal({
      author: ev.author,
      blocks: range?.count ?? 0,
      snapshot: ev.snapshot,
      merged: false,
      conflicts: 0,
    });
  };

  async function save(label?: string): Promise<void> {
    const ed = editorRef.current;
    if (!ed || saving.current) return;
    if (!dirty.current) return;
    const doc = ed.state.doc;
    const text = serializeDocument(doc, modelRef.current);
    if (text === modelRef.current.text) {
      dirty.current = false;
      propsRef.current.onSaveState("saved");
      return;
    }
    saving.current = true;
    propsRef.current.onSaveState("saving");
    try {
      const r = await api<{ hash?: string; conflict?: FileInfo }>("/api/file/save", {
        path: file.path,
        text,
        baseHash: baseHash.current,
        label,
      });
      if (r.conflict) {
        saving.current = false;
        mergeWith(r.conflict.text, r.conflict.hash, "external");
      } else {
        baseHash.current = r.hash!;
        modelRef.current = parseDocument(text, ed.schema).model;
        dirty.current = !ed.state.doc.eq(doc);
        propsRef.current.onSaved(text, r.hash!);
        propsRef.current.onSaveState(dirty.current ? "unsaved" : "saved");
      }
    } catch (e) {
      propsRef.current.onSaveState("error", e instanceof Error ? e.message : String(e));
    } finally {
      saving.current = false;
    }
    if (pendingExt.current) {
      const p = pendingExt.current;
      pendingExt.current = null;
      handleExternal(p);
    }
    if (dirty.current) scheduleSave();
  }

  const editor = useEditor(
    {
      extensions: [
        ...baseExtensions({ placeholder: true }),
        DecorationLayers,
        SlashCommands,
        BlockHandle,
      ],
      content: initial.doc.toJSON(),
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: { class: "doc", spellcheck: "true" },
        handlePaste(view, event) {
          const images = imageFiles(event.clipboardData);
          if (images.length) {
            insertImages(view, file.path, images).catch((e: unknown) =>
              props.onError(e instanceof Error ? e.message : String(e)),
            );
            return true;
          }
          const html = event.clipboardData?.getData("text/html");
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (html || !MD_HINT.test(text)) return false;
          const nodes = children(parseDocument(text, view.state.schema).doc);
          const single = nodes.length === 1 && nodes[0].type.name === "paragraph";
          const slice = new Slice(Fragment.from(nodes), single ? 1 : 0, single ? 1 : 0);
          view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
          return true;
        },
        handleDrop(view, event, _slice, moved) {
          const images = moved ? [] : imageFiles(event.dataTransfer);
          if (!images.length) return false;
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          insertImages(view, file.path, images, at?.pos).catch((e: unknown) =>
            props.onError(e instanceof Error ? e.message : String(e)),
          );
          return true;
        },
        handleClick(view, pos) {
          const set = commentKey.getState(view.state);
          const hit = set?.find(pos, pos).find((d) => (d.spec as { thread?: string }).thread);
          const prop = claudesKey.getState(view.state)?.find(pos, pos)[0];
          if (hit) setActive((hit.spec as { thread: string }).thread);
          else if (prop) setActive((prop.spec as { proposal: string }).proposal);
          else if (mineKey.getState(view.state)?.find(pos, pos).length) {
            // The user's changes are drawn together: the card nearest above is this one's.
            let near: [string, number] | null = null;
            for (const [id, p] of minePos.current)
              if (p <= pos && (!near || p > near[1])) near = [id, p];
            if (near) setActive(near[0]);
          }
          // Narrow layout: an open card covers the page, so a click in the
          // text closes it. (Wide layout keeps it open, so a half-written
          // reply survives moving the cursor.)
          else if (narrowRef.current) setActive(null);
          return false;
        },
      },
      onUpdate({ editor: ed, transaction }) {
        for (const m of blockMaps.current) m.appendMapping(transaction.mapping);
        setDocVersion((v) => v + 1);
        propsRef.current.onDocChange(ed);
        if (transaction.getMeta("external")) return;
        const here = blockStart(ed);
        if (here >= 0 && !editedBlocks.current.includes(here)) editedBlocks.current.push(here);
        dirty.current = true;
        propsRef.current.onSaveState("unsaved");
        scheduleSave();
      },
      onTransaction({ editor: ed, transaction }) {
        // Mapped here, not in onUpdate: TipTap reports the selection moving
        // before the update, and that check needs positions in the new doc.
        if (transaction.docChanged)
          editedBlocks.current = editedBlocks.current.map((p) => transaction.mapping.map(p));
        const flipped = toggleKey.getState(ed.state)?.flipped;
        if (flipped === flippedRef.current) return;
        flippedRef.current = flipped;
        setToggleTick((t) => t + 1);
      },
      onBlur() {
        void sendEdits();
      },
      onSelectionUpdate({ editor: ed }) {
        if (editedBlocks.current.length && !editedBlocks.current.includes(blockStart(ed)))
          void sendEdits();
        const sel = ed.state.selection;
        const img =
          sel instanceof NodeSelection && sel.node.type.name === "image"
            ? { pos: sel.from, alt: String(sel.node.attrs.alt ?? "") }
            : null;
        setImageSel(img);
        if (img) setCaptionValue(img.alt);
        clearTimeout(onSelTimer.t);
        onSelTimer.t = setTimeout(() => {
          const { from, to } = ed.state.selection;
          const selection = from === to ? "" : ed.state.doc.textBetween(from, to, "\n\n", " ");
          void api("/api/context", { path: file.path, selection: selection.slice(0, 4000) }).catch(
            () => {},
          );
        }, 600);
      },
    },
    [file.path],
  );
  editorRef.current = editor;

  // The selected block's kind, for the toolbar's "Turn into" button.
  const kind = useEditorState({
    editor,
    // Null where no kind can change (a table cell), which hides the button.
    selector: ({ editor: ed }) => {
      const k = ed ? currentKind(ed.state) : null;
      return k ? JSON.stringify(k) : null;
    },
  });
  const kindTitle = KINDS.find((k) => JSON.stringify(k.target) === kind)?.title ?? "Text";

  useEffect(() => {
    if (editor) propsRef.current.onDocChange(editor);
  }, [editor]);

  // Switching away from the tab, or closing the file, counts as moving on.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") void sendEdits();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      void sendEdits();
    };
  }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // Server events for this file.
  useEffect(
    () =>
      onServerEvent((ev) => {
        if (ev.type === "file" && ev.path === file.path) handleExternal(ev);
      }),
    [file.path], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // After the connection to the server drops and comes back (the server was
  // restarted), re-fetch the file. That re-registers it with the new server's
  // file watcher, which only watches files a tab has opened, and pulls in any
  // disk changes missed while disconnected. Then save anything left unsaved.
  // Earned 2026-09-27: after a restart, an open tab stopped showing another
  // session's edits until it was reloaded.
  useEffect(() => {
    let wasUp: boolean | null = null;
    return onConnection((up) => {
      const reconnected = wasUp === false && up;
      wasUp = up;
      if (!reconnected) return;
      void (async () => {
        try {
          const info = await api<FileInfo>(`/api/file?path=${encodeURIComponent(file.path)}`);
          if (info.hash !== baseHash.current) {
            handleExternal({ text: info.text, hash: info.hash, author: "external" });
          }
          if (dirty.current) scheduleSave();
        } catch {}
      })();
    });
  }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // Save on unmount / tab close.
  useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current) {
        void save();
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      if (dirty.current) void save();
    };
  }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // Comment highlights and margin positions.
  useEffect(() => {
    const ed = editor;
    if (!ed) return;
    const t = setTimeout(() => {
      const pt = plainText(ed.state.doc);
      const decos: Decoration[] = [];
      const pos = new Map<string, number>();
      const gone = new Set<string>();
      for (const th of props.threads) {
        if (th.state === "resolved" && !props.showResolved && !held.has(th.id)) continue;
        const loc = locate(pt, th.anchor);
        if (!loc) continue;
        if (loc.from === loc.to) {
          // A comment on removed text (made in the diff view), or one whose
          // text was deleted or rewritten since: a small mark where the text
          // used to be.
          const at = plainToPos(pt, loc.from);
          pos.set(th.id, at);
          if (loc.lost) gone.add(th.id);
          const cls = `cm-removed${th.id === active ? " active" : ""}${th.state === "resolved" ? " resolved" : ""}`;
          decos.push(
            Decoration.widget(
              at,
              () => {
                const el = document.createElement("span");
                el.className = cls;
                el.title = loc.lost
                  ? "The text this comment was on has changed"
                  : "Comment on removed text";
                return el;
              },
              { thread: th.id, side: -1, key: `${th.id} ${cls}` },
            ),
          );
          continue;
        }
        const ranges = plainToRanges(pt, loc.from, loc.to);
        if (!ranges.length) continue;
        pos.set(th.id, ranges[0].from);
        for (const r of ranges) {
          decos.push(
            Decoration.inline(
              r.from,
              r.to,
              {
                class: `cm-hl${th.id === active ? " active" : ""}${th.state === "resolved" ? " resolved" : ""}`,
              },
              { thread: th.id },
            ),
          );
        }
      }
      if (composing) {
        const c = locate(pt, composing.anchor);
        if (c)
          for (const r of plainToRanges(pt, c.from, c.to))
            decos.push(Decoration.inline(r.from, r.to, { class: "cm-hl active" }));
      }
      ed.view.dispatch(ed.state.tr.setMeta(commentKey, DecorationSet.create(ed.state.doc, decos)));
      setPositions(pos);
      setLost(gone);
    }, 80);
    return () => clearTimeout(t);
  }, [editor, props.threads, props.showResolved, held, active, composing, docVersion]);

  // ---- Proposed changes ------------------------------------------------------
  const { review } = props;
  const userMode = review?.modes.you ?? "edit";
  const locked = userMode === "comment";
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!locked, false);
    editor.view.dispatch(editor.state.tr.setMeta(lockKey, locked));
  }, [editor, locked]);

  const [propPos, setPropPos] = useState<Map<string, number>>(new Map());
  const [spelledOut, setSpelledOut] = useState<Set<string>>(new Set());
  const minePos = useRef(new Map<string, number>());
  useEffect(() => {
    const ed = editor;
    if (!ed || !review) return;
    const claudes = review.proposals.filter((p) => p.by === "claude");
    const mine = review.proposals.filter((p) => p.by === "you");
    const draw = () => {
      if (ed.isDestroyed) return;
      const doc = ed.state.doc;
      const text = serializeDocument(doc, modelRef.current);
      const model = modelRef.current;
      const { decos, positions: pos } = drawClaudes(doc, model, text, claudes, active);
      const tr = ed.state.tr.setMeta(claudesKey, DecorationSet.create(doc, decos));
      // In edit mode only what was already waiting is marked, not typing that's
      // about to be saved: the marks move with the text until it is.
      if (userMode !== "edit" || !dirty.current) {
        const waiting = userMode === "review" || mine.some((p) => p.now === undefined);
        tr.setMeta(mineKey, waiting ? DecorationSet.create(doc, drawMine(doc, review.file)) : DecorationSet.empty);
      }
      ed.view.dispatch(tr);
      // Each of the user's proposals starts where its passage does in the file,
      // moved along by the ones before it.
      let shift = 0;
      minePos.current = new Map();
      for (const p of [...mine].sort((a, b) => a.at - b.at)) {
        const lead = /^\n*/.exec(p.before.trim() ? p.before : p.after)![0].length;
        const at = sourceToPos(doc, model, p.at + shift + lead);
        pos.set(p.id, at);
        if (p.now === undefined) {
          shift += p.after.length - p.before.length;
          minePos.current.set(p.id, at);
        }
      }
      setPropPos(pos);
      setSpelledOut(new Set(claudes.filter((p) => !showsInPage(text, p)).map((p) => p.id)));
    };
    const t = setTimeout(draw, claudes.length > 3 && dirty.current ? 300 : 60);
    return () => clearTimeout(t);
  }, [editor, review, userMode, active, docVersion]);

  const applyCaption = () => {
    const ed = editorRef.current;
    if (!ed || !imageSel) return;
    const node = ed.state.doc.nodeAt(imageSel.pos);
    if (!node || node.type.name !== "image") return;
    const alt = captionValue.trim();
    if (String(node.attrs.alt ?? "") === alt) return;
    ed.view.dispatch(ed.state.tr.setNodeMarkup(imageSel.pos, undefined, { ...node.attrs, alt }));
  };

  const postComment = async (anchor: Anchor, body: string) => {
    const r = await api<{ thread: Thread }>("/api/threads", { path: file.path, anchor, body });
    props.onThreadsChanged();
    return r.thread;
  };

  /** Opens the composer on the selection, or with `body`, posts that comment right away. */
  const commentOnSelection = (body?: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    if (!props.file.repoRoot) {
      props.onError(NEEDS_REPO);
      return;
    }
    let { from, to } = ed.state.selection;
    // Right after a click, ProseMirror can still hold the previous selection
    // (seen on a fresh page and after cancelling a comment), so a collapsed
    // DOM cursor inside the editor wins. A real text selection is never
    // collapsed in the DOM, and an image selection keeps ProseMirror's.
    const dom = window.getSelection();
    if (
      !(ed.state.selection instanceof NodeSelection) &&
      dom?.isCollapsed &&
      dom.anchorNode &&
      ed.view.dom.contains(dom.anchorNode)
    ) {
      try {
        from = to = ed.view.posAtDOM(dom.anchorNode, dom.anchorOffset);
      } catch {
        // keep ProseMirror's selection
      }
    }
    // With nothing selected, comment on the whole block the cursor is in: the
    // paragraph, heading or bullet line (Jesse, 2026-10-05). Selecting it
    // shows the same highlight a manual selection would.
    if (from === to) {
      if (body) return; // the second click of a double-click on 👍
      const $from = ed.state.doc.resolve(from);
      if (!$from.parent.isTextblock) return;
      from = $from.start();
      to = $from.end();
      if (from === to) return;
      ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, from, to)));
    }
    const pt = plainText(ed.state.doc);
    const anchor = makeAnchor(pt, posToPlain(pt, from), posToPlain(pt, to));
    if (!anchor.exact.trim()) return;
    if (body) {
      // Deselect, which closes the bubble; the new highlight shows it worked.
      ed.view.dispatch(
        ed.state.tr.setSelection(TextSelection.near(ed.state.doc.resolve(to), -1)),
      );
      postComment(anchor, body).catch((e) =>
        props.onError(e instanceof Error ? e.message : String(e)),
      );
      return;
    }
    setComposing({ anchor, pos: from });
    setActive(null);
  };

  useImperativeHandle(ref, () => ({
    editor: editorRef.current,
    text: () =>
      editorRef.current
        ? serializeDocument(editorRef.current.state.doc, modelRef.current)
        : file.text,
    async replaceText(text: string, label: string) {
      const ed = editorRef.current;
      if (!ed) return;
      if (propsRef.current.review?.modes.you === "comment")
        throw new Error("You're in comment mode on this file, so its text can't be changed.");
      await save();
      const r = await api<{ hash?: string; conflict?: FileInfo }>("/api/file/save", {
        path: file.path,
        text,
        baseHash: baseHash.current,
        label,
      });
      if (r.conflict) throw new Error("The file changed on disk; try again");
      const parsed = parseDocument(text, ed.schema);
      applyNodes(ed, children(parsed.doc));
      modelRef.current = parsed.model;
      baseHash.current = r.hash!;
      dirty.current = false;
      propsRef.current.onSaved(text, r.hash!);
      propsRef.current.onSaveState("saved");
    },
    flush: async () => {
      clearTimeout(timer.current);
      await save();
    },
    scrollToPos(pos: number) {
      const ed = editorRef.current;
      if (!ed) return;
      const reveal = revealTr(ed.state, Math.min(pos + 1, ed.state.doc.content.size));
      if (reveal) ed.view.dispatch(reveal);
      const dom = ed.view.domAtPos(Math.min(pos + 1, ed.state.doc.content.size))
        .node as HTMLElement;
      const el = dom.nodeType === 1 ? dom : dom.parentElement;
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
    },
    commentOnSelection,
    selectionText() {
      const ed = editorRef.current;
      if (!ed) return "";
      const { from, to } = ed.state.selection;
      return ed.state.doc.textBetween(from, to, "\n\n", " ");
    },
    plain() {
      const ed = editorRef.current;
      return ed ? plainText(ed.state.doc) : null;
    },
    beginBlockEdit(at: number): BlockEdit | null {
      const ed = editorRef.current;
      if (!ed) return null;
      const doc = ed.state.doc;
      const pos = Math.min(plainToPos(plainText(doc), at), doc.content.size);
      const $pos = doc.resolve(pos);
      if ($pos.depth === 0 || !$pos.parent.isTextblock) return null;
      const node = $pos.parent;
      const from = $pos.before();
      const mapping = new Mapping();
      blockMaps.current.add(mapping);
      let start: number | null = null;
      return {
        node,
        caret: pos - $pos.start(),
        commit(nodes) {
          blockMaps.current.delete(mapping);
          const cur = editorRef.current;
          if (!cur) throw new Error("The editor isn't open.");
          // The block editor has its own schema instance; bring its nodes
          // into this one.
          const own = nodes.map((n) => cur.schema.nodeFromJSON(n.toJSON()));
          const tr = replaceBlock(cur.state, from, node, mapping, own);
          start = mapping.map(from, 1);
          if (!tr) return false;
          cur.view.dispatch(tr);
          return true;
        },
        anchor(a, b) {
          const cur = editorRef.current;
          const block = cur && start !== null ? cur.state.doc.nodeAt(start) : null;
          if (!cur || start === null || !block?.isTextblock) return null;
          const size = block.content.size;
          const clamp = (n: number) => start! + 1 + Math.max(0, Math.min(n, size));
          const pt = plainText(cur.state.doc);
          return makeAnchor(pt, posToPlain(pt, clamp(a)), posToPlain(pt, clamp(b)));
        },
      };
    },
    endFind() {
      const ed = editorRef.current;
      if (!ed) return;
      const { matches, current } = findRef.current;
      const m = matches[current];
      if (m) {
        const doc = ed.state.doc;
        const sel = m.block
          ? NodeSelection.create(doc, m.from)
          : TextSelection.create(doc, m.from, m.to);
        ed.view.dispatch(ed.state.tr.setSelection(sel));
      }
      ed.view.focus();
    },
  }));

  // ---- Find (⌘F) -------------------------------------------------------------
  // Matches are highlighted through the find decoration layer and found again on
  // every edit. A new query starts at the previous current match, so typing more
  // letters stays put, or else at the first match below the top of the window.
  // Stepping to a match in a closed toggle opens the toggle.
  const findRef = useRef<{ query: string; nav: number; matches: FindMatch[]; current: number }>({
    query: "",
    nav: 0,
    matches: [],
    current: -1,
  });
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    const f = props.find;
    const prev = findRef.current;
    const matches = f ? findMatches(ed.state.doc, f.query) : [];
    const was = prev.matches[prev.current];
    let current = -1;
    let moved = false;
    if (f && matches.length) {
      moved = f.query !== prev.query || f.nav.n !== prev.nav;
      if (f.query !== prev.query) {
        const scroller = ed.view.dom.closest(".doc-scroll");
        const top = scroller?.getBoundingClientRect().top ?? 0;
        current = was
          ? firstFrom(matches, (m) => m.from >= was.from)
          : firstFrom(matches, (m) => {
              try {
                return ed.view.coordsAtPos(visiblePos(ed.state, m.from)).bottom > top;
              } catch {
                return false;
              }
            });
      } else if (f.nav.n !== prev.nav) {
        current =
          prev.current < 0
            ? f.nav.dir === 1
              ? 0
              : matches.length - 1
            : (prev.current + f.nav.dir + matches.length) % matches.length;
      } else {
        // The document changed: stay on the match nearest the old one.
        let best = 0;
        for (let i = 0; i < matches.length; i++)
          if (was && Math.abs(matches[i].from - was.from) < Math.abs(matches[best].from - was.from))
            best = i;
        current = best;
      }
    }
    findRef.current = { query: f?.query ?? "", nav: f?.nav.n ?? 0, matches, current };
    if (f) props.onFindStatus({ count: matches.length, current });
    if (!matches.length && findKey.getState(ed.state) === DecorationSet.empty) return;
    const decos = matches.map((m, i) => {
      const attrs = { class: i === current ? "find-hit find-current" : "find-hit" };
      return m.block
        ? Decoration.node(m.from, m.to, attrs)
        : Decoration.inline(m.from, m.to, attrs);
    });
    const tr = (moved && revealTr(ed.state, matches[current].from)) || ed.state.tr;
    ed.view.dispatch(tr.setMeta(findKey, DecorationSet.create(tr.doc, decos)));
    if (moved) {
      const el = ed.view.dom.querySelector(".find-current");
      scrollRectIntoView(ed.view.dom.closest(".doc-scroll"), el?.getBoundingClientRect() ?? null);
    }
  }, [editor, props.find, docVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Margin --------------------------------------------------------------
  // Cards sit beside the document; layout in components/Margin.tsx.
  const marginRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const narrow = useCommentMargin({
    gridRef,
    marginRef,
    gridWidth: 804, // 740 of text plus 32px padding each side
    topOf: (key) => {
      const ed = editorRef.current;
      const p = key === "new" ? composing?.pos : (positions.get(key) ?? propPos.get(key));
      if (!ed || p === undefined) return null;
      try {
        // Text in a closed toggle is hidden, so its card sits by the toggle.
        const at = visiblePos(ed.state, Math.min(p, ed.state.doc.content.size));
        return ed.view.coordsAtPos(at).top;
      } catch {
        return null;
      }
    },
  });
  const narrowRef = useRef(false);
  narrowRef.current = narrow;

  // Opening a thread whose text is in a closed toggle opens the toggle.
  useEffect(() => {
    const ed = editorRef.current;
    const p = active ? (positions.get(active) ?? propPos.get(active)) : undefined;
    if (!ed || p === undefined) return;
    const reveal = revealTr(ed.state, Math.min(p, ed.state.doc.content.size));
    if (reveal) ed.view.dispatch(reveal);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  // A pinned thread's card shows the quote it was on, struck through, as a
  // comment on removed text does.
  const located = props.threads
    .filter((t) => positions.has(t.id))
    .map((t) =>
      lost.has(t.id) ? { ...t, anchor: { ...t.anchor, exact: "", removed: t.anchor.exact } } : t,
    );
  const detached = props.threads.filter(
    (t) => !positions.has(t.id) && (t.state !== "resolved" || props.showResolved || held.has(t.id)),
  );

  return (
    <div className="doc-grid" ref={gridRef}>
      <div className="doc-col">
        {editor && (
          <BubbleMenu
            editor={editor}
            className="bubble-float"
            options={{ placement: "top", onHide: () => setKindMenu(false) }}
            shouldShow={({ editor: ed, from, to }) => {
              const sel = ed.state.selection;
              if (sel instanceof NodeSelection) return sel.node.type.name === "image";
              return from !== to && !ed.isActive("codeBlock");
            }}
          >
            <div className="bubble">
              {imageSel ? (
                <>
                  <form
                    hidden={locked}
                    className="bubble-link bubble-caption"
                    onSubmit={(e) => {
                      e.preventDefault();
                      applyCaption();
                      editor.commands.focus();
                    }}
                  >
                    <input
                      value={captionValue}
                      placeholder="Caption"
                      onChange={(e) => setCaptionValue(e.target.value)}
                      onBlur={applyCaption}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setCaptionValue(imageSel.alt);
                          editor.commands.focus();
                        }
                      }}
                    />
                  </form>
                  <span className="bubble-sep" />
                  <button
                    title="Comment on this image (⌘⇧M)"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commentOnSelection();
                    }}
                  >
                    Comment
                  </button>
                  <ThumbsUpButton onClick={() => commentOnSelection(THUMBS_UP)} />
                </>
              ) : locked ? (
                <>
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
                </>
              ) : linkMode ? (
                <form
                  className="bubble-link"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const url = linkValue.trim();
                    if (url)
                      editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
                    else editor.chain().focus().extendMarkRange("link").unsetLink().run();
                    setLinkMode(false);
                  }}
                >
                  <input
                    autoFocus
                    value={linkValue}
                    placeholder="Paste a link"
                    onChange={(e) => setLinkValue(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && setLinkMode(false)}
                  />
                </form>
              ) : (
                <>
                  {kind && (
                    <span className="bubble-kind">
                      <button
                        title="Turn into"
                        className={kindMenu ? "on" : ""}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setKindMenu((m) => !m);
                        }}
                      >
                        {kindTitle} ▾
                      </button>
                      {kindMenu && (
                        <div className="slash-menu bubble-kinds">
                          {KINDS.map((k) => {
                            const on = JSON.stringify(k.target) === kind;
                            return (
                              <button
                                key={k.title}
                                className={`slash-item${on ? " on" : ""}`}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  setKindMenu(false);
                                  editor.commands.command(({ state, dispatch }) =>
                                    turnIntoAll(k.target)(state, dispatch),
                                  );
                                }}
                              >
                                <span>{(on ? "✓ " : "") + k.title}</span>
                                <span className="slash-hint">{k.digit ? `⌘⌥${k.digit}` : ""}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </span>
                  )}
                  {kind && <span className="bubble-sep" />}
                  <button
                    title="Bold (⌘B)"
                    className={editor.isActive("bold") ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      editor.chain().focus().toggleBold().run();
                    }}
                  >
                    <b>B</b>
                  </button>
                  <button
                    title="Italic (⌘I)"
                    className={editor.isActive("italic") ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      editor.chain().focus().toggleItalic().run();
                    }}
                  >
                    <i>I</i>
                  </button>
                  <button
                    title="Strikethrough"
                    className={editor.isActive("strike") ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      editor.chain().focus().toggleStrike().run();
                    }}
                  >
                    <s>S</s>
                  </button>
                  <button
                    title="Code (⌘E)"
                    className={editor.isActive("code") ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      editor.chain().focus().toggleCode().run();
                    }}
                  >
                    {"</>"}
                  </button>
                  <button
                    title="Link"
                    className={editor.isActive("link") ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setLinkValue(String(editor.getAttributes("link").href ?? ""));
                      setLinkMode(true);
                    }}
                  >
                    Link
                  </button>
                  <span className="bubble-sep" />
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
                </>
              )}
            </div>
          </BubbleMenu>
        )}
        <EditorContent editor={editor} />
      </div>
      <div className={`margin-col${narrow ? " narrow" : ""}`} ref={marginRef}>
        {review?.proposals.map((p) => {
          const open = active === p.id;
          const activate = () => {
            setActive(p.id);
            setComposing(null);
          };
          return (
            <div
              key={p.id}
              className={`card-slot${open ? " open" : ""}`}
              data-card
              data-key={p.id}
              data-active={open ? "1" : "0"}
            >
              {narrow && !open ? (
                <ProposalMarker p={p} onOpen={activate} />
              ) : (
                <ProposalCard
                  p={p}
                  active={open}
                  modes={review.modes}
                  listening={props.listening}
                  spellOut={spelledOut.has(p.id)}
                  onActivate={activate}
                  onError={props.onError}
                />
              )}
            </div>
          );
        })}
        <MarginCards
          threads={[...detached, ...located]}
          narrow={narrow}
          active={active}
          listening={props.listening}
          composing={composing !== null}
          onActivate={(id) => {
            setActive(id);
            setComposing(null);
          }}
          onChanged={props.onThreadsChanged}
          onCancelNew={() => setComposing(null)}
          onError={props.onError}
          onSubmitNew={async (body) => {
            if (!composing) return;
            const t = await postComment(composing.anchor, body);
            setComposing(null);
            setActive(t.id);
          }}
        />
      </div>
    </div>
  );
});
