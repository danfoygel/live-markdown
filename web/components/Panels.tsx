// Popovers and drawers: Pangram, sync, history, the Claude status pill.

import { useEffect, useRef, useState } from "react";
import type { Commit, PangramFile, Snapshot, SyncLink, SyncTarget } from "../../shared/types";
import { DiffView } from "../diff/DiffView";
import { commitLabel, commitTitles } from "../lib/commits";
import { ago } from "./Threads";

export type { PangramFile };

export function verdictClass(v: string | undefined): string {
  if (!v) return "";
  if (v === "Human") return "v-human";
  if (v === "AI") return "v-ai";
  return "v-mixed";
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const w = 220;
  const h = 36;
  const pts = values
    .map((v, i) => `${(i / (values.length - 1)) * w},${h - 2 - v * (h - 4)}`)
    .join(" ");
  return (
    <svg
      className="sparkline"
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label="AI score over past checks"
    >
      <line x1="0" y1={h - 2} x2={w} y2={h - 2} className="spark-base" />
      <polyline points={pts} fill="none" className="spark-line" />
    </svg>
  );
}

export function PangramPanel(props: {
  data: PangramFile | null;
  stale: boolean;
  busy: boolean;
  highlights: boolean;
  headings: { text: string; level: number }[];
  onCheck: () => void;
  auto: boolean;
  onToggleAuto: () => void;
  onToggleHighlights: () => void;
  onExclude: (excluded: string[]) => void;
}) {
  const latest = props.data?.latest;
  const excluded = new Set((props.data?.excluded ?? []).map((e) => e.toLowerCase()));
  const top = props.headings.filter((h) => h.level <= 3);
  return (
    <div className="popover pangram-pop">
      <div className="pop-title">Pangram AI detection</div>
      {latest ? (
        <div className="pg-summary">
          <span className={`verdict ${verdictClass(latest.verdict)}`}>{latest.verdict}</span>
          <span>{Math.round(latest.fractionAi * 100)}% AI</span>
          {latest.fractionAiAssisted > 0 && (
            <span className="muted">{Math.round(latest.fractionAiAssisted * 100)}% assisted</span>
          )}
          <span className="muted small">
            {latest.words} words, {ago(latest.checkedAt)}
          </span>
        </div>
      ) : (
        <div className="muted">Not checked yet.</div>
      )}
      {latest?.partial && (
        <div className="note">
          Partial check: only the {latest.billedWords ?? "few hundred"} words around the last edit
          were re-scored, so the score is approximate. Check again for a full score.
        </div>
      )}
      {props.stale && latest && <div className="note">The text changed since this check.</div>}
      <Sparkline values={(props.data?.history ?? []).map((h) => h.fractionAi)} />
      <div className="pop-actions">
        <button className="btn primary" disabled={props.busy} onClick={props.onCheck}>
          {props.busy ? "Checking..." : latest ? "Check again" : "Check now"}
        </button>
        <button className="btn" disabled={!latest?.windows} onClick={props.onToggleHighlights}>
          {props.highlights ? "Hide highlights" : "Show highlights"}
        </button>
      </div>
      <label className="pg-auto">
        <input type="checkbox" checked={props.auto} onChange={props.onToggleAuto} />
        Re-check automatically when the text changes
      </label>
      {top.length > 0 && (
        <details className="pg-exclude">
          <summary>Leave sections out of the score ({excluded.size})</summary>
          {top.map((h, i) => {
            const key = h.text.replace(/:$/, "").toLowerCase();
            return (
              <label key={i} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
                <input
                  type="checkbox"
                  checked={excluded.has(key)}
                  onChange={(e) => {
                    const next = new Set(excluded);
                    if (e.target.checked) next.add(key);
                    else next.delete(key);
                    props.onExclude([...next]);
                  }}
                />
                {h.text || "(untitled)"}
              </label>
            );
          })}
        </details>
      )}
      <div className="muted small">
        Select text and choose Pangram in the toolbar to check just that part.
      </div>
    </div>
  );
}

const TARGET_NAME: Record<SyncTarget, string> = { notion: "Notion page", gdoc: "Google Doc" };

