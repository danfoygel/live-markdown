// Edit and review modes: whose changes go straight into a doc, whose wait as
// proposals (shared/proposals.ts), and what happens to those. Modes and open
// proposals live in the doc's companion file, so they're committed with it and
// need a git repo; anywhere else both parties are in edit mode.
//
// This module reads and changes that state. Telling Claude and the open tabs
// about it is server.ts's.

import {
  after as justAfter,
  diffTexts,
  type LogEvent,
  modesOf,
  proposalsOf,
  type Splice,
  withProposals,
} from "../shared/companion";
import {
  anchorAt,
  applyChanges,
  changesBetween,
  draftOf,
  follow,
  locate,
  overlaps,
  pin,
  placed,
  saveDraft,
  spliceOf,
  type Change,
} from "../shared/proposals";
import type { FileInfo, Mode, Modes, Party, Proposal, ProposalView, ReviewState } from "../shared/types";
import * as comments from "./comments";
import { placeOf, readCompanion, updateCompanion } from "./companion";
import { readInfo, writeIfUnchanged } from "./files";
import { randomId, sha1 } from "./store";

/** A request that can't be done as asked. The message is for whoever asked. */
export class ReviewError extends Error {}

export const MODES: Mode[] = ["edit", "review", "comment"];
const NEEDS_REPO = "Review and comment modes need a git repo, and this file isn't in one.";

const eventsOf = (path: string): LogEvent[] => {
  const place = placeOf(path);
  return (place && readCompanion(place.file)?.events) ?? [];
};

export const modes = (path: string): Modes => modesOf(eventsOf(path));
export const openProposals = (path: string): Proposal[] => proposalsOf(eventsOf(path));
const by = (who: Party) => (p: Proposal) => p.by === who;

/** Identifies the version of a proposal Claude has been told of. */
export const versionOf = (p: Proposal) => sha1(`${p.before}\0${p.after}`).slice(0, 12);

function change(path: string, fn: (events: LogEvent[]) => LogEvent[]): void {
  const place = placeOf(path);
  if (!place) throw new ReviewError(NEEDS_REPO);
  updateCompanion(place, fn);
}

type Settled = Parameters<typeof withProposals>[2];
function store(path: string, open: Proposal[], settled: Settled = []): void {
  if (!open.length && !settled.length) return;
  change(path, (events) => withProposals(events, open, settled));
  comments.remember(path);
}

/** What the editor shows: the file with the user's pending changes, and a hash of both. */
export function editorInfo(path: string): FileInfo {
  const info = readInfo(path);
  const text = draftOf(info.text, openProposals(path).filter(by("you")));
  return text === info.text ? info : { ...info, text, hash: sha1(`${info.text}\0${text}`) };
}

/** Where a proposal is in what the editor shows: the file's offset, moved by the user's changes before it. */
export function draftOffset(path: string, p: Proposal): number {
  const { text } = readInfo(path);
  const { from, to } = locate(text, p) ?? pin(text, p);
  return placed(text, openProposals(path).filter(by("you")))
    // In the order placed() applies them: at the same spot, additions come first.
    .filter((x) => x.p.id !== p.id && (x.from < from || (x.from === from && x.to < to)))
    .reduce((at, x) => at + x.after.length - (x.to - x.from), from);
}

export function setMode(path: string, who: Party, mode: Mode): void {
  if (!placeOf(path)) throw new ReviewError(NEEDS_REPO);
  const now = modes(path);
  if (now[who] === mode) return;
  change(path, (events) => {
    const had = events.find((e) => e.type === "modes");
    const ts = had?.ts ?? new Date().toISOString();
    return [
      ...events.filter((e) => e !== had),
      {
        id: "modes",
        ts,
        ...(had ? { upd: justAfter(had.upd ?? had.ts) } : {}),
        type: "modes",
        ...now,
        [who]: mode,
      } as LogEvent,
    ];
  });
}

// ---------------------------------------------------------------------------
// The file changing
// ---------------------------------------------------------------------------

