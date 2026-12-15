import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  Commit,
  FileInfo,
  PangramResult,
  Snapshot,
  SyncLink,
  SyncTarget,
  Thread,
} from "../shared/types";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { FindBar, type FindRequest, type FindStatus } from "./components/FindBar";
import { Palette, type PaletteItem } from "./components/Palette";
import { RawEditor, type RawHandle } from "./components/RawEditor";
import { WordCount } from "./components/WordCount";
import {
  ClaudePill,
  HistoryPanel,
  PangramPanel,
  SyncDialog,
  SyncPanel,
  verdictClass,
  type PangramFile,
  type SyncPreview,
} from "./components/Panels";
import { ago } from "./components/Threads";
import { changeCount, DiffView, type DiffHandle } from "./diff/DiffView";
import { diffDocs } from "./diff/engine";
import {
  EditorView,
  type EditorHandle,
  type ExternalChange,
  type SaveState,
} from "./editor/EditorView";
import {
  docSections,
  headingSections,
  plainText,
  sectionAround,
  sectionPlainRange,
} from "./editor/plaintext";
import { api, onConnection, onServerEvent } from "./lib/api";
import { commitLabel, commitTitles } from "./lib/commits";
import { wordsChanged } from "./lib/words";
import {
  fileRef,
  findSection,
  markdownSections,
  parseOtherRef,
  renamedSection,
  sectionKey,
  sectionProblem,
  sliceSection,
  type Section,
} from "./markdown/sections";

type Mode = "edit" | "inline" | "split" | "raw";
type Toast = {
  id: number;
  text: string;
  kind?: "error";
  actions?: { label: string; run: () => void }[];
};
type History = {
  snapshots: Snapshot[];
  commits: Commit[];
  dirty: boolean;
  beforeLastExternal: string | null;
  beforeClaudeRound: string | null;
};

const CLAUDE_ROUND_LABEL = "before Claude's latest edits";
type FileEntry = { path: string; display: string; dirty?: boolean; at?: string };
// What the diff compares against. `section` is set when the open file's side
// shows one section of it (compared with another section, of this file or
// another), and names that section's heading.
type Baseline = { ref: string; label: string; section?: string };
type Picker = { items: PaletteItem[]; placeholder: string };
const baseName = (p: string) => p.split("/").pop() ?? p;

// The ⌘P list's entries (also the "Compare with another file" list), each
// file once, leaving out `skip`.
function fileEntries(list: FileEntry[], skip: string | null, pick: (f: FileEntry) => void) {
  const seen = new Set<string>(skip ? [skip] : []);
  const out: PaletteItem[] = [];
  for (const f of list) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    out.push({
      id: f.path,
      label: baseName(f.display),
      detail: f.display,
      hint: f.dirty ? "modified" : f.at ? ago(f.at) : undefined,
      run: () => pick(f),
    });
  }
  return out;
}

const stored = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
};
const store = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
};

// The URL carries the file, the view and the diff baseline, so reloading
// keeps your place and Back returns to the previous view.
const VIEW_OF: Record<Mode, string> = {
  edit: "edit",
  inline: "changes",
  split: "side-by-side",
  raw: "markdown",
};
const MODE_OF: Record<string, Mode> = {
  edit: "edit",
  changes: "inline",
  "side-by-side": "split",
  markdown: "raw",
};

type UrlState = { path: string | null; mode: Mode; base: Baseline | null };

function readUrl(): UrlState {
  const q = new URLSearchParams(location.search);
  const mode = MODE_OF[q.get("view") ?? "edit"] ?? "edit";
  const ref = q.get("base");
  const diff = mode === "inline" || mode === "split";
  // A section of the open file is only shown against another document.
  const section = ref && parseOtherRef(ref) ? (q.get("section") ?? undefined) : undefined;
  return {
    path: q.get("path"),
    mode,
    base: diff && ref ? { ref, label: q.get("label") ?? "the baseline", section } : null,
  };
}

function urlFor(s: UrlState): string {
  if (!s.path) return "/";
  const parts = [`path=${encodeURIComponent(s.path).replace(/%2F/g, "/")}`];
  if (s.mode !== "edit") parts.push(`view=${VIEW_OF[s.mode]}`);
  if (s.base && (s.mode === "inline" || s.mode === "split")) {
    parts.push(
      `base=${encodeURIComponent(s.base.ref)}`,
      `label=${encodeURIComponent(s.base.label)}`,
    );
    if (s.base.section) parts.push(`section=${encodeURIComponent(s.base.section)}`);
  }
  return `/?${parts.join("&")}`;
}

let toastId = 0;

// Pangram auto re-check: wait for the text to settle, then re-check if at
// least this many words changed since the last check, at most once per
// AUTO_MIN_INTERVAL_MS (the server enforces the same floor), and only in a
// tab that's visible.
const AUTO_DELAY_MS = 6000;
const AUTO_WORDS = 8;
const AUTO_MIN_INTERVAL_MS = 30_000;