export function SyncPanel(props: {
  links: SyncLink[];
  busy: string | null;
  onLink: (target: SyncTarget, url: string) => void;
  onUnlink: (target: SyncTarget) => void;
  onPush: (target: SyncTarget) => void;
}) {
  const [urls, setUrls] = useState<Record<SyncTarget, string>>({ notion: "", gdoc: "" });
  return (
    <div className="popover sync-pop">
      <div className="pop-title">Sync</div>
      {(["notion", "gdoc"] as SyncTarget[]).map((target) => {
        const link = props.links.find((l) => l.target === target);
        return (
          <div key={target} className="sync-row">
            <div className="sync-label">{TARGET_NAME[target]}</div>
            {link ? (
              <>
                <a href={link.url} target="_blank" rel="noreferrer" className="sync-title">
                  {link.title}
                </a>
                <div className="muted small">
                  {link.lastPush ? `Last pushed ${ago(link.lastPush.at)}` : "Never pushed"}
                </div>
                <div className="pop-actions">
                  <button
                    className="btn primary"
                    disabled={!!props.busy}
                    onClick={() => props.onPush(target)}
                  >
                    {props.busy === target ? "Working..." : "Push"}
                  </button>
                  <button className="btn ghost" onClick={() => props.onUnlink(target)}>
                    Unlink
                  </button>
                </div>
              </>
            ) : (
              <form
                className="sync-link-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (urls[target].trim()) props.onLink(target, urls[target].trim());
                }}
              >
                <input
                  value={urls[target]}
                  placeholder={
                    target === "notion" ? "Paste a Notion page link" : "Paste a Google Doc link"
                  }
                  onChange={(e) => setUrls({ ...urls, [target]: e.target.value })}
                />
                <button className="btn" disabled={!!props.busy || !urls[target].trim()}>
                  {props.busy === target ? "Linking..." : "Link"}
                </button>
              </form>
            )}
          </div>
        );
      })}
      <div className="muted small">
        Pushing replaces the linked page's content with this file. Notion keeps child pages and
        databases. Comments on replaced text are lost.
      </div>
    </div>
  );
}

export type SyncPreview = {
  link: SyncLink;
  remoteNow: string;
  remoteAtLastPush: string | null;
  remoteChanged: boolean;
  outgoing: string;
  report?: string;
  blocked?: boolean;
};

export function SyncDialog(props: {
  preview: SyncPreview;
  busy: boolean;
  onPush: (force: boolean) => void;
  onClose: () => void;
}) {
  const p = props.preview;
  const [force, setForce] = useState(false);
  const target = TARGET_NAME[p.link.target];
  return (
    <div className="overlay" onMouseDown={props.onClose}>
      <div className="dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="dialog-title">
          Push to {target}:{" "}
          <a href={p.link.url} target="_blank" rel="noreferrer">
            {p.link.title}
          </a>
        </div>
        <p>
          This replaces the {target.toLowerCase()}'s content with the current file (
          {p.outgoing.split(/\s+/).filter(Boolean).length} words).
        </p>
        {p.remoteChanged && (
          <div className="warn">
            <b>Someone edited the {target.toLowerCase()} since your last push.</b> Pushing
            overwrites their changes, shown below.
            <div className="remote-diff">
              <DiffView
                oldText={p.remoteAtLastPush ?? ""}
                newText={p.remoteNow}
                mode="inline"
                oldLabel="your last push"
              />
            </div>
          </div>
        )}
        {!p.link.lastPush && (
          <div className="note">
            First push to this page. Anything already on it will be replaced.
          </div>
        )}
        {p.report && <pre className="report">{p.report}</pre>}
        {p.blocked && (
          <label className="force">
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />{" "}
            Replace anyway (the items listed above will be lost)
          </label>
        )}
        <div className="pop-actions right">
          <button className="btn ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={props.busy || (p.blocked && !force)}
            onClick={() => props.onPush(force)}
          >
            {props.busy ? "Pushing..." : `Push to ${target}`}
          </button>
        </div>
      </div>
    </div>
  );
}

const AUTHOR_LABEL = { you: "You", claude: "Claude", external: "Outside edit" } as const;

export function HistoryPanel(props: {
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
      <div className="drawer-section">Local versions</div>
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

export function ClaudePill(props: { listening: boolean }) {
  const [open, setOpen] = useState(false);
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
  const prompt = "Watch the editor for my comments (editor-watch skill).";
  return (
    <div className="pill-wrap" ref={wrap}>
      <button
        className={`pill ${props.listening ? "on" : "off"}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="dot" />
        {props.listening ? "Claude watching" : "Claude not watching"}
      </button>
      {open && (
        <div className="popover claude-pop">
          {props.listening ? (
            <p>
              A Claude Code session is watching this file. New comments and replies go to it right
              away, and it edits this file and replies in the thread.
            </p>
          ) : (
            <p>
              No Claude Code session is watching this file. Comments wait until one does. In any
              Claude Code session in this repo, say:
            </p>
          )}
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
        </div>
      )}
    </div>
  );
}