/**
 * Moves the open proposals along with the file, which `splices` changed.
 * Returns Claude's that this put out of date.
 */
function followChange(path: string, was: string, now: string, splices: Splice[]): Proposal[] {
  const open = openProposals(path);
  if (!open.length) return [];
  store(path, follow(was, now, splices, open));
  return open.filter((p) => p.by === "claude" && locate(was, p) && !stillThere(path, now, p.id));
}
const stillThere = (path: string, text: string, id: string) =>
  openProposals(path).some((p) => p.id === id && locate(text, p));

/** The file changed on disk, not through the editor. */
export const fileChanged = (path: string, was: string, now: string) =>
  followChange(path, was, now, diffTexts(was, now));

export type Written = { text: string; hash: string; stale: Proposal[] };

function write(path: string, info: FileInfo, changes: Change[]): Written {
  const text = applyChanges(info.text, changes);
  const r = writeIfUnchanged(path, text, info.hash);
  if ("conflict" in r) throw new ReviewError("The file changed just now. Try again.");
  return { text, hash: r.hash, stale: followChange(path, info.text, text, changes.map(spliceOf)) };
}

/**
 * Saves what the editor shows. In edit mode it goes in the file, except for
 * text that was already waiting for approval; in review mode all of it becomes
 * proposals. `written` is set when the file changed.
 */
