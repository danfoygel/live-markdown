// Replies being typed, kept outside the cards that show them. A card goes away
// for reasons the user didn't choose (Claude resolves the thread, the view
// changes, the margin collapses to markers), and typed text must not go with
// it (Dan lost a reply that way, 2026-12-24).
//
// A thread is "held" from the first character typed until the reply is sent,
// or its box is left empty, and while one of its messages is being edited.
// Held threads stay on screen even when resolved.

import { useSyncExternalStore } from "react";

const PREFIX = "live-markdown:draft:";
const drafts = new Map<string, string>();
// Replaced, never changed in place, so React sees when it's different.
let replying: ReadonlySet<string> = new Set();
let held: ReadonlySet<string> = new Set();
// Threads with a message being edited, by how many cards are editing.
const edits = new Map<string, number>();
const listeners = new Set<() => void>();

// Survives a reload of the tab. Storage can be missing or full; the drafts
// then last as long as the page.
function store(id: string, text: string): void {
  try {
    if (text) sessionStorage.setItem(PREFIX + id, text);
    else sessionStorage.removeItem(PREFIX + id);
  } catch {}
}

try {
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (key?.startsWith(PREFIX))
      drafts.set(key.slice(PREFIX.length), sessionStorage.getItem(key) ?? "");
  }
  replying = held = new Set(drafts.keys());
} catch {}

const notify = () => {
  for (const l of listeners) l();
};

function setReplying(next: ReadonlySet<string>): void {
  replying = next;
  updateHeld();
}

function updateHeld(): void {
  const next = new Set([...replying, ...edits.keys()]);
  if (next.size !== held.size || [...next].some((id) => !held.has(id))) held = next;
}

/** Holds the thread while one of its messages is edited, until the returned function is called. */
export function holdForEdit(threadId: string): () => void {
  const change = (by: number) => {
    const n = (edits.get(threadId) ?? 0) + by;
    if (n > 0) edits.set(threadId, n);
    else edits.delete(threadId);
    updateHeld();
    notify();
  };
  change(1);
  return () => change(-1);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const getDraft = (threadId: string): string => drafts.get(threadId) ?? "";
export const heldThreads = (): ReadonlySet<string> => held;

/** Emptying a draft keeps the thread held: the user may be about to retype it. */
export function setDraft(threadId: string, text: string): void {
  if (text) drafts.set(threadId, text);
  else drafts.delete(threadId);
  store(threadId, text);
  if (text && !replying.has(threadId)) setReplying(new Set([...replying, threadId]));
  notify();
}

/** Lets the thread go once its reply is sent or its box left; does nothing while it has text. */
export function releaseDraft(threadId: string): void {
  if (getDraft(threadId).trim() || !replying.has(threadId)) return;
  drafts.delete(threadId);
  store(threadId, "");
  setReplying(new Set([...replying].filter((id) => id !== threadId)));
  notify();
}

/** What's left in a box after `sent` went out: anything typed while it was sending. */
export const afterSend = (now: string, sent: string): string =>
  now.startsWith(sent) ? now.slice(sent.length).trimStart() : now;

export const useDraft = (threadId: string | undefined): string =>
  useSyncExternalStore(subscribe, () => (threadId ? getDraft(threadId) : ""));

export const useHeldThreads = (): ReadonlySet<string> =>
  useSyncExternalStore(subscribe, heldThreads);

/** The held threads with a reply being typed, without those only being edited. */
export const useReplyingThreads = (): ReadonlySet<string> =>
  useSyncExternalStore(subscribe, () => replying);
