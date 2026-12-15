// Local version history: a snapshot of every save and every external edit,
// labeled by who made it. Your own keystrokes coalesce into one snapshot per
// 90 seconds of typing; external edits (Claude) always get their own.

import { join } from "node:path";
import type { Author, Snapshot } from "../shared/types";
import { DATA_DIR, fileKey, randomId, readJSON, writeJSON } from "./store";

type HistoryFile = { path: string; snapshots: Snapshot[]; texts: Record<string, string> };

const COALESCE_MS = 90_000;
const MAX_SNAPSHOTS = 400;
const cache = new Map<string, HistoryFile>();

function historyPath(absPath: string): string {
  return join(DATA_DIR, "history", `${fileKey(absPath)}.json`);
}

function load(absPath: string): HistoryFile {
  let h = cache.get(absPath);
  if (!h) {
    h = readJSON<HistoryFile>(historyPath(absPath), { path: absPath, snapshots: [], texts: {} });
    cache.set(absPath, h);
  }
  return h;
}

function save(absPath: string, h: HistoryFile): void {
  if (h.snapshots.length > MAX_SNAPSHOTS) h.snapshots = h.snapshots.slice(-MAX_SNAPSHOTS);
  const used = new Set(h.snapshots.map((s) => s.hash));
  for (const k of Object.keys(h.texts)) if (!used.has(k)) delete h.texts[k];
  writeJSON(historyPath(absPath), h);
}

export function addSnapshot(
  absPath: string,
  text: string,
  hash: string,
  author: Author,
  label?: string,
): Snapshot {
  const h = load(absPath);
  const last = h.snapshots[h.snapshots.length - 1];
  const now = new Date();
  if (last && last.hash === hash && !label) return last;
  h.texts[hash] = text;
  if (
    last &&
    !label &&
    !last.label &&
    author === "you" &&
    last.author === "you" &&
    now.getTime() - new Date(last.ts).getTime() < COALESCE_MS &&
    h.snapshots.length > 1
  ) {
    last.hash = hash;
    last.ts = now.toISOString();
    save(absPath, h);
    return last;
  }
  const snap: Snapshot = {
    id: randomId("s"),
    ts: now.toISOString(),
    author,
    hash,
    ...(label ? { label } : {}),
  };
  h.snapshots.push(snap);
  save(absPath, h);
  return snap;
}

export function listSnapshots(absPath: string): Snapshot[] {
  return [...load(absPath).snapshots].reverse();
}

export function snapshotText(absPath: string, id: string): string | null {
  const h = load(absPath);
  const s = h.snapshots.find((x) => x.id === id);
  return s ? (h.texts[s.hash] ?? null) : null;
}

export function latestSnapshot(absPath: string): Snapshot | undefined {
  const s = load(absPath).snapshots;
  return s[s.length - 1];
}

/** The newest snapshot before the most recent external edit, if any. */
export function beforeLastExternal(absPath: string): Snapshot | undefined {
  const s = load(absPath).snapshots;
  for (let i = s.length - 1; i > 0; i--) if (s[i].author !== "you") return s[i - 1];
  return undefined;
}

// Outside edits less than this far apart count as one round of Claude's edits.
export const ROUND_GAP_MS = 10 * 60_000;

/**
 * The snapshot before Claude's latest round of edits (⌘⇧C): the newest run of
 * outside edits, ended by your own saves or by a pause of more than
 * ROUND_GAP_MS. One Claude turn usually makes several edits, each its own
 * snapshot, so "before the last edit" shows only the final one.
 */
export function roundStart(s: Snapshot[], gapMs = ROUND_GAP_MS): Snapshot | undefined {
  let i = s.length - 1;
  while (i > 0 && s[i].author === "you") i--;
  if (i <= 0) return undefined;
  const gap = (a: Snapshot, b: Snapshot) => new Date(b.ts).getTime() - new Date(a.ts).getTime();
  while (i > 1 && s[i - 1].author !== "you" && gap(s[i - 1], s[i]) <= gapMs) i--;
  return s[i - 1];
}

export function beforeClaudeRound(absPath: string): Snapshot | undefined {
  return roundStart(load(absPath).snapshots);
}
