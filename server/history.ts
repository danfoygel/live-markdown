// Version history: a snapshot of every save and every external edit, labeled by
// who made it. Your own keystrokes coalesce into one snapshot per 90 seconds of
// typing; external edits (Claude) always get their own.
//
// Snapshots are kept in data/history/ on this machine, unless the user turned
// history on for the doc. Then each is an edit in its companion file
// (companion.ts), committed with the doc. Those are grouped the way Claude is
// told about edits: one per paragraph the user moved on from, and one per
// Claude edit.

import { join } from "node:path";
import {
  after,
  type CommitEvent,
  type EditEvent,
  editEvent,
  editsOf,
  historySetting,
  type LogEvent,
  versions,
} from "../shared/companion";
import type { Author, Companion, Snapshot } from "../shared/types";
import * as comments from "./comments";
import { type Place, placeOf, readCompanion, updateCompanion } from "./companion";
import { readInfo } from "./files";
import { fileCommits, headCommit, showAt } from "./git";
import { DATA_DIR, fileKey, randomId, readJSON, sha1, writeJSON } from "./store";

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

/** Where the doc's edits are recorded, when that's its companion file. */
function recordedIn(absPath: string): Place | null {
  const place = placeOf(absPath);
  const events = place && readCompanion(place.file)?.events;
  return events && historySetting(events) ? place : null;
}

