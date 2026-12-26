// Types shared by the server, the web app and the CLI.

/** The comment the 👍 button over a selection posts. */
export const THUMBS_UP = "👍";

export type Author = "you" | "claude" | "external";

export type FileInfo = {
  /** Absolute path on disk */
  path: string;
  /** Path relative to the git repo root, or the absolute path outside a repo */
  display: string;
  text: string;
  hash: string;
  repoRoot: string | null;
};

export type Snapshot = {
  id: string;
  ts: string;
  author: Author;
  hash: string;
  /** Short human label, e.g. "Claude edit" or "Restored the last commit" */
  label?: string;
};

export type Commit = {
  hash: string;
  short: string;
  subject: string;
  /** How long ago, in words */
  when: string;
  /** When, as an ISO time */
  at: string;
  author: string;
  path: string;
};

export type Anchor = {
  /** The selected text, as rendered (no markdown syntax) */
  exact: string;
  prefix: string;
  suffix: string;
  /** Offset hint into the rendered plain text, for disambiguation */
  start: number;
  /**
   * Text the diff view showed as removed, when the comment covers some. With
   * an empty `exact`, the comment is on removed text only, and prefix and
   * suffix mark the spot it was removed from.
   */
  removed?: string;
  /** The version the diff compared against, e.g. "the last commit" */
  removedFrom?: string;
};

export type CommentMessage = {
  id: string;
  author: "you" | "claude";
  body: string;
  ts: string;
  /** The user's thumbs-up on one of Claude's messages: their go-ahead for what it proposed */
  reaction?: "up";
};

export type ThreadState = "waiting" | "delivered" | "working" | "replied" | "resolved";

export type PendingEdit = {
  /** Each edited message, and what it said when Claude last got it */
  edits: { id: string; was: string }[];
  /** Nothing but the edits is unsent: the latest message has already gone to Claude */
  only: boolean;
};

export type Thread = {
  id: string;
  path: string;
  anchor: Anchor;
  messages: CommentMessage[];
  state: ThreadState;
  /** Snapshot id of the file when the latest user message was sent */
  baseSnapshot?: string;
  /** Claude reacted with a check mark: the request is done, no reply needed */
  done?: boolean;
  /** The user's edits to their messages that haven't been sent to Claude yet */
  pendingEdit?: PendingEdit;
  createdAt: string;
  updatedAt: string;
};

/** One notice to Claude: when a session's inbox took it, and when Claude read it. */
export type Delivery = { sentAt: string; seenAt?: string };

export type Deliveries = {
  /** The latest notice about each thread or proposal, by its id */
  threads: Record<string, Delivery>;
  /** The latest notice about the user's direct edits */
  edit: Delivery | null;
  /** Since when notices have gone unread, or null */
  unseenSince: string | null;
};

/** What a doc's companion file holds (server/companion.ts). */
export type Companion = {
  /** Its path in the repo */
  file: string;
  /** Whether that includes history, or null when the user hasn't been asked */
  history: boolean | null;
  /** Whether the file is there yet */
  exists: boolean;
  /** Resolved threads that saying no to history would remove */
  resolved: number;
  /** Versions saved on this machine before the current one, which a yes can add */
  versions: number;
  /** Claude passed on a yes, which counts once the user confirms it in the editor */
  requested: boolean;
};

/**
 * What a party's changes do to a doc: land in the file, wait as proposals for
 * the other party to approve, or aren't allowed (threads only).
 */
export type Mode = "edit" | "review" | "comment";
export type Party = "you" | "claude";
export type Modes = Record<Party, Mode>;

/** A change waiting for the other party's approval (shared/proposals.ts). */
export type Proposal = {
  id: string;
  by: Party;
  /** The passage's markdown when this was written, and what it would become */
  before: string;
  after: string;
  /** The markdown on each side of the passage, and where it started */
  prefix: string;
  suffix: string;
  start: number;
  /** Claude's reason for the change */
  why?: string;
  /** The thread it's being discussed in */
  thread?: string;
  /** Which version of `after` Claude was last told of, for one of the user's */
  told?: string;
  createdAt: string;
  updatedAt: string;
};

/** A proposal as the editor shows it. */
export type ProposalView = Proposal & {
  /** Where its passage is in the file, or near where it was when out of date */
  at: number;
  /** Set when it's out of date: the text there now */
  now?: string;
};

export type ReviewState = {
  modes: Modes;
  /** Proposals need the companion file, so a doc outside a git repo has only edit mode */
  available: boolean;
  proposals: ProposalView[];
  /** The file as it is on disk, without the user's pending changes */
  file: string;
  /** Changes made on disk while Claude wasn't in edit mode, not yet dealt with */
  outside: { count: number; before: string | null } | null;
};

/** A comments file whose doc is gone, offered to a doc that has no comments. */
export type OrphanedComments = {
  /** The old doc's path in the repo */
  path: string;
  threads: number;
  /** They come with a full history, so attaching them starts one for this doc */
  history: boolean;
  /** Some of its comments quote text that is in this doc */
  matches: boolean;
};

// Server -> editor websocket messages.
export type ServerEvent =
  | { type: "file"; path: string; text: string; hash: string; author: Author; snapshot?: string; quiet?: boolean }
  // `text` in a file event is what the editor shows: the file with the user's own proposals applied.
  // `quiet` marks one that came from approving or rejecting, which isn't an outside edit.
  | { type: "review"; path: string; review: ReviewState; news?: string }
  | { type: "threads"; path: string; threads: Thread[] }
  | { type: "deliveries"; path: string; deliveries: Deliveries }
  // Which files a Claude session watches: `all` when one watches every file.
  | { type: "claude"; all: boolean; files: string[] }
  | { type: "history"; path: string };