export function App() {
  const initialUrl = useMemo(readUrl, []);
  const [path, setPath] = useState<string | null>(initialUrl.path);
  const [file, setFile] = useState<FileInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(initialUrl.mode);
  const [saveState, setSaveState] = useState<{ s: SaveState; detail?: string }>({ s: "saved" });
  const [threads, setThreads] = useState<Thread[]>([]);
  const [watch, setWatch] = useState<{ all: boolean; files: string[] }>({ all: false, files: [] });
  const [online, setOnline] = useState(true);
  const [showResolved, setShowResolved] = useState(false);
  const [pangram, setPangram] = useState<PangramFile | null>(null);
  const [pangramStale, setPangramStale] = useState(false);
  const [pangramBusy, setPangramBusy] = useState(false);
  const [highlights, setHighlights] = useState<boolean>(stored("editor.highlights", false));
  const [sidebar, setSidebar] = useState(false);
  const [panel, setPanel] = useState<null | "pangram" | "sync" | "history">(null);
  const [palette, setPalette] = useState<null | "commands" | "files" | Picker>(null);
  const [files, setFiles] = useState<{ recent: FileEntry[]; repo: FileEntry[] }>({
    recent: [],
    repo: [],
  });
  const [history, setHistory] = useState<History | null>(null);
  const titles = useMemo(() => commitTitles(history?.commits ?? []), [history?.commits]);
  const [baseline, setBaseline] = useState<Baseline | null>(initialUrl.base);
  const [baselineText, setBaselineText] = useState<string | null>(null);
  // Another file as the baseline: why it couldn't be read, the absolute path
  // it was read from (to catch its edits), and a tick that re-reads it.
  const [baselineProblem, setBaselineProblem] = useState<string | null>(null);
  const baselineSource = useRef<string | null>(null);
  const [baseTick, setBaseTick] = useState(0);
  const [currentText, setCurrentText] = useState("");
  const [links, setLinks] = useState<SyncLink[]>([]);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [syncPreview, setSyncPreview] = useState<SyncPreview | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [outline, setOutline] = useState<{ text: string; level: number; pos: number }[]>([]);
  // The open file's editor, for the word count.
  const [liveEditor, setLiveEditor] = useState<Editor | null>(null);
  const [rawText, setRawText] = useState("");
  const handle = useRef<EditorHandle>(null);
  const diffHandle = useRef<DiffHandle>(null);
  const rawHandle = useRef<RawHandle>(null);
  // ⌘F: the query and step count go to whichever view is showing, which reports
  // back its match count (components/FindBar.tsx).
  const [find, setFind] = useState<FindRequest | null>(null);
  const [findStatus, setFindStatus] = useState<FindStatus>({ count: 0, current: -1 });
  const [findFocus, setFindFocus] = useState(0);
  const lastQuery = useRef("");
  const rawTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Raw markdown typed but not yet saved (the 500ms debounce below).
  const rawPending = useRef<string | null>(null);
  const diffScroll = useRef<HTMLDivElement>(null);

  const toast = useCallback((t: Omit<Toast, "id">, ms = 9000) => {
    const id = ++toastId;
    setToasts((ts) => [...ts, { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), ms);
  }, []);
  const fail = useCallback(
    (e: unknown) =>
      toast({ text: e instanceof Error ? e.message : String(e), kind: "error" }, 12000),
    [toast],
  );

  // ---- Loading -------------------------------------------------------------
  const refreshThreads = useCallback(
    async (p = file?.path) => {
      if (!p) return;
      const r = await api<{ threads: Thread[] }>(`/api/threads?path=${encodeURIComponent(p)}`);
      setThreads(r.threads);
    },
    [file?.path],
  );

  const refreshHistory = useCallback(
    async (p = file?.path) => {
      if (!p) return null;
      const h = await api<History>(`/api/history?path=${encodeURIComponent(p)}`);
      setHistory(h);
      return h;
    },
    [file?.path],
  );

  // State -> URL. Changes you make push a history entry; state restored
  // from the URL (first load, Back/Forward) only replaces it.
  const fromUrl = useRef(true);
  useEffect(() => {
    const next = urlFor({ path, mode, base: baseline });
    const here = location.pathname + location.search;
    if (next !== here) {
      if (fromUrl.current) window.history.replaceState(null, "", next);
      else window.history.pushState(null, "", next);
    }
    fromUrl.current = false;
  }, [path, mode, baseline?.ref, baseline?.section]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onPop = () => {
      const s = readUrl();
      fromUrl.current = true;
      setPath(s.path);
      setMode(s.mode);
      setBaseline(s.base);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    // The compare pickers fetch their own list (with the files beside this one).
    if (typeof palette === "object" && palette) return;
    void api<{ recent: FileEntry[]; repo: FileEntry[] }>("/api/files")
      .then(setFiles)
      .catch(() => {});
  }, [path, palette]);

  useEffect(() => {
    if (!path) {
      setFile(null);
      document.title = "Kairos editor";
      return;
    }
    let cancelled = false;
    setLoadError(null);
    (async () => {
      try {
        const info = await api<FileInfo>(`/api/file?path=${encodeURIComponent(path)}`);
        if (cancelled) return;
        setFile(info);
        setCurrentText(info.text);
        setRawText(info.text);
        document.title = `${info.display.split("/").pop()} · Kairos editor`;
        const [t, pg, l] = await Promise.all([
          api<{ threads: Thread[] }>(`/api/threads?path=${encodeURIComponent(info.path)}`),
          api<PangramFile>(`/api/pangram?path=${encodeURIComponent(info.path)}`),
          api<{ links: SyncLink[] }>(`/api/sync?path=${encodeURIComponent(info.path)}`),
        ]);
        if (cancelled) return;
        setThreads(t.threads);
        setPangram(pg);
        setLinks(l.links);
        void refreshHistory(info.path);
      } catch (e) {
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  const openPath = useCallback(
    (p: string) => {
      void handle.current?.flush();
      setMode("edit");
      setBaseline(null);
      setPath(p || null);
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // ---- Server events -------------------------------------------------------
  // On reconnect (server restarted), refresh what the server holds. The
  // editor itself re-syncs the file's text (see EditorView).
  const reconnectRef = useRef<{ wasUp: boolean | null }>({ wasUp: null });
  useEffect(
    () =>
      onConnection((up) => {
        setOnline(up);
        const r = reconnectRef.current;
        if (r.wasUp === false && up) {
          void refreshThreads();
          void refreshHistory();
        }
        r.wasUp = up;
      }),
    [refreshThreads, refreshHistory],
  );
  useEffect(
    () =>
      onServerEvent((ev) => {
        if (ev.type === "claude") setWatch({ all: ev.all, files: ev.files });
        if (ev.type === "threads" && ev.path === file?.path) {
          setThreads((prev) => {
            // Announce new Claude replies, since the thread may be off screen.
            for (const t of ev.threads) {
              const before = prev.find((p) => p.id === t.id);
              const last = t.messages[t.messages.length - 1];
              if (
                before &&
                last?.author === "claude" &&
                before.messages.length < t.messages.length
              ) {
                const body = last.body.length > 90 ? `${last.body.slice(0, 90)}...` : last.body;
                setTimeout(() => toast({ text: `Claude replied: ${body}` }, 10000), 0);
              }
            }
            return ev.threads;
          });
        }
        if (ev.type === "history" && ev.path === file?.path) void refreshHistory(ev.path);
        if (ev.type === "file" && ev.path === file?.path) setCurrentText(ev.text);
        if (ev.type === "file" && ev.path === baselineSource.current) setBaseTick((t) => t + 1);
        if (ev.type === "pangram" && ev.path === file?.path) setPangram(ev.file);
      }),
    [file?.path, refreshHistory, toast],
  );

  // ---- Diff baseline -------------------------------------------------------
  const defaultBaseline = useCallback(
    (h: History | null): { ref: string; label: string } | null => {
      if (!h) return null;
      if (h.commits.length && h.dirty)
        return { ref: `git:${h.commits[0].hash}|${h.commits[0].path}`, label: "the last commit" };
      if (h.commits.length > 1)
        return {
          ref: `git:${h.commits[1].hash}|${h.commits[1].path}`,
          label: commitLabel(h.commits[1], commitTitles(h.commits)),
        };
      const oldest = h.snapshots[h.snapshots.length - 1];
      return oldest ? { ref: `snap:${oldest.id}`, label: "when you first opened it" } : null;
    },
    [],
  );

  const other = baseline ? parseOtherRef(baseline.ref) : null;
  const fetchedRef = useRef<string | null>(null);
  const fetchedOther = useRef(false);
  useEffect(() => {
    // Another section of the open file is cut from its current text below.
    if (!file || !baseline || other?.kind === "section") {
      setBaselineText(null);
      setBaselineProblem(null);
      fetchedRef.current = null;
      baselineSource.current = null;
      return;
    }
    // Going to or from another file shows "Loading..." rather than the
    // previous baseline's diff under the new name (with Undo, against the
    // wrong text). Versions keep the old diff up until the new one arrives,
    // so ←/→ steps don't flash or lose the scroll position.
    const key = `${file.path}\n${baseline.ref}`;
    if (fetchedRef.current !== key) {
      fetchedRef.current = key;
      if (other || fetchedOther.current) setBaselineText(null);
      fetchedOther.current = Boolean(other);
      setBaselineProblem(null);
      baselineSource.current = null;
    }
    let cancelled = false;
    void api<{ text: string; source?: string }>(
      `/api/version?path=${encodeURIComponent(file.path)}&ref=${encodeURIComponent(baseline.ref)}`,
    )
      .then((r) => {
        if (cancelled) return;
        baselineSource.current = r.source ?? null;
        setBaselineProblem(null);
        setBaselineText(r.text);
      })
      .catch((e) => {
        if (cancelled) return;
        if (other) setBaselineProblem(e instanceof Error ? e.message : String(e));
        else {
          fail(e);
          setBaselineText("");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [file?.path, baseline?.ref, baseTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another file can change at any time (Claude editing it, say), so it's read
  // again on entering a diff view, when this window comes back into focus, and
  // when the server reports an edit to it (only for files open in some tab).
  const inDiff = mode === "inline" || mode === "split";
  const wasInDiff = useRef(inDiff);
  useEffect(() => {
    const entering = inDiff && !wasInDiff.current;
    wasInDiff.current = inDiff;
    if (other?.kind !== "file" || !inDiff) return;
    const again = () => document.visibilityState === "visible" && setBaseTick((t) => t + 1);
    if (entering) again();
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [baseline?.ref, inDiff]); // eslint-disable-line react-hooks/exhaustive-deps

  // The open file's text as of the last render, for following renamed headings.
  const lastText = useRef(currentText);
  // The two texts the diff shows, or why it can't show them.
  const diffSides = useMemo((): { old: string; new: string } | { problem: string } | null => {
    if (!baseline || !inDiff) return null;
    if (baselineProblem) return { problem: baselineProblem };
    let old = baselineText;
    // A heading renamed since the last text is followed (see below).
    const slice = (name: string) => {
      const r = sliceSection(currentText, name);
      const renamed = r.ok ? null : renamedSection(lastText.current, currentText, name);
      return renamed ? sliceSection(currentText, renamed) : r;
    };
    if (other?.kind === "section") {
      const s = slice(other.heading);
      if (!s.ok) return { problem: sectionProblem(other.heading, s.reason) };
      old = s.text;
    }
    if (old === null) return null;
    if (!baseline.section) return { old, new: currentText };
    const mine = slice(baseline.section);
    if (!mine.ok) return { problem: sectionProblem(baseline.section, mine.reason) };
    return { old, new: mine.text };
  }, [baseline, baselineText, baselineProblem, currentText, inDiff]); // eslint-disable-line react-hooks/exhaustive-deps

  // A compared heading renamed (in place in the diff, or by Claude) keeps the
  // comparison going: the section in its place takes over the old name
  // (renamedSection). diffSides already follows it for the render that sees
  // the new text, and this makes it the baseline (and the URL).
  useLayoutEffect(() => {
    const before = lastText.current;
    lastText.current = currentText;
    if (!baseline || before === currentText) return;
    const follow = (name?: string) => (name ? renamedSection(before, currentText, name) : null);
    const section = follow(baseline.section);
    const heading = follow(other?.kind === "section" ? other.heading : undefined);
    if (!section && !heading) return;
    fromUrl.current = true;
    setBaseline({
      ...baseline,
      ...(heading ? { ref: `section:${heading}`, label: heading } : {}),
      ...(section ? { section } : {}),
    });
  }, [currentText]); // eslint-disable-line react-hooks/exhaustive-deps

  const showDiff = useCallback(
    async (m: "inline" | "split", base?: Baseline) => {
      await handle.current?.flush();
      setCurrentText(handle.current?.text() ?? currentText);
      const b = base ?? baseline ?? defaultBaseline(history ?? (await refreshHistory()));
      if (!b) {
        toast({ text: "Nothing to compare against yet" });
        return;
      }
      setBaseline(b);
      setMode(m);
      setPanel((p) => (p === "history" ? p : null));
    },
    [baseline, currentText, defaultBaseline, history, refreshHistory, toast],
  );

  // Views entered from the URL (reload, Back/Forward) skip showDiff/enterRaw,
  // so bring their text up to date here, and pick a default baseline if the
  // URL didn't name one.
  useEffect(() => {
    const t = handle.current?.editor ? handle.current.text() : null;
    if (mode === "raw" && t !== null) setRawText(t);
    if (mode !== "inline" && mode !== "split") return;
    if (t !== null) setCurrentText(t);
    if (!baseline && history) {
      const b = defaultBaseline(history);
      if (b) {
        fromUrl.current = true;
        setBaseline(b);
      }
    }
  }, [mode, history === null]); // eslint-disable-line react-hooks/exhaustive-deps

  const beforeSnapshot = useCallback(
    async (snapshotId: string): Promise<Snapshot | undefined> => {
      const h = await refreshHistory();
      const list = h?.snapshots ?? [];
      const i = list.findIndex((s) => s.id === snapshotId);
      return i >= 0 ? list[i + 1] : undefined;
    },
    [refreshHistory],
  );

  const onExternal = useCallback(
    (c: ExternalChange) => {
      const who = c.author === "claude" ? "Claude" : "Someone";
      const text = c.conflicts
        ? `${who} edited the file while you typed. Merged, and kept your version of ${c.conflicts} block${c.conflicts === 1 ? "" : "s"} you both changed.`
        : `${who} edited ${c.blocks || "some"} block${c.blocks === 1 ? "" : "s"}${c.merged ? " (merged with your typing)" : ""}.`;
      const actions: Toast["actions"] = [];
      if (c.snapshot) {
        actions.push({
          label: "View changes",
          run: async () => {
            const prev = await beforeSnapshot(c.snapshot!);
            if (prev)
              void showDiff("inline", { ref: `snap:${prev.id}`, label: `before ${who}'s edit` });
          },
        });
        if (!c.merged) {
          actions.push({
            label: "Undo",
            run: async () => {
              const prev = await beforeSnapshot(c.snapshot!);
              if (!prev) return;
              const r = await api<{ text: string }>(
                `/api/version?path=${encodeURIComponent(file!.path)}&ref=snap:${prev.id}`,
              );
              await handle.current?.replaceText(r.text, `Undid ${who}'s edit`).catch(fail);
            },
          });
        }
      }
      toast({ text, actions }, 12000);
    },
    [beforeSnapshot, fail, file, showDiff, toast],
  );

  // ---- Pangram -------------------------------------------------------------
  const excluded = pangram?.excluded ?? [];
  const pangramBusyRef = useRef(false);
  const runPangram = useCallback(
    async (opts: { auto?: boolean } = {}) => {
      const h = handle.current;
      if (!h?.editor || !file || pangramBusyRef.current) return;
      pangramBusyRef.current = true;
      setPangramBusy(true);
      try {
        const text = h.pangramText(excluded);
        const r = await api<
          { result: PangramResult; file: PangramFile } | { throttled: true; retryInMs: number }
        >("/api/pangram", {
          path: file.path,
          text,
          scope: "doc",
          auto: opts.auto === true,
        });
        if ("throttled" in r) {
          // Another check ran moments ago (maybe from another tab): try again
          // once the interval is up.
          setTimeout(() => setDocTick((t) => t + 1), r.retryInMs + 250);
          return;
        }
        setPangram(r.file);
        if (!opts.auto) {
          setHighlights(true);
          store("editor.highlights", true);
          toast(
            { text: `Pangram: ${r.result.verdict}, ${Math.round(r.result.fractionAi * 100)}% AI` },
            5000,
          );
        }
      } catch (e) {
        if (!opts.auto) fail(e);
      } finally {
        pangramBusyRef.current = false;
        setPangramBusy(false);
      }
    },
    [excluded, fail, file, toast],
  );

  // Re-check automatically once the text settles after a substantive change
  // (at least AUTO_WORDS words different from the last check). Only for files
  // that have been checked before, so opening a file never spends a check.
  const [pangramAuto, setPangramAuto] = useState<boolean>(stored("editor.pangramAuto", true));
  const [docTick, setDocTick] = useState(0);
  useEffect(() => {
    if (!pangramAuto || !pangram?.latest || mode !== "edit") return;
    if (document.visibilityState !== "visible") return;
    const since = Date.now() - Date.parse(pangram.latest.checkedAt);
    const delay = Math.max(AUTO_DELAY_MS, AUTO_MIN_INTERVAL_MS - since);
    const t = setTimeout(async () => {
      const ed = handle.current?.editor;
      const latest = pangram.latest;
      if (!ed || !latest || pangramBusyRef.current) return;
      if (document.visibilityState !== "visible") return;
      const text = plainText(ed.state.doc, new Set(excluded.map((e) => e.toLowerCase()))).text;
      if (latest.text !== undefined) {
        if (wordsChanged(latest.text, text) < AUTO_WORDS) return;
      } else if (!pangramStale) {
        return; // checked before the text was stored: re-check only if stale
      }
      void runPangram({ auto: true });
    }, delay);
    return () => clearTimeout(t);
  }, [docTick, pangramAuto, pangram?.latest, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // A tab that comes back into view catches up on changes made while hidden.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") setDocTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const checkSelection = useCallback(
    async (text: string) => {
      if (!file || !text.trim()) return;
      toast({ text: "Checking the selection with Pangram..." }, 3000);
      try {
        const r = await api<{ result: PangramResult }>("/api/pangram", {
          path: file.path,
          text,
          scope: "selection",
        });
        toast(
          {
            text: `Selection (${r.result.words} words): ${r.result.verdict}, ${Math.round(r.result.fractionAi * 100)}% AI${r.result.words < 60 ? ". Short text gives a weak signal." : ""}`,
          },
          12000,
        );
      } catch (e) {
        fail(e);
      }
    },
    [fail, file, toast],
  );

  // ---- Sync ----------------------------------------------------------------
  const linkTarget = async (target: SyncTarget, url: string) => {
    if (!file) return;
    setSyncBusy(target);
    try {
      await api("/api/sync/link", { path: file.path, target, url });
      const l = await api<{ links: SyncLink[] }>(`/api/sync?path=${encodeURIComponent(file.path)}`);
      setLinks(l.links);
    } catch (e) {
      fail(e);
    } finally {
      setSyncBusy(null);
    }
  };

  const previewPush = async (target: SyncTarget) => {
    if (!file) return;
    await handle.current?.flush();
    setSyncBusy(target);
    try {
      setSyncPreview(await api<SyncPreview>("/api/sync/preview", { path: file.path, target }));
    } catch (e) {
      fail(e);
    } finally {
      setSyncBusy(null);
    }
  };

  const doPush = async (force: boolean) => {
    if (!file || !syncPreview) return;
    const target = syncPreview.link.target;
    setSyncBusy(target);
    try {
      const r = await api<{ link: SyncLink }>("/api/sync/push", { path: file.path, target, force });
      setLinks((ls) => ls.map((l) => (l.target === target ? r.link : l)));
      setSyncPreview(null);
      toast({
        text: `Pushed to ${target === "notion" ? "Notion" : "Google Docs"}`,
        actions: [{ label: "Open", run: () => window.open(r.link.url, "_blank") }],
      });
    } catch (e) {
      fail(e);
    } finally {
      setSyncBusy(null);
    }
  };

  // ---- Restore / undo ------------------------------------------------------
  const restore = async (ref: string, label: string) => {
    if (
      !file ||
      !confirm(
        `Replace the file with the version from ${label}? The current version stays in history.`,
      )
    )
      return;
    try {
      const r = await api<{ text: string }>(
        `/api/version?path=${encodeURIComponent(file.path)}&ref=${encodeURIComponent(ref)}`,
      );
      await handle.current?.replaceText(r.text, `Restored ${label}`);
      setCurrentText(r.text);
      toast({ text: `Restored ${label}` });
    } catch (e) {
      fail(e);
    }
  };

  const undoHunk = async (next: string) => {
    try {
      await handle.current?.replaceText(next, "Undid a change");
      setCurrentText(next);
    } catch (e) {
      fail(e);
    }
  };

  // ---- Raw markdown mode ---------------------------------------------------
  const enterRaw = async () => {
    await handle.current?.flush();
    setRawText(handle.current?.text() ?? currentText);
    setMode("raw");
  };
  const onRawChange = (text: string) => {
    setRawText(text);
    clearTimeout(rawTimer.current);
    rawPending.current = text;
    rawTimer.current = setTimeout(() => {
      rawPending.current = null;
      void handle.current?.replaceText(text, "").catch(fail);
    }, 500);
  };
  // Everything typed, in whichever view, onto disk: a block being edited in
  // place in a diff, raw markdown still inside its debounce, then the editor.
  const saveEverything = async () => {
    diffHandle.current?.finishEdit();
    const raw = rawPending.current;
    if (raw !== null) {
      clearTimeout(rawTimer.current);
      rawPending.current = null;
      await handle.current?.replaceText(raw, "");
    }
    await handle.current?.flush();
  };

  // ---- Outline -------------------------------------------------------------
  const onDocChange = useCallback((ed: Editor) => {
    setDocTick((t) => t + 1);
    setLiveEditor(ed);
    const out: { text: string; level: number; pos: number }[] = [];
    ed.state.doc.forEach((n, pos) => {
      if (n.type.name === "heading")
        out.push({ text: n.textContent, level: Number(n.attrs.level), pos });
    });
    setOutline((prev) => (JSON.stringify(prev) === JSON.stringify(out) ? prev : out));
  }, []);

  // Popovers (Pangram, Sync) close on a click anywhere outside them. The
  // history drawer is a side panel and stays until closed.
  useEffect(() => {
    if (panel !== "pangram" && panel !== "sync") return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".pop-anchor.open")) setPanel(null);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [panel]);

  // ---- Keyboard ------------------------------------------------------------
  // Comments work in the diff views too (Jesse, 2026-10-12).
  const commentOnSelection = () =>
    mode === "inline" || mode === "split"
      ? diffHandle.current?.commentOnSelection()
      : handle.current?.commentOnSelection();

  // ⌘⇧O: asks the session watching this file how the doc is looking overall.
  // The answer comes in that session's chat, not in a thread, so the toast
  // says where to look. Saved first, so Claude reads what's on screen.
  const askOverall = async () => {
    if (!file) return;
    try {
      await saveEverything();
      const r = await api<{ delivered: boolean }>("/api/ask", { path: file.path });
      if (r.delivered)
        toast({ text: "Asked Claude how the doc is looking. It answers in its chat." }, 5000);
      else toast({ text: "No Claude session is watching this file, so there's nobody to ask" });
    } catch (e) {
      fail(e);
    }
  };

  const cycleDiff = useCallback(() => {
    if (mode === "edit" || mode === "raw") void showDiff("inline");
    else if (mode === "inline") setMode("split");
    else setMode("edit");
  }, [mode, showDiff]);

  // ⌘⇧C: the diff of Claude's latest round of edits, in the diff view you're
  // in (inline otherwise). Pressed again on that diff, it goes back to editing.
  const claudeChanges = async () => {
    const id = (await refreshHistory())?.beforeClaudeRound;
    const inDiff = mode === "inline" || mode === "split";
    if (inDiff && id && baseline?.ref === `snap:${id}`) setMode("edit");
    else if (!id) toast({ text: "Claude hasn't edited this file yet" });
    else
      void showDiff(mode === "split" ? "split" : "inline", {
        ref: `snap:${id}`,
        label: CLAUDE_ROUND_LABEL,
      });
  };

  const jumpChange = (dir: 1 | -1) => {
    const root = diffScroll.current;
    if (!root) return;
    const rows = [...root.querySelectorAll<HTMLElement>("[data-change]")];
    const top = root.getBoundingClientRect().top + 80;
    const target =
      dir === 1
        ? rows.find((r) => r.getBoundingClientRect().top > top + 4)
        : [...rows].reverse().find((r) => r.getBoundingClientRect().top < top - 4);
    target?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  // ←/→ in the diff views step the baseline one commit older or newer, or one
  // local version when the baseline is a local version. Steps replace the URL
  // instead of pushing it, so Back doesn't walk through every step.
  const stepBaseline = (dir: 1 | -1) => {
    if (!history || !baseline) return;
    if (other) {
      toast({ text: "← and → step through versions of this file" }, 2500);
      return;
    }
    const onSnap = baseline.ref.startsWith("snap:");
    const list = onSnap
      ? history.snapshots.map((s) => ({
          ref: `snap:${s.id}`,
          label: `${s.label ?? s.author} (${ago(s.ts)})`,
        }))
      : history.commits.map((c, i) => ({
          ref: `git:${c.hash}|${c.path}`,
          label: i === 0 ? "the last commit" : commitLabel(c, titles),
        }));
    if (!list.length) return;
    const i = list.findIndex((b) => b.ref === baseline.ref);
    const next = i < 0 ? list[0] : list[i + dir];
    if (!next) {
      const kind = onSnap ? "local version" : "commit";
      toast({ text: `Already at the ${dir === 1 ? "oldest" : "newest"} ${kind}` }, 2500);
      return;
    }
    fromUrl.current = true;
    setBaseline(next);
  };

  // ⌘F starts from the selected text when there is a short one-line selection,
  // and otherwise from the last query, selected so typing replaces it.
  const openFind = () => {
    const el = document.activeElement;
    const sel =
      mode === "edit"
        ? (handle.current?.selectionText() ?? "")
        : el instanceof HTMLTextAreaElement
          ? el.value.slice(el.selectionStart, el.selectionEnd)
          : (window.getSelection()?.toString() ?? "");
    const pick = sel.trim() && !sel.includes("\n") && sel.length <= 200 ? sel : null;
    setFind((f) => ({
      query: pick ?? f?.query ?? lastQuery.current,
      nav: f?.nav ?? { n: 0, dir: 1 },
    }));
    setFindFocus((t) => t + 1);
  };
  const stepFind = (dir: 1 | -1) =>
    setFind((f) => (f ? { ...f, nav: { n: f.nav.n + 1, dir } } : f));
  // Closing leaves the current match selected, as Chrome does.
  const closeFind = () => {
    if (mode === "edit") handle.current?.endFind();
    else if (mode === "raw") rawHandle.current?.endFind();
    if (find) lastQuery.current = find.query;
    setFind(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const target = e.target instanceof Element ? e.target : null;
      const typing = target?.closest("input, textarea, [contenteditable=true]");
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette("commands");
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f" && file) {
        e.preventDefault();
        openFind();
      } else if (mod && e.key.toLowerCase() === "g" && find) {
        e.preventDefault();
        stepFind(e.shiftKey ? -1 : 1);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void runPangram();
      } else if (mod && e.key.toLowerCase() === "p" && !e.shiftKey) {
        e.preventDefault();
        setPalette("files");
      } else if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handle.current?.flush();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        cycleDiff();
      } else if (mod && e.shiftKey && e.code === "KeyC" && file) {
        e.preventDefault();
        void claudeChanges();
      } else if (mod && e.shiftKey && e.code === "KeyO" && file) {
        e.preventDefault();
        void askOverall();
      } else if (mod && (e.shiftKey || e.altKey) && e.code === "KeyM") {
        e.preventDefault();
        commentOnSelection();
      } else if (mod && e.key === "\\") {
        e.preventDefault();
        setSidebar((s) => !s);
      } else if (mod && e.key === "/") {
        e.preventDefault();
        if (mode === "raw") setMode("edit");
        else void enterRaw();
      } else if (!typing && (mode === "inline" || mode === "split")) {
        const root = diffScroll.current;
        if (e.key === "Escape") setMode("edit");
        else if (e.key === "j") root?.scrollBy({ top: 60 });
        else if (e.key === "k") root?.scrollBy({ top: -60 });
        else if (e.key === "d") root?.scrollBy({ top: root.clientHeight / 2, behavior: "smooth" });
        else if (e.key === "u") root?.scrollBy({ top: -root.clientHeight / 2, behavior: "smooth" });
        else if (e.key === "n") jumpChange(1);
        else if (e.key === "N" || e.key === "p") jumpChange(-1);
        else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !mod && !e.altKey) {
          // Also when the baseline <select> has focus, which would otherwise
          // take the arrow itself.
          e.preventDefault();
          stepBaseline(e.key === "ArrowLeft" ? 1 : -1);
        }
      } else if (e.key === "Escape") setPanel(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }); // re-bound every render so handlers see current state

  // ---- Comparing with another file or section -----------------------------
  // The diff view to compare in: the one showing, else side by side.
  const compareIn = (): "inline" | "split" => (mode === "inline" ? "inline" : "split");

  // "Compare with another file...": the ⌘P list, led by the files in the open
  // file's folder. With `section`, a section of the chosen file instead,
  // compared with `mine` (or the cursor's section).
  const pickFile = async (section: boolean, mine?: Section) => {
    if (!file) return;
    try {
      const r = await api<{ recent: FileEntry[]; repo: FileEntry[]; near?: FileEntry[] }>(
        `/api/files?near=${encodeURIComponent(file.path)}`,
      );
      const list = [...(r.near ?? []), ...r.recent, ...r.repo];
      setPalette({
        placeholder: section ? "Compare with a section of which file?" : "Compare with which file?",
        items: fileEntries(list, file.path, (f) =>
          section
            ? void pickOtherSection(f, mine)
            : void showDiff(compareIn(), { ref: fileRef(f.path), label: baseName(f.display) }),
        ),
      });
    } catch (e) {
      fail(e);
    }
  };

  // The open file's side of a section comparison: the section already shown,
  // else the one the cursor is in (at `level`, when given). A string says why
  // there's none.
  const mySection = (level?: number): Section | string => {
    const ed = handle.current?.editor;
    if (!ed) return "The file isn't loaded yet";
    const doc = ed.state.doc;
    const secs = docSections(doc);
    const shown = inDiff && baseline?.section ? findSection(secs, baseline.section) : null;
    const s = shown?.ok ? shown.section : sectionAround(doc, ed.state.selection.from, level);
    if (!s) return "Put the cursor in the section to compare (under its heading), then try again";
    if (!s.text) return "This section's heading is empty, so it can't be compared";
    return findSection(secs, s.text).ok ? s : sectionProblem(s.text, "ambiguous");
  };

  // Names two headings share can't be resolved, so they aren't offered.
  const uniqueSections = (secs: Section[]) => {
    const n = new Map<string, number>();
    for (const s of secs) n.set(sectionKey(s.text), (n.get(sectionKey(s.text)) ?? 0) + 1);
    return secs.filter((s) => s.text && n.get(sectionKey(s.text)) === 1);
  };

  // "Compare this section with...": the other sections of this file, at any
  // level. The open file's side is `mine`, else the cursor's section at that
  // level, so with the cursor anywhere in one "## <name>" email of a doc
  // holding two, picking the other email's heading compares the two. When the
  // cursor isn't in a section to compare (it starts at the top of the file,
  // and a diff view shows no cursor), the open file's side is picked first.
  const pickSection = (mine?: Section) => {
    const ed = handle.current?.editor;
    if (!ed) return;
    const secs = uniqueSections(docSections(ed.state.doc));
    const items: PaletteItem[] = [];
    for (const s of secs) {
      const m = mine ?? mySection(s.level);
      if (typeof m === "string") continue;
      // Not the section itself, or one holding the other (the file's title).
      const inside = (a: Section, b: Section) => b.from <= a.from && a.to <= b.to;
      if (inside(m, s) || inside(s, m)) continue;
      items.push({
        id: `s-${s.from}`,
        label: s.text,
        detail: `${m.text} compared with ${s.text}`,
        run: () =>
          void showDiff(compareIn(), { ref: `section:${s.text}`, label: s.text, section: m.text }),
      });
    }
    if (!items.length && !mine) {
      if (secs.length < 2) return toast({ text: "This file has no other section to compare with" });
      return setPalette({
        placeholder: "Which section of this file?",
        items: secs.map((s) => ({ id: `m-${s.from}`, label: s.text, run: () => pickSection(s) })),
      });
    }
    items.push({
      id: "other-file",
      label: "A section of another file...",
      run: () => void pickFile(true, mine),
    });
    setPalette({
      items,
      placeholder: mine
        ? `Compare ${mine.text} with which section?`
        : "Compare with which section?",
    });
  };

  const pickOtherSection = async (f: FileEntry, chosen?: Section) => {
    if (!file) return;
    const mine = chosen ?? mySection();
    if (typeof mine === "string") return toast({ text: mine });
    try {
      const r = await api<{ text: string }>(
        `/api/version?path=${encodeURIComponent(file.path)}&ref=${encodeURIComponent(fileRef(f.path))}`,
      );
      const name = baseName(f.display);
      const items = uniqueSections(markdownSections(r.text)).map((s) => ({
        id: `s-${s.from}`,
        label: s.text,
        detail: `${mine.text} compared with ${s.text} (${name})`,
        run: () =>
          void showDiff(compareIn(), {
            ref: fileRef(f.path, s.text),
            label: `${s.text} (${name})`,
            section: mine.text,
          }),
      }));
      if (!items.length) return toast({ text: `${name} has no headings to compare with` });
      setPalette({ items, placeholder: `Compare ${mine.text} with which section of ${name}?` });
    } catch (e) {
      fail(e);
    }
  };

  // ---- Palette contents ----------------------------------------------------
  const commandItems: PaletteItem[] = useMemo(() => {
    const items: PaletteItem[] = [
      { id: "open", label: "Open file...", hint: "⌘P", run: () => setPalette("files") },
      { id: "edit", label: "Edit mode", run: () => setMode("edit") },
      {
        id: "inline",
        label: "Show changes (inline)",
        hint: "⌘⇧D",
        run: () => void showDiff("inline"),
      },
      { id: "split", label: "Show changes (side by side)", run: () => void showDiff("split") },
      { id: "cmp-file", label: "Compare with another file...", run: () => void pickFile(false) },
      {
        id: "cmp-section",
        label: "Compare this section with another section...",
        run: () => pickSection(),
      },
      { id: "raw", label: "Edit raw markdown", hint: "⌘/", run: () => void enterRaw() },
      { id: "history", label: "Show history", run: () => setPanel("history") },
      {
        id: "pg",
        label: "Pangram: check document",
        hint: "⌘⇧P",
        run: () => void runPangram(),
      },
      {
        id: "pgh",
        label: highlights ? "Pangram: hide highlights" : "Pangram: show highlights",
        run: () => setHighlights((h) => (store("editor.highlights", !h), !h)),
      },
      {
        id: "comment",
        label: "Comment on selection",
        hint: "⌘⇧M",
        run: () => commentOnSelection(),
      },
      {
        id: "ask-overall",
        label: "Ask Claude how the doc is looking overall",
        hint: "⌘⇧O",
        run: () => void askOverall(),
      },
      {
        id: "resolved",
        label: showResolved ? "Hide resolved comments" : "Show resolved comments",
        run: () => setShowResolved((s) => !s),
      },
      {
        id: "sidebar",
        label: "Toggle sidebar",
        hint: "⌘\\",
        run: () => setSidebar((s) => !s),
      },
      { id: "sync", label: "Sync settings", run: () => setPanel("sync") },
    ];
    if (links.some((l) => l.target === "notion"))
      items.push({ id: "push-n", label: "Push to Notion", run: () => void previewPush("notion") });
    if (links.some((l) => l.target === "gdoc"))
      items.push({
        id: "push-g",
        label: "Push to Google Doc",
        run: () => void previewPush("gdoc"),
      });
    if (history?.beforeClaudeRound) {
      items.push({
        id: "diff-claude-round",
        label: "Changes since before Claude's latest edits",
        hint: "⌘⇧C",
        run: () =>
          void showDiff("inline", {
            ref: `snap:${history.beforeClaudeRound}`,
            label: CLAUDE_ROUND_LABEL,
          }),
      });
    }
    if (history?.beforeLastExternal && history.beforeLastExternal !== history.beforeClaudeRound) {
      items.push({
        id: "diff-claude",
        label: "Changes since before Claude's last edit",
        run: () =>
          void showDiff("inline", {
            ref: `snap:${history.beforeLastExternal}`,
            label: "before Claude's last edit",
          }),
      });
    }
    if (history?.commits.length) {
      items.push({
        id: "diff-head",
        label: "Changes since the last commit",
        run: () =>
          void showDiff("inline", {
            ref: `git:${history.commits[0].hash}|${history.commits[0].path}`,
            label: "the last commit",
          }),
      });
      for (const c of history.commits.slice(0, 15)) {
        items.push({
          id: `c-${c.hash}`,
          label: `Changes since ${commitLabel(c, titles)}`,
          detail: c.when,
          run: () =>
            void showDiff("inline", {
              ref: `git:${c.hash}|${c.path}`,
              label: commitLabel(c, titles),
            }),
        });
      }
    }
    return items;
  }, [highlights, history, links, mode, runPangram, showDiff, showResolved, file, baseline]); // eslint-disable-line react-hooks/exhaustive-deps

  const fileItems: PaletteItem[] = useMemo(
    () => fileEntries([...files.recent, ...files.repo], null, (f) => openPath(f.path)),
    [files, openPath],
  );

  // ---- Render --------------------------------------------------------------
  // Whether a session watches the open file: one that opened another file doesn't count.
  const listening = watch.all || (!!file && watch.files.includes(file.path));
  const openThreads = threads.filter((t) => t.state !== "resolved").length;
  const counts = useMemo(
    () =>
      diffSides && "old" in diffSides && inDiff
        ? changeCount(diffDocs(diffSides.old, diffSides.new).rows)
        : null,
    [diffSides, inDiff],
  );
  const headings = useMemo(
    () => (handle.current?.editor ? headingSections(handle.current.editor.state.doc) : []),
    [outline],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  const latest = pangram?.latest;
  // The top bar only speaks up when saving is broken. Saved / Saving / Unsaved took space
  // for no information (Jesse, 2026-10-10).
  const saveProblem = !online
    ? "Offline"
    : saveState.s === "error"
      ? `Save failed: ${saveState.detail ?? ""}`
      : null;

  return (
    <div className={`app${sidebar ? "" : " no-sidebar"}`}>
      {sidebar && (
        <aside className="sidebar">
          <div className="side-brand" onClick={() => openPath("")}>
            Kairos editor
          </div>
          {file && outline.length > 0 && (
            <>
              <div className="side-section">Outline</div>
              <div className="outline">
                {outline.map((h, i) => (
                  <button
                    key={i}
                    className={`outline-item l${h.level}`}
                    onClick={() => {
                      if (mode !== "edit") setMode("edit");
                      setTimeout(() => handle.current?.scrollToPos(h.pos), 30);
                    }}
                  >
                    {h.text || "(untitled)"}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="side-section">Recent</div>
          {files.recent.slice(0, 8).map((f) => (
            <button
              key={f.path}
              className={`side-file${file?.path === f.path ? " active" : ""}`}
              title={f.display}
              onClick={() => openPath(f.path)}
            >
              {f.display.split("/").pop()}
            </button>
          ))}
          {files.repo.some((f) => f.dirty) && <div className="side-section">Modified in git</div>}
          {files.repo
            .filter((f) => f.dirty)
            .slice(0, 12)
            .map((f) => (
              <button
                key={f.path}
                className={`side-file${file?.path === f.path ? " active" : ""}`}
                title={f.display}
                onClick={() => openPath(f.display)}
              >
                {f.display.split("/").pop()}
              </button>
            ))}
        </aside>
      )}

      <main className="main">
        <header className="topbar">
          <button
            className="icon-btn"
            title="Toggle sidebar (⌘\)"
            onClick={() => setSidebar((s) => !s)}
          >
            ☰
          </button>
          {file ? (
            <>
              <div className="crumb" title={file.path}>
                {file.display}
              </div>
              <WordCount editor={liveEditor} />
              {saveProblem && <span className="save-state s-error">{saveProblem}</span>}
            </>
          ) : (
            <div className="crumb">Kairos editor</div>
          )}
          <span className="spacer" />
          <ClaudePill listening={listening} />
          {file && (
            <>
              {openThreads > 0 && (
                <span className="count-chip" title="Open comment threads">
                  {openThreads} comment{openThreads === 1 ? "" : "s"}
                </span>
              )}
              <div className={`pop-anchor${panel === "pangram" ? " open" : ""}`}>
                <button
                  className={`pg-badge ${verdictClass(latest?.verdict)}${pangramStale ? " stale" : ""}`}
                  title={
                    latest?.partial
                      ? "Approximate: only the edited part was re-scored. ⌘⇧P for a full check."
                      : undefined
                  }
                  onClick={() => setPanel(panel === "pangram" ? null : "pangram")}
                >
                  {pangramBusy
                    ? "Checking..."
                    : latest
                      ? `${latest.verdict} ${latest.partial ? "~" : ""}${Math.round(latest.fractionAi * 100)}%`
                      : "Pangram"}
                </button>
                {panel === "pangram" && (
                  <PangramPanel
                    data={pangram}
                    stale={pangramStale}
                    busy={pangramBusy}
                    highlights={highlights}
                    headings={headings}
                    onCheck={() => void runPangram()}
                    auto={pangramAuto}
                    onToggleAuto={() =>
                      setPangramAuto((a) => (store("editor.pangramAuto", !a), !a))
                    }
                    onToggleHighlights={() =>
                      setHighlights((h) => (store("editor.highlights", !h), !h))
                    }
                    onExclude={async (ex) => {
                      const r = await api<PangramFile>("/api/pangram/excluded", {
                        path: file.path,
                        excluded: ex,
                      });
                      setPangram(r);
                    }}
                  />
                )}
              </div>
              <div className="segmented">
                <button className={mode === "edit" ? "on" : ""} onClick={() => setMode("edit")}>
                  Edit
                </button>
                <button
                  className={mode === "inline" ? "on" : ""}
                  onClick={() => void showDiff("inline")}
                >
                  Changes
                </button>
                <button
                  className={mode === "split" ? "on" : ""}
                  onClick={() => void showDiff("split")}
                >
                  Side by side
                </button>
                <button className={mode === "raw" ? "on" : ""} onClick={() => void enterRaw()}>
                  Markdown
                </button>
              </div>
              <button
                className={`btn ghost${panel === "history" ? " on" : ""}`}
                onClick={() => setPanel(panel === "history" ? null : "history")}
              >
                History
              </button>
              <div className={`pop-anchor${panel === "sync" ? " open" : ""}`}>
                <button
                  className={`btn ghost${panel === "sync" ? " on" : ""}`}
                  onClick={() => setPanel(panel === "sync" ? null : "sync")}
                >
                  Sync
                </button>
                {panel === "sync" && (
                  <SyncPanel
                    links={links}
                    busy={syncBusy}
                    onLink={(t, u) => void linkTarget(t, u)}
                    onUnlink={async (t) => {
                      await api("/api/sync/unlink", { path: file.path, target: t });
                      setLinks((ls) => ls.filter((l) => l.target !== t));
                    }}
                    onPush={(t) => void previewPush(t)}
                  />
                )}
              </div>
            </>
          )}
          <button
            className="btn ghost kbd-btn"
            title="Commands"
            onClick={() => setPalette("commands")}
          >
            ⌘K
          </button>
        </header>

        {(mode === "inline" || mode === "split") && file && (
          <div className="diff-bar">
            <span>
              {baseline?.section ? (
                <>
                  <b>{baseline.section}</b> compared with <b>{baseline.label}</b>
                </>
              ) : other ? (
                <>
                  Compared with <b>{baseline?.label}</b>
                </>
              ) : (
                <>
                  Changes since <b>{baseline?.label ?? "..."}</b>
                </>
              )}
            </span>
            {counts && (
              <span className="muted">
                {counts.mod} edited, {counts.ins} added, {counts.del} removed
              </span>
            )}
            <span className="spacer" />
            <select
              title="Compare against (← older, → newer)"
              value={baseline?.ref ?? ""}
              onChange={(e) => {
                // The "Compare with" entries open a picker; the select stays
                // on the current baseline until one is picked.
                if (e.target.value === "pick:file") return void pickFile(false);
                if (e.target.value === "pick:section") return pickSection();
                const opt = e.target.selectedOptions[0];
                setBaseline({ ref: e.target.value, label: opt.dataset.label ?? opt.text });
              }}
            >
              {baseline &&
                !(
                  history?.snapshots.some((s) => `snap:${s.id}` === baseline.ref) ||
                  history?.commits.some((c) => `git:${c.hash}|${c.path}` === baseline.ref)
                ) && <option value={baseline.ref}>{baseline.label}</option>}
              <optgroup label="Compare with">
                <option value="pick:file">Another file...</option>
                <option value="pick:section">Another section...</option>
              </optgroup>
              {history?.beforeClaudeRound && (
                <option value={`snap:${history.beforeClaudeRound}`} data-label={CLAUDE_ROUND_LABEL}>
                  Before Claude's latest edits
                </option>
              )}
              {history?.beforeLastExternal &&
                history.beforeLastExternal !== history.beforeClaudeRound && (
                  <option
                    value={`snap:${history.beforeLastExternal}`}
                    data-label="before Claude's last edit"
                  >
                    Before Claude's last edit
                  </option>
                )}
              {links
                .filter((l) => l.lastPush?.snapshot)
                .map((l) => (
                  <option
                    key={l.target}
                    value={`snap:${l.lastPush!.snapshot}`}
                    data-label={`the last ${l.target === "notion" ? "Notion" : "Google Doc"} push`}
                  >
                    Last {l.target === "notion" ? "Notion" : "Google Doc"} push (
                    {ago(l.lastPush!.at)})
                  </option>
                ))}
              <optgroup label="Commits">
                {history?.commits.map((c, i) => (
                  <option
                    key={c.hash}
                    value={`git:${c.hash}|${c.path}`}
                    data-label={i === 0 ? "the last commit" : commitLabel(c, titles)}
                  >
                    {c.short} {(titles.get(c.hash) ?? c.subject).slice(0, 90)} ({c.when})
                  </option>
                ))}
              </optgroup>
              <optgroup label="Local versions">
                {history?.snapshots.slice(0, 60).map((s) => (
                  <option
                    key={s.id}
                    value={`snap:${s.id}`}
                    data-label={`${s.label ?? s.author} (${ago(s.ts)})`}
                  >
                    {s.label ??
                      (s.author === "you"
                        ? "You"
                        : s.author === "claude"
                          ? "Claude"
                          : "Outside edit")}
                    , {ago(s.ts)}
                  </option>
                ))}
              </optgroup>
            </select>
            <button
              className="btn ghost small"
              title="Previous change (N)"
              onClick={() => jumpChange(-1)}
            >
              ↑
            </button>
            <button
              className="btn ghost small"
              title="Next change (n)"
              onClick={() => jumpChange(1)}
            >
              ↓
            </button>
          </div>
        )}

        <div className="content">
          <div className="doc-area">
            {find && (
              <FindBar
                query={find.query}
                status={findStatus}
                focusTick={findFocus}
                onQuery={(query) => setFind((f) => (f ? { ...f, query } : f))}
                onNav={stepFind}
                onClose={closeFind}
              />
            )}
            <div className="doc-scroll" ref={diffScroll}>
              {loadError && (
                <div className="empty">
                  Couldn't open {path}: {loadError}
                </div>
              )}
              {!file && !loadError && (
                <Home files={files} onOpen={openPath} onPick={() => setPalette("files")} />
              )}
              {file && (
                <div style={{ display: mode === "edit" ? undefined : "none" }}>
                  <EditorView
                    key={file.path}
                    ref={handle}
                    file={file}
                    threads={threads}
                    showResolved={showResolved}
                    listening={listening}
                    pangram={latest ?? null}
                    highlights={highlights}
                    excluded={excluded}
                    onSaveState={(s, detail) => setSaveState({ s, detail })}
                    onSaved={(text) => setCurrentText(text)}
                    onExternal={onExternal}
                    onDocChange={onDocChange}
                    onPangramStale={setPangramStale}
                    onCheckSelection={(t) => void checkSelection(t)}
                    onThreadsChanged={() => void refreshThreads()}
                    onError={(text) => toast({ text, kind: "error" }, 12000)}
                    find={mode === "edit" ? find : null}
                    onFindStatus={setFindStatus}
                  />
                </div>
              )}
              {file &&
                inDiff &&
                (!diffSides || "problem" in diffSides ? (
                  <div className={`diff-wrap ${mode}`}>
                    <div className="empty">{diffSides?.problem ?? "Loading..."}</div>
                  </div>
                ) : (
                  <ErrorBoundary
                    what="The diff view"
                    resetKeys={[file.path, mode, diffSides.old, diffSides.new]}
                  >
                    <DiffView
                      ref={diffHandle}
                      oldText={diffSides.old}
                      newText={diffSides.new}
                      mode={mode}
                      oldLabel={baseline?.label ?? "the baseline"}
                      // Undo restores an older version of a block, so it's only
                      // offered against versions of this file, shown whole.
                      onUndo={other || baseline?.section ? undefined : (t) => void undoHunk(t)}
                      find={find}
                      onFindStatus={setFindStatus}
                      review={{
                        path: file.path,
                        threads,
                        showResolved,
                        listening,
                        plain: () => handle.current?.plain() ?? null,
                        beginBlockEdit: (p) => handle.current?.beginBlockEdit(p) ?? null,
                        onEdited: () => setCurrentText(handle.current?.text() ?? currentText),
                        onThreadsChanged: () => void refreshThreads(),
                        onError: (text) => toast({ text, kind: "error" }, 12000),
                        otherDoc: Boolean(other),
                        version: currentText,
                        plainRange: baseline?.section
                          ? () => {
                              const ed = handle.current?.editor;
                              const pt = handle.current?.plain();
                              if (!ed || !pt) return null;
                              const s = findSection(docSections(ed.state.doc), baseline.section!);
                              return s.ok ? sectionPlainRange(pt, s.section) : null;
                            }
                          : undefined,
                      }}
                    />
                  </ErrorBoundary>
                ))}
              {file && mode === "raw" && (
                <div className="raw-wrap">
                  <RawEditor
                    ref={rawHandle}
                    value={rawText}
                    onChange={onRawChange}
                    find={find}
                    onFindStatus={setFindStatus}
                  />
                </div>
              )}
            </div>
          </div>
          {panel === "history" && history && (
            <HistoryPanel
              snapshots={history.snapshots}
              commits={history.commits}
              baselineRef={baseline?.ref ?? null}
              onCompare={(ref, label) =>
                void showDiff(mode === "split" ? "split" : "inline", { ref, label })
              }
              onRestore={(ref, label) => void restore(ref, label)}
              onClose={() => setPanel(null)}
            />
          )}
        </div>
      </main>

      {palette === "commands" && (
        <Palette
          items={commandItems}
          placeholder="Type a command"
          onClose={() => setPalette(null)}
        />
      )}
      {palette === "files" && (
        <Palette
          items={fileItems}
          placeholder="Open a markdown file"
          onClose={() => setPalette(null)}
        />
      )}
      {typeof palette === "object" && palette && (
        <Palette
          key={palette.placeholder}
          items={palette.items}
          placeholder={palette.placeholder}
          onClose={() => setPalette(null)}
        />
      )}
      {syncPreview && (
        <SyncDialog
          preview={syncPreview}
          busy={!!syncBusy}
          onPush={(f) => void doPush(f)}
          onClose={() => setSyncPreview(null)}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.kind === "error" ? " error" : ""}`}>
            <span>{t.text}</span>
            {t.actions?.map((a) => (
              <button
                key={a.label}
                className="btn small"
                onClick={() => {
                  a.run();
                  setToasts((ts) => ts.filter((x) => x.id !== t.id));
                }}
              >
                {a.label}
              </button>
            ))}
            <button
              className="toast-x"
              onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function Home(props: {
  files: { recent: FileEntry[]; repo: FileEntry[] };
  onOpen: (p: string) => void;
  onPick: () => void;
}) {
  const dirty = props.files.repo.filter((f) => f.dirty);
  return (
    <div className="home">
      <h1>Kairos editor</h1>
      <p className="muted">
        Open any markdown file with <kbd>⌘P</kbd>, or from Claude Code with{" "}
        <code>bun lab/editor/cli.ts open &lt;file&gt;</code>.
      </p>
      <button className="btn primary" onClick={props.onPick}>
        Open a file
      </button>
      {props.files.recent.length > 0 && (
        <>
          <h3>Recent</h3>
          {props.files.recent.slice(0, 12).map((f) => (
            <button key={f.path} className="home-file" onClick={() => props.onOpen(f.path)}>
              <span>{f.display}</span>
              <span className="muted small">{f.at ? ago(f.at) : ""}</span>
            </button>
          ))}
        </>
      )}
      {dirty.length > 0 && (
        <>
          <h3>Modified in git</h3>
          {dirty.slice(0, 12).map((f) => (
            <button key={f.path} className="home-file" onClick={() => props.onOpen(f.display)}>
              <span>{f.display}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}
