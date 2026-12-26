// Popovers and drawers: history, the Claude status pill.

import { useEffect, useRef, useState } from "react";
import type { Commit, Companion, Delivery, Snapshot } from "../../shared/types";
import { commitLabel, commitTitles } from "../lib/commits";
import { ago } from "./Threads";

const AUTHOR_LABEL = { you: "You", claude: "Claude", external: "Outside edit" } as const;

// Whether the doc's companion file keeps history. Claude asks this the first time
// a doc is opened; this is where to see the answer or change it.
function CompanionSetting(props: {
  companion: Companion;
  onChange: (history: boolean) => void;
  pageUrl: string;
}) {
  const c = props.companion;
  const name = c.file.split("/").pop();
  return (
    <div className="companion">
      <p>
        {c.history ? (
          <>
            Every comment and edit is kept in <b>{name}</b>, to commit with this file.
          </>
        ) : (
          <>
            Open comments are kept in <b>{name}</b>. Versions stay on this computer.
          </>
        )}
      </p>
      <div className="companion-actions">
        <button className="btn small" onClick={() => props.onChange(!c.history)}>
          {c.history ? "Stop keeping history" : "Keep full history"}
        </button>
        {c.exists && (
          <a className="btn ghost small" href={props.pageUrl} target="_blank" rel="noreferrer">
            Open as a page
          </a>
        )}
      </div>
    </div>
  );
}

export function HistoryPanel(props: {
  /** Null for a file outside a git repo */
  companion: Companion | null;
  companionUrl: string;
  onKeepHistory: (history: boolean) => void;
  snapshots: Snapshot[];
  commits: Commit[];
  baselineRef: string | null;
  onCompare: (ref: string, label: string) => void;
  onRestore: (ref: string, label: string) => void;
  onClose: () => void;
}) {
  const titles = commitTitles(props.commits);
  return (
    <div className="drawer">
      <div className="drawer-head">
        <span className="pop-title">History</span>
        <button className="btn ghost" onClick={props.onClose}>
          Close
        </button>
      </div>
      {props.companion && (
        <CompanionSetting
          companion={props.companion}
          onChange={props.onKeepHistory}
          pageUrl={props.companionUrl}
        />
      )}
      {props.commits.length > 0 && <div className="drawer-section">Commits</div>}
      {props.commits.map((c) => {
        const ref = `git:${c.hash}|${c.path}`;
        const label = commitLabel(c, titles);
        return (
          <div key={c.hash} className={`hist-row${props.baselineRef === ref ? " active" : ""}`}>
            <button className="hist-main" onClick={() => props.onCompare(ref, label)}>
              <span className="hist-subject wrap" title={`${c.short} ${c.subject}`}>
                {titles.get(c.hash) ?? c.subject}
              </span>
              <span className="muted small">{c.when}</span>
            </button>
            <button className="btn ghost small" onClick={() => props.onRestore(ref, label)}>
              Restore
            </button>
          </div>
        );
      })}
      <div className="drawer-section">
        {props.companion?.history ? "Versions" : "Local versions"}
      </div>
      {props.snapshots.slice(0, 80).map((s) => {
        const ref = `snap:${s.id}`;
        const label = `${s.label ?? AUTHOR_LABEL[s.author]}, ${new Date(s.ts).toLocaleString(undefined, { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
        return (
          <div key={s.id} className={`hist-row${props.baselineRef === ref ? " active" : ""}`}>
            <button className="hist-main" onClick={() => props.onCompare(ref, label)}>
              <span className={`dot author-${s.author}`} />
              <span>{s.label ?? AUTHOR_LABEL[s.author]}</span>
              <span className="muted small">{ago(s.ts)}</span>
            </button>
            <button className="btn ghost small" onClick={() => props.onRestore(ref, label)}>
              Restore
            </button>
          </div>
        );
      })}
    </div>
  );
}

// Claude reads a notice when it gets to it, so a long task delays it. Past this
// long, the notices may not be arriving at all: Claude Code's inbox format
// isn't documented, and an upgrade could change it.
const UNSEEN_WARN_MS = 10 * 60_000;
const SEEN_SHOWS_MS = 6_000;

/** Re-renders at `at` (ms), if that's still to come. */
function useRenderAt(at: number | null): void {
  const [, tick] = useState(0);
  useEffect(() => {
    if (at === null || at <= Date.now()) return;
    const t = setTimeout(() => tick((n) => n + 1), at - Date.now() + 50);
    return () => clearTimeout(t);
  }, [at]);
}

/** "Edit sent", then for a moment "Edit seen", for the user's direct edits. */
export function EditDelivery(props: { edit: Delivery | null }) {
  const e = props.edit;
  const until = e?.seenAt ? Date.parse(e.seenAt) + SEEN_SHOWS_MS : null;
  useRenderAt(until);
  if (!e || (until !== null && until <= Date.now())) return null;
  return (
    <span
      className="edit-delivery"
      title={e.seenAt ? "Claude has read your edit" : "Your edit was sent to Claude, not read yet"}
    >
      {e.seenAt ? "Edit seen" : "Edit sent"}
    </span>
  );
}

export function ClaudePill(props: {
  listening: boolean;
  /** Whether a session watches every file, so stopping reaches past this one. */
  all: boolean;
  fileOpen: boolean;
  /** Since when notices have gone unread (Deliveries) */
  unseenSince: string | null;
  onStop: () => Promise<void>;
}) {
  const warnAt =
    props.listening && props.unseenSince ? Date.parse(props.unseenSince) + UNSEEN_WARN_MS : null;
  useRenderAt(warnAt);
  const quiet = warnAt !== null && warnAt <= Date.now();
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Node) || !wrap.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);
  const [copied, setCopied] = useState(false);
  const prompt = quiet
    ? "Check the editor for my comments, and watch it again (editor-watch skill)."
    : "Watch the editor for my comments (editor-watch skill).";
  return (
    <div className="pill-wrap" ref={wrap}>
      <button
        className={`pill ${quiet ? "quiet" : props.listening ? "on" : "off"}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="dot" />
        {quiet
          ? "Claude may not be receiving comments"
          : props.listening
            ? "Claude watching"
            : "Claude not watching"}
      </button>
      {open && (
        <div className="popover claude-pop">
          {quiet ? (
            <p>
              Claude hasn't read anything sent to it in the last 10 minutes or more. It may be busy
              with a long task, or the messages may not be reaching it. To check, say in its chat:
            </p>
          ) : props.listening && !props.fileOpen ? (
            <p>
              A Claude Code session is watching every file. New comments and replies go to it right
              away, and it edits the file and replies in the thread.
            </p>
          ) : props.listening ? (
            <p>
              A Claude Code session is watching this file. New comments and replies go to it right
              away, and it edits this file and replies in the thread.
              {props.all &&
                " A session is watching every file, so stopping ends that for your other files too."}
            </p>
          ) : (
            <p>
              No Claude Code session is watching {props.fileOpen ? "this file" : "every file"}. Comments
              wait until one does. In any Claude Code session in this repo, say:
            </p>
          )}
          {(quiet || !props.listening) && (
            <div className="copy-row">
              <code>{prompt}</code>
              <button
                className="btn small"
                onClick={() => {
                  void navigator.clipboard.writeText(prompt);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
          {props.listening && (
            <button
              className="btn small"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                void props.onStop().finally(() => {
                  setStopping(false);
                  setOpen(false);
                });
              }}
            >
              Stop watching
            </button>
          )}
        </div>
      )}
    </div>
  );
}