// An edit to a recorded doc that isn't in its file yet: typing still under way,
// or a change on disk, which waits a moment in case it's git replacing the doc
// and its companion file, whose log then already has it.
type Pending = { snap: Snapshot; text: string; first: number; timer?: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
const DISK_SETTLE_MS = 1_500;
const QUIET_MS = 120_000;
const MAX_WAIT_MS = 300_000;

/** `recordAfterMs` null leaves the edit for whatever is recorded next to take along. */
function hold(absPath: string, p: Pending, recordAfterMs: number | null): Snapshot {
  clearTimeout(p.timer);
  pending.set(absPath, p);
  if (recordAfterMs !== null) {
    p.timer = setTimeout(() => settle(absPath), recordAfterMs);
    p.timer.unref?.();
  }
  return p.snap;
}

/** Records the doc's pending edit now, if it has one. */
export function settle(absPath: string): void {
  const p = pending.get(absPath);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(absPath);
  const place = recordedIn(absPath);
  if (!place) return;
  try {
    updateCompanion(place, (events) => {
      if (editsOf(events).at(-1)?.hash === p.snap.hash) return events;
      const head = headCommit(absPath);
      const { id, ts, author: by, hash, label } = p.snap;
      const e = editEvent(events, p.text, {
        id,
        ts,
        by,
        hash,
        ...(label ? { label } : {}),
        ...(head ? { head: head.slice(0, 12) } : {}),
      });
      return [...events, e, ...newCommits(absPath, events, head)];
    });
  } catch (e) {
    // The doc itself is saved. The next edit recorded covers this one too.
    console.error(`history of ${absPath} not recorded: ${e instanceof Error ? e.message : e}`);
  }
}

/** Records what's being held for every doc: the server is stopping. */
export function settleAll(): void {
  for (const [path, p] of pending) if (p.timer) settle(path);
}

/** The commits to the doc since its history began that the log doesn't have yet. */
function newCommits(absPath: string, events: LogEvent[], head: string | null): CommitEvent[] {
  const have = new Set(events.flatMap((e) => (e.type === "commit" ? [e.commit] : [])));
  const since = events.find((e) => e.type === "history")?.ts ?? "";
  if (!head) return [];
  const out: CommitEvent[] = [];
  for (const c of fileCommits(absPath, 20)) {
    if (have.has(c.hash) || c.at < since) break;
    const text = showAt(absPath, c.hash, c.path);
    if (text === null) continue;
    out.push({
      id: `c_${c.hash.slice(0, 12)}`,
      ts: c.at,
      type: "commit",
      commit: c.hash,
      subject: c.subject,
      by: c.author,
      hash: sha1(text),
    });
  }
  return out;
}

function addPending(
  absPath: string,
  text: string,
  hash: string,
  author: Author,
  label?: string,
  whileClosed = false,
): Snapshot {
  const p = pending.get(absPath);
  const now = Date.now();
  if (p && author === "you" && !label && p.snap.author === "you" && !p.snap.label) {
    p.text = text;
    p.snap.hash = hash;
    p.snap.ts = new Date(now).toISOString();
    return hold(absPath, p, Math.max(0, Math.min(QUIET_MS, p.first + MAX_WAIT_MS - now)));
  }
  const last = snapshots(absPath).at(-1);
  if (last?.hash === hash && !label) return last;
  settle(absPath);
  const snap: Snapshot = {
    id: randomId("s"),
    ts: after(last?.ts, new Date(now)),
    author,
    hash,
    ...(label ? { label } : {}),
  };
  const wait = whileClosed ? null : author === "you" ? (label ? 0 : QUIET_MS) : DISK_SETTLE_MS;
  return hold(absPath, { snap, text, first: now }, wait);
}

const asSnapshot = (e: EditEvent): Snapshot => ({
  id: e.id,
  ts: e.ts,
  author: e.by,
  hash: e.hash,
  ...(e.label ? { label: e.label } : {}),
});

/** Oldest first. */
function snapshots(absPath: string): Snapshot[] {
  const place = recordedIn(absPath);
  if (!place) return load(absPath).snapshots;
  const recorded = editsOf(readCompanion(place.file)!.events).map(asSnapshot);
  const p = pending.get(absPath);
  return p && recorded.at(-1)?.hash !== p.snap.hash ? [...recorded, p.snap] : recorded;
}

/**
 * Turns the doc's committed history on or off. On starts from the doc as it is,
 * after the versions saved on this machine if `earlier`; off puts the file's
 * back here.
 */
export function setHistory(absPath: string, on: boolean, earlier = false): void {
  requested.delete(absPath);
  settle(absPath);
  const place = recordedIn(absPath);
  if (on && !place) {
    const h = load(absPath);
    let events: LogEvent[] = [];
    for (const s of earlier ? h.snapshots : []) {
      const text = h.texts[s.hash];
      if (text === undefined) continue;
      const { id, ts, author: by, hash, label } = s;
      events = [...events, editEvent(events, text, { id, ts, by, hash, ...(label ? { label } : {}) })];
    }
    const info = readInfo(absPath);
    if (editsOf(events).at(-1)?.hash !== info.hash)
      events.push(
        editEvent(events, info.text, {
          id: randomId("s"),
          ts: new Date().toISOString(),
          by: events.length ? "external" : "you",
          hash: info.hash,
          label: events.length ? "Changed while closed" : "History started",
        }),
      );
    comments.setHistory(absPath, true, events);
  } else if (!on && place) {
    const { events } = readCompanion(place.file)!;
    const textOf = versions(events);
    const h = load(absPath);
    const have = new Set(h.snapshots.map((s) => s.id));
    for (const e of editsOf(events)) {
      const text = textOf(e.hash);
      if (text === null || have.has(e.id)) continue;
      h.snapshots.push(asSnapshot(e));
      h.texts[e.hash] = text;
    }
    h.snapshots.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    // The version history started from is also the last one saved here before it.
    h.snapshots = h.snapshots.filter((s, i) => s.hash !== h.snapshots[i - 1]?.hash);
    save(absPath, h);
    comments.setHistory(absPath, false);
  } else comments.setHistory(absPath, on);
}

// Docs whose user told Claude yes, and hasn't confirmed it in the editor yet.
const requested = new Set<string>();

export function requestHistory(absPath: string): void {
  if (companionOf(absPath)?.history !== true) requested.add(absPath);
}

export const dropRequest = (absPath: string) => requested.delete(absPath);

function earlierVersions(absPath: string): number {
  const s = load(absPath).snapshots;
  return s.length - (s.at(-1)?.hash === readInfo(absPath).hash ? 1 : 0);
}

/** What the doc's companion file holds and what changing that would do; null outside a repo. */
export function companionOf(absPath: string): Companion | null {
  const place = placeOf(absPath);
  const c = comments.companion(absPath);
  if (!place || !c) return null;
  return {
    ...c,
    exists: readCompanion(place.file) !== null,
    versions: c.history ? 0 : earlierVersions(absPath),
    requested: requested.has(absPath),
  };
}

export function addSnapshot(
  absPath: string,
  text: string,
  hash: string,
  author: Author,
  label?: string,
  whileClosed = false,
): Snapshot {
  if (recordedIn(absPath)) return addPending(absPath, text, hash, author, label, whileClosed);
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
  return [...snapshots(absPath)].reverse();
}

export function snapshotText(absPath: string, id: string): string | null {
  const place = recordedIn(absPath);
  if (place) {
    const p = pending.get(absPath);
    if (p?.snap.id === id) return p.text;
    const { events } = readCompanion(place.file)!;
    const e = editsOf(events).find((x) => x.id === id);
    return e ? versions(events)(e.hash) : null;
  }
  const h = load(absPath);
  const s = h.snapshots.find((x) => x.id === id);
  return s ? (h.texts[s.hash] ?? null) : null;
}

export function latestSnapshot(absPath: string): Snapshot | undefined {
  return snapshots(absPath).at(-1);
}

/** The newest snapshot before the most recent external edit, if any. */
export function beforeLastExternal(absPath: string): Snapshot | undefined {
  const s = snapshots(absPath);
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
  return roundStart(snapshots(absPath));
}