export function save(
  path: string,
  draft: string,
  baseHash: string,
): { conflict: FileInfo } | { hash: string; written: Written | null } {
  const info = readInfo(path);
  const shown = editorInfo(path);
  const mode = modes(path).you;
  const mine = openProposals(path).filter(by("you"));
  if (mode === "edit" && !mine.length) {
    const r = writeIfUnchanged(path, draft, baseHash);
    if ("conflict" in r) return r;
    const stale = fileChanged(path, info.text, draft);
    return { hash: r.hash, written: { text: draft, hash: r.hash, stale } };
  }
  if (shown.hash !== baseHash) return { conflict: shown };
  if (mode === "comment" && draft !== shown.text)
    throw new ReviewError("You're in comment mode on this file, so its text can't be changed.");
  const r = saveDraft(info.text, draft, mine, mode, (a) => create("you", a));
  let written: Written | null = null;
  if (r.text !== info.text) {
    const w = writeIfUnchanged(path, r.text, info.hash);
    if ("conflict" in w) return { conflict: editorInfo(path) };
    const theirs = openProposals(path).filter(by("claude"));
    store(path, follow(info.text, r.text, r.splices, theirs));
    const stale = theirs.filter((p) => locate(info.text, p) && !stillThere(path, r.text, p.id));
    written = { text: r.text, hash: w.hash, stale };
  }
  store(path, r.mine, r.withdrawn.map((p) => ({ id: p.id, state: "withdrawn" as const })));
  return { hash: editorInfo(path).hash, written };
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

function create(who: Party, a: Omit<Proposal, "id" | "by" | "createdAt" | "updatedAt">): Proposal {
  const now = new Date().toISOString();
  return { id: randomId("p"), by: who, ...a, createdAt: now, updatedAt: now };
}

const docs = new Map<string, string>();

/** The doc an open proposal is on. */
export function find(id: string): { path: string; p: Proposal } {
  const known = docs.get(id);
  for (const path of new Set([...(known ? [known] : []), ...comments.docs()])) {
    const p = openProposals(path).find((x) => x.id === id);
    if (p) {
      docs.set(id, path);
      return { path, p };
    }
  }
  throw new ReviewError(`no open proposal ${id}: it was approved, rejected or withdrawn`);
}

/** Where a passage quoted from the file is. It has to be there exactly once. */
function passage(text: string, quote: string): { from: number; to: number } {
  if (!quote) {
    if (text.trim()) throw new ReviewError("quote the passage to change: only an empty file has none");
    return { from: 0, to: text.length };
  }
  const from = text.indexOf(quote);
  if (from < 0)
    throw new ReviewError(
      "that passage isn't in the file. Quote it exactly as it is in the markdown, line breaks and syntax included",
    );
  if (text.indexOf(quote, from + 1) >= 0)
    throw new ReviewError("that passage is in the file more than once; quote more of it so it matches once");
  return { from, to: from + quote.length };
}

/** Claude proposes a change, or, with `update`, writes one of its proposals anew. */
export function propose(path: string, quote: string, after: string, why?: string, update?: string): Proposal {
  const { text } = readInfo(path);
  const at = passage(text, quote);
  // Taking out whole paragraphs takes the blank line after them along.
  if (!after && at.to > at.from && /(^|\n\n)$/.test(text.slice(0, at.from))) {
    const gap = /^\n\n+/.exec(text.slice(at.to));
    if (gap) at.to += gap[0].length;
  }
  return add(path, text, [{ ...at, after }], why, update)[0];
}

/** Claude proposes everything that differs between the file and `text`. */
export function proposeAll(path: string, text: string, why?: string): Proposal[] {
  const file = readInfo(path).text;
  const changes = changesBetween(file, text);
  if (!changes.length) throw new ReviewError("nothing differs from the file");
  return add(path, file, changes, why);
}

function add(path: string, text: string, changes: Change[], why?: string, update?: string): Proposal[] {
  if (modes(path).claude === "comment")
    throw new ReviewError("you're in comment mode on this file: say it in a thread instead");
  const mine = openProposals(path).filter(by("claude"));
  const was = update ? mine.find((p) => p.id === update) : undefined;
  if (update && !was) throw new ReviewError(`${update} isn't an open proposal of yours on this file`);
  const made = changes.map((c) => {
    const a = { ...anchorAt(text, c.from, c.to), after: c.after };
    if (a.before === a.after) throw new ReviewError("the new text is the same as the old");
    for (const p of mine) {
      const at = p !== was && locate(text, p);
      if (at && overlaps(at, c))
        throw new ReviewError(`that overlaps your open proposal ${p.id}. Change that one instead: propose --update ${p.id} ...`);
    }
    return was ? { ...was, ...a, why: why ?? was.why } : create("claude", { ...a, why });
  });
  store(path, made);
  return made;
}

/** Changed characters a small fix may have. Past that it's not a typo. */
const SMALL = 40;

/** Claude's way to fix a typo without a proposal, in review mode only. */
export function smallFix(path: string, quote: string, after: string): Written {
  const mode = modes(path).claude;
  if (mode === "edit") throw new ReviewError("you're in edit mode on this file: use the Edit tool");
  if (mode === "comment")
    throw new ReviewError("you're in comment mode on this file: say it in a thread instead");
  const info = readInfo(path);
  const at = passage(info.text, quote);
  const size = diffTexts(quote, after).reduce((n, [, del, ins]) => n + del + ins.length, 0);
  if (!size) throw new ReviewError("the new text is the same as the old");
  if (size > SMALL || quote.split("\n").length !== after.split("\n").length)
    throw new ReviewError("that's more than a small fix, so propose it instead: propose <file.md> \"<old>\" \"<new>\"");
  return write(path, info, [{ ...at, after }]);
}

const mustBeCurrent = (path: string, p: Proposal) => {
  const info = readInfo(path);
  const at = locate(info.text, p);
  if (at) return { info, at };
  const now = pin(info.text, p);
  throw new ReviewError(
    `${p.id} is out of date: its passage changed after it was written, so it can't be approved until ${p.by === "you" ? "the user updates" : "Claude updates"} it. The text there now: "${info.text.slice(now.from, now.to)}"`,
  );
};

/**
 * Puts a proposal in the file. That's the other party's call, unless its
 * author is in edit mode by now, when they could make the change directly.
 */
export function approve(path: string, p: Proposal, who: Party): Written {
  if (p.by === who && modes(path)[who] !== "edit")
    throw new ReviewError(who === "claude" ? "only the user can approve your proposal" : "Claude approves your changes");
  const { info, at } = mustBeCurrent(path, p);
  if (who === "claude" && p.by === "you" && p.told !== versionOf(p))
    throw new ReviewError(`the user has changed ${p.id} since you were told of it. Read it again (show ${p.id}), then decide`);
  const w = write(path, info, [{ ...at, after: p.after }]);
  store(path, [], [{ id: p.id, state: "approved" }]);
  return { ...w, stale: w.stale.filter((x) => x.id !== p.id) };
}

export const settle = (path: string, p: Proposal, state: "rejected" | "withdrawn") =>
  store(path, [], [{ id: p.id, state }]);

/** The user puts an out-of-date change of theirs over the text there now. */
export function renew(path: string, p: Proposal): void {
  const { text } = readInfo(path);
  if (locate(text, p)) return;
  const at = pin(text, p);
  const mine = openProposals(path).filter((x) => x.by === p.by && x.id !== p.id);
  if (mine.some((x) => overlaps(locate(text, x) ?? { from: -1, to: -1 }, at)))
    throw new ReviewError("You have another change waiting on that text. Settle that one first.");
  // Where a passage was deleted, its neighbours now touch.
  const gap = at.from === at.to && p.after ? /^\n*/.exec(text.slice(at.from))![0] : "";
  const after = at.from === at.to && !gap && at.from < text.length ? `${p.after.replace(/\n+$/, "")}\n\n` : p.after;
  const next = { ...p, ...anchorAt(text, at.from, at.to), after };
  if (next.before === next.after) settle(path, p, "withdrawn");
  else store(path, [next]);
}

export const link = (path: string, p: Proposal, thread: string) => store(path, [{ ...p, thread }]);

/** The user's changes Claude hasn't been told of, as they now read. Out-of-date ones wait for the user. */
export function untold(path: string): Proposal[] {
  const { text } = readInfo(path);
  return openProposals(path).filter((p) => p.by === "you" && p.told !== versionOf(p) && locate(text, p));
}
/** Marks these versions told, or, when nobody got them, as `told` said before. */
export function setTold(path: string, ps: Proposal[], told: (p: Proposal) => string | undefined): void {
  const ids = new Map(ps.map((p) => [p.id, p]));
  store(
    path,
    openProposals(path).flatMap((p) => (ids.has(p.id) ? [{ ...p, told: told(ids.get(p.id)!) }] : [])),
  );
}

// ---------------------------------------------------------------------------
// Edits that got past Claude's mode
// ---------------------------------------------------------------------------

// The file changed on disk while Claude wasn't in edit mode. That may be
// Claude, through the shell, or the user in another app, so it's shown to the
// user with an Undo and never reverted here. Kept until they answer.
type Outside = { edits: { was: string; now: string }[]; before: string | null };
const outside = new Map<string, Outside>();

export function noteOutside(path: string, was: string, now: string, before: string | null): void {
  const o = outside.get(path) ?? { edits: [], before };
  o.edits.push({ was, now });
  outside.set(path, o);
}
export const keepOutside = (path: string) => outside.delete(path);

/** Takes those edits back out, leaving anything done since. */
export function undoOutside(path: string): Written | null {
  const o = outside.get(path);
  if (!o) return null;
  const info = readInfo(path);
  let text = info.text;
  for (const { was, now } of [...o.edits].reverse()) {
    const back = changesBetween(now, was).map((c) => {
      const at = locate(text, anchorAt(now, c.from, c.to));
      if (!at)
        throw new ReviewError("That text has changed since, so it can't be undone in one step. Use View changes.");
      return { ...at, after: c.after };
    });
    text = applyChanges(text, back);
  }
  outside.delete(path);
  if (text === info.text) return null;
  return write(path, info, changesBetween(info.text, text));
}

// ---------------------------------------------------------------------------

export function reviewState(path: string): ReviewState {
  const file = readInfo(path).text;
  const o = outside.get(path);
  const proposals = openProposals(path).map((p): ProposalView => {
    docs.set(p.id, path);
    const at = locate(file, p);
    if (at) return { ...p, at: at.from };
    const near = pin(file, p);
    return { ...p, at: near.from, now: file.slice(near.from, near.to) };
  });
  return {
    modes: modes(path),
    available: placeOf(path) !== null,
    proposals,
    file,
    outside: o ? { count: o.edits.length, before: o.before } : null,
  };
}

// ---------------------------------------------------------------------------
// What Claude reads
// ---------------------------------------------------------------------------

/** Claude's mode, which goes near the top of everything it's sent. */
export function modeLine(path: string, cli: string): string {
  const mode = modes(path).claude;
  if (mode === "edit") return "Your mode on this file: edit. Your changes land in it directly.";
  if (mode === "comment")
    return `Your mode on this file: comment. Don't change its text, whatever the instructions below say about editing: say what you'd change in a thread instead (\`${cli} reply\` or \`${cli} comment\`).`;
  return `Your mode on this file: review. Don't edit it, whatever the instructions below say about editing: propose each change with \`${cli} propose ${path} "<old markdown>" "<new markdown>"\`, and it waits for the user's approval. A thread that asked for a change stays open until they approve it. Only a small fix that doesn't change the meaning, such as a typo, may go in directly: \`${cli} fix ${path} "<old>" "<new>"\`.`;
}

const block = (label: string, text: string) =>
  text.trim() ? [`${label}:`, ...text.replace(/^\n+|\n+$/g, "").split("\n").map((l) => `  | ${l}`)] : [];

/** One proposal in full, for Claude. */
export function describe(path: string, p: Proposal): string[] {
  const { text } = readInfo(path);
  const at = locate(text, p);
  const near = at ?? pin(text, p);
  const kind = !p.before.trim() ? "adds text" : !p.after.trim() ? "deletes text" : "changes text";
  const line = text.slice(0, near.from).split("\n").length;
  return [
    `${p.id} (${p.by === "you" ? "the user's" : "yours"}, line ${line}, ${kind}${at ? "" : ", OUT OF DATE"})`,
    ...(!p.before.trim() ? [`After: "${p.prefix.trim().split("\n").at(-1) ?? ""}"`] : []),
    ...block(at ? "Now" : "Written against", p.before),
    ...(at ? [] : block("The text there now", text.slice(near.from, near.to))),
    ...block("Proposed", p.after),
    ...(p.why ? [`Why: ${p.why}`] : []),
  ];
}

export function formatProposalsForClaude(path: string, display: string, ps: Proposal[], cli: string): string {
  return [
    `[editor] The user proposed ${ps.length === 1 ? "a change" : `${ps.length} changes`} to ${display}. They're in review mode, so nothing is in the file until you approve it.`,
    `File: ${path}`,
    ...ps.flatMap((p) => ["", ...describe(path, p)]),
    "",
    `To handle: check each against the rest of the doc (a term, number, step or claim elsewhere that it contradicts or breaks), then do one of these:`,
    `- Approve it, which puts it in the file: \`${cli} approve <id>\`. It's the user's writing, so approve unless something is wrong. Don't hold out for wording you'd prefer.`,
    `- Reject it, always with the reason, which starts a thread: \`${cli} reject <id> "<reason>"\``,
    `- Ask about it, and leave it open: \`${cli} reply <id> "<question>"\``,
    `If the text looks half-written, leave it: they may still be typing, and you'll be told again once it changes. If one is a request addressed to you, not text for the doc, reject it saying you'll handle it, and treat it like a comment. If approving one leaves something else in the file to fix, make that change the way your own mode allows.`,
  ].join("\n");
}

export function formatRejectionForClaude(path: string, display: string, p: Proposal, reason: string): string {
  return [
    `[editor] The user rejected your proposal ${p.id} on ${display}`,
    `Reason: ${reason}`,
    `File: ${path}`,
    ...block("The text", p.before),
    ...block("You proposed", p.after),
    `To handle: the file is unchanged. If the reason asks for a different version, propose that. Otherwise do nothing, and don't propose the same thing again.`,
  ].join("\n");
}

export function formatModeForClaude(path: string, display: string): string {
  return [
    `[editor] The user set your mode on ${display} to ${modes(path).claude}`,
    `File: ${path}`,
    `To handle: work this way on the file from now on. Nothing else to do.`,
  ].join("\n");
}
