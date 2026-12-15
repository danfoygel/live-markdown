// Types shared by the server, the web app and the CLI.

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
  /** Short human label, e.g. "Claude edit" or "Pushed to Notion" */
  label?: string;
};

export type Commit = {
  hash: string;
  short: string;
  subject: string;
  when: string;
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

export type CommentMessage = { id: string; author: "you" | "claude"; body: string; ts: string };

export type ThreadState = "waiting" | "delivered" | "working" | "replied" | "resolved";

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
  createdAt: string;
  updatedAt: string;
};

export type PangramWindow = {
  start: number;
  end: number;
  score: number;
  label?: string;
  confidence?: string;
};

export type PangramResult = {
  hash: string;
  verdict: string;
  fractionAi: number;
  fractionAiAssisted: number;
  fractionHuman: number;
  checkedAt: string;
  windows: PangramWindow[] | null;
  words: number;
  /** The text that was scored (stored for the latest check only) */
  text?: string;
  /** Only the stretch around an edit was re-scored and spliced in */
  partial?: boolean;
  /** Words actually sent to Pangram (0 when a stored result was reused) */
  billedWords?: number;
};

// Per-file record: the latest full-document check (with windows, for
// highlighting) plus a short score history for the trend line, and the
// sections excluded from scoring.
export type PangramFile = {
  latest: PangramResult | null;
  history: {
    hash: string;
    verdict: string;
    fractionAi: number;
    checkedAt: string;
    words: number;
    partial?: boolean;
    billedWords?: number;
  }[];
  excluded: string[];
};

export type SyncTarget = "notion" | "gdoc";

export type SyncLink = {
  target: SyncTarget;
  id: string;
  url: string;
  title: string;
  lastPush?: { at: string; localHash: string; snapshot?: string; remote: string };
};

// Server -> editor websocket messages.
export type ServerEvent =
  | { type: "file"; path: string; text: string; hash: string; author: Author; snapshot?: string }
  | { type: "threads"; path: string; threads: Thread[] }
  // Which files a Claude session watches: `all` when one watches every file.
  | { type: "claude"; all: boolean; files: string[] }
  | { type: "history"; path: string }
  | { type: "pangram"; path: string; file: PangramFile };
