// Comment cards for the right margin. Kept deliberately plain (Jesse,
// 2026-09-27): the whole thread, a check-mark resolve button, a small
// "✓ Claude" reaction when Claude marked the request done, and a compact
// reply box. No status chips, no quoted highlight, no delete or
// view-changes buttons.

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

// Reply boxes grow with their text up to this height, then scroll.
const COMPOSER_MAX_PX = 220;
import type { CommentMessage, Deliveries, Thread } from "../../shared/types";
import {
  afterSend,
  getDraft,
  holdForEdit,
  releaseDraft,
  setDraft,
  useDraft,
  useHeldThreads,
  useReplyingThreads,
} from "../lib/drafts";
import { emojiNamed, emojiQuery, searchEmoji } from "../lib/emoji";
import { EmojiMenu } from "./EmojiMenu";

/** What's known about each thread's latest notice to Claude (server/events.ts). */
export const DeliveryContext = createContext<Deliveries["threads"]>({});

export function ago(ts: string): string {
  const s = (Date.now() - new Date(ts).getTime()) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
}

// A reply box with a small send button inside its bottom-right corner.
// ↵ sends and ⇧↵ adds a line break (Jesse, 2026-10-05; ⌘↵ still sends too),
// Esc cancels (for a new comment or an edit). Typing ":" and a name offers emojis:
// while the list is open, ↑↓ move in it, ↵ or Tab picks, and Esc closes only the list.
function Composer(props: {
  placeholder: string;
  autoFocus?: boolean;
  /** The thread being replied to: its text is kept in lib/drafts.ts, not in this box */
  threadId?: string;
  /** The text to start from, when editing a message. It stays in the box after sending. */
  initial?: string;
  /** Rejects when it wasn't sent; the text then stays in the box */
  onSubmit: (body: string) => Promise<void>;
  onCancel?: () => void;
  /** Cancel when focus moves elsewhere on the page with nothing changed (a new comment, an edit) */
  cancelIfLeftUnchanged?: boolean;
}) {
  const { threadId } = props;
  const initial = props.initial ?? "";
  const [local, setLocal] = useState(initial);
  const draft = useDraft(threadId);
  const value = threadId ? draft : local;
  const setValue = (v: string) => (threadId ? setDraft(threadId, v) : setLocal(v));
  const latest = useRef(value);
  latest.current = value;
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!props.autoFocus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [props.autoFocus]);
  // Auto-grow: measure the text's full height on every change.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const h = Math.min(el.scrollHeight, COMPOSER_MAX_PX);
    el.style.height = `${h}px`;
    el.style.overflowY = el.scrollHeight > COMPOSER_MAX_PX ? "auto" : "hidden";
  }, [value]);
  // The cursor, or null when text is selected or the box isn't focused.
  const [caret, setCaret] = useState<number | null>(null);
  const [picked, setPicked] = useState(0);
  // Where the ":" that Esc closed the list for is, so typing on doesn't reopen it.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const menuId = useId();
  const typed = caret === null ? null : emojiQuery(value, caret);
  const from = typed?.from ?? null;
  const query = typed?.query ?? null;
  const matches = useMemo(() => (query === null ? [] : searchEmoji(query)), [query]);
  const menuOpen = matches.length > 0 && from !== dismissed;
  useEffect(() => setPicked(0), [from, query]);
  useEffect(() => {
    if (from === null && caret !== null) setDismissed(null);
  }, [from, caret]);
  const trackCaret = (el: HTMLTextAreaElement) =>
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  // Replaces the ":name" at the cursor. Typed through the browser, so ⌘Z undoes it.
  const insertEmoji = (text: string) => {
    const el = ref.current;
    if (!el || !typed || caret === null) return;
    el.focus();
    el.setSelectionRange(typed.from, caret);
    document.execCommand("insertText", false, text);
  };
  const submit = async () => {
    if (!value.trim() || sending) return;
    setSending(true);
    try {
      await props.onSubmit(value.trim());
      if (props.initial === undefined)
        setValue(afterSend(threadId ? getDraft(threadId) : latest.current, value));
      if (threadId) releaseDraft(threadId);
    } catch {
      // Not sent: the text stays, and the caller has shown the error.
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="composer">
      <textarea
        ref={ref}
        value={value}
        placeholder={props.placeholder}
        rows={1}
        aria-autocomplete="list"
        aria-controls={menuOpen ? menuId : undefined}
        aria-activedescendant={menuOpen ? `${menuId}-${picked}` : undefined}
        onChange={(e) => {
          setValue(e.target.value);
          trackCaret(e.target);
        }}
        onSelect={(e) => trackCaret(e.currentTarget)}
        onBlur={() => {
          setCaret(null);
          if (!props.cancelIfLeftUnchanged && !threadId) return;
          // Once the focus has landed: switching to another app leaves this box
          // focused, so only a click elsewhere on the page closes it (Jesse,
          // 2026-10-15). Changed text is never thrown away.
          setTimeout(() => {
            const el = ref.current;
            if (threadId && (!el || document.activeElement !== el)) releaseDraft(threadId);
            if (!props.cancelIfLeftUnchanged) return;
            if (el && document.activeElement !== el && el.value.trim() === initial) props.onCancel?.();
          }, 0);
        }}
        onKeyDown={(e) => {
          const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing;
          if (menuOpen && plain && !e.shiftKey) {
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            const pick = e.key === "Enter" || e.key === "Tab";
            if (step || pick || e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (step) setPicked((picked + step + matches.length) % matches.length);
              else if (pick) insertEmoji(`${matches[picked]!.emoji} `);
              else setDismissed(from);
              return;
            }
          }
          // The second colon of ":tada:" turns the name into its emoji.
          const closed = e.key === ":" && plain && query ? emojiNamed(query) : undefined;
          if (closed) {
            e.preventDefault();
            insertEmoji(closed);
          }
          // Skip Enter while an IME is composing, so confirming a candidate
          // doesn't send the comment.
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
          if (e.key === "Escape") props.onCancel?.();
          e.stopPropagation();
        }}
      />
      <button
        className="send-btn"
        title={props.initial === undefined ? "Send (↵)" : "Save (↵)"}
        aria-label={props.initial === undefined ? "Send" : "Save"}
        disabled={!value.trim() || sending}
        onClick={() => void submit()}
      >
        ↑
      </button>
      {menuOpen && ref.current && (
        <EmojiMenu
          id={menuId}
          anchor={ref.current}
          items={matches}
          index={picked}
          onPick={(item) => insertEmoji(`${item.emoji} `)}
        />
      )}
    </div>
  );
}

// Small avatars beside the author names: a person for you, the Claude
// spark for Claude.
export function PersonIcon() {
  return (
    <span className="avatar you" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="10" height="10">
        <circle cx="8" cy="5.2" r="3" fill="currentColor" />
        <path d="M2.2 15c0-3.3 2.6-5.6 5.8-5.6s5.8 2.3 5.8 5.6z" fill="currentColor" />
      </svg>
    </span>
  );
}

export function ClaudeIcon() {
  return (
    <span className="avatar claude" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="14" height="14">
        {Array.from({ length: 12 }, (_, i) => (
          <rect
            key={i}
            x="10.9"
            y={i % 2 ? 4.2 : 1.6}
            width="2.2"
            height={i % 2 ? 7.8 : 10.4}
            rx="1.1"
            transform={`rotate(${i * 30} 12 12)`}
            fill="currentColor"
          />
        ))}
      </svg>
    </span>
  );
}

// The collapsed form of a thread in the narrow layout: a small speech
// bubble in the right gutter, green once Claude marked it done.
export function CommentMarker(props: { thread: Thread; onOpen: () => void }) {
  const t = props.thread;
  const n = t.messages.length;
  const unsent = useReplyingThreads().has(t.id);
  return (
    <button
      className={`comment-marker${t.done ? " done" : ""}`}
      title={`${n} message${n === 1 ? "" : "s"}${unsent ? ", and a reply you haven't sent" : ""}. Click to open.`}
      aria-label="Open comment"
      onMouseDown={(e) => {
        e.preventDefault();
        props.onOpen();
      }}
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path
          d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 13 11.5H7.5L4.5 14v-2.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5z"
          fill="currentColor"
        />
      </svg>
      {n > 1 && <span className="marker-count">{n}</span>}
    </button>
  );
}

export function NewCommentCard(props: {
  listening: boolean;
  onSubmit: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  return (
    <div className="thread-card active new">
      <Composer
        autoFocus
        cancelIfLeftUnchanged
        placeholder={
          props.listening
            ? "Comment, or ask Claude to change this"
            : "Comment (no Claude session is watching)"
        }
        onSubmit={props.onSubmit}
        onCancel={props.onCancel}
      />
    </div>
  );
}

export function ThreadCard(props: {
  thread: Thread;
  active: boolean;
  onActivate: () => void;
  onReply: (body: string) => Promise<void>;
  onResolve: (resolved: boolean) => void;
  onReact?: (messageId: string, on: boolean) => void;
  /** Saves new text for one of the user's own messages */
  onEdit?: (messageId: string, body: string) => Promise<void>;
}) {
  const t = props.thread;
  const resolved = t.state === "resolved";
  // Whether Claude has your last message: only while it's waiting on Claude,
  // and only for a notice sent since you wrote it. A waiting thread has
  // something unsent, such as an edit to a message Claude already read.
  const delivery = useContext(DeliveryContext)[t.id];
  const last = t.messages[t.messages.length - 1];
  const sent =
    !resolved &&
    !t.done &&
    t.state !== "waiting" &&
    last?.author === "you" &&
    delivery &&
    delivery.sentAt >= last.ts
      ? delivery
      : null;
  const held = useHeldThreads().has(t.id);
  const replying = useReplyingThreads().has(t.id);
  const [editing, setEditing] = useState<string | null>(null);
  const [editFailed, setEditFailed] = useState(false);
  // Claude can resolve the thread during an edit, too.
  useEffect(() => (editing !== null ? holdForEdit(t.id) : undefined), [editing, t.id]);
  const stopEditing = () => {
    setEditing(null);
    setEditFailed(false);
  };
  // The box stays open, with the text, until the edit is stored.
  const saveEdit = async (m: CommentMessage, body: string) => {
    try {
      if (body !== m.body) await props.onEdit!(m.id, body);
      stopEditing();
    } catch {
      setEditFailed(true);
    }
  };
  return (
    <div
      className={`thread-card${props.active ? " active" : ""}${resolved && !held ? " resolved" : ""}`}
      onMouseDown={(e) => {
        if (!props.active && !(e.target as HTMLElement).closest("button,textarea,input"))
          props.onActivate();
      }}
    >
      {/* A comment on removed text has nothing to highlight in the editor,
          so the card shows what it's about. */}
      {!t.anchor.exact && t.anchor.removed && (
        <div className="removed-quote" title={t.anchor.removed}>
          <del>
            {t.anchor.removed.length > 140
              ? `${t.anchor.removed.slice(0, 140)}...`
              : t.anchor.removed}
          </del>
        </div>
      )}
      <div className="messages">
        {t.messages.map((m, i) => (
          <div key={m.id} className={`msg ${m.author}`}>
            <div className="msg-author">
              {m.author === "you" ? <PersonIcon /> : <ClaudeIcon />}
              {m.author === "you" ? "You" : "Claude"}
              {m.author === "you" && props.onEdit && !resolved && editing !== m.id && (
                <button
                  className="edit-btn"
                  title="Edit"
                  aria-label="Edit comment"
                  onClick={() => {
                    setEditFailed(false);
                    setEditing(m.id);
                    if (!props.active) props.onActivate();
                  }}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <path
                      d="M10.8 2.7l2.5 2.5M2.5 13.5l.7-3.2 7.9-7.9a1 1 0 0 1 1.4 0l1.1 1.1a1 1 0 0 1 0 1.4l-7.9 7.9z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
              {i === 0 && (
                <button
                  className={`resolve-btn${resolved ? " on" : ""}`}
                  title={resolved ? "Reopen" : "Resolve"}
                  aria-label={resolved ? "Reopen thread" : "Resolve thread"}
                  aria-pressed={resolved}
                  onClick={() => props.onResolve(!resolved)}
                >
                  ✓
                </button>
              )}
            </div>
            {editing === m.id ? (
              <>
                <Composer
                  autoFocus
                  cancelIfLeftUnchanged
                  initial={m.body}
                  placeholder="Edit comment"
                  onSubmit={(body) => saveEdit(m, body)}
                  onCancel={stopEditing}
                />
                {editFailed && <div className="edit-error">Couldn't save. Try again.</div>}
              </>
            ) : (
              <div className="msg-body">{m.body}</div>
            )}
            {/* A thumbs-up on Claude's message is the user's go-ahead for what it
                proposed, sent to Claude like a reply. */}
            {m.author === "claude" && props.onReact && (
              <button
                className={`react-btn${m.reaction === "up" ? " on" : ""}`}
                title={m.reaction === "up" ? "Remove thumbs-up" : "Thumbs-up: go ahead"}
                aria-label={m.reaction === "up" ? "Remove thumbs-up" : "Thumbs-up"}
                aria-pressed={m.reaction === "up"}
                onClick={() => props.onReact!(m.id, m.reaction !== "up")}
              >
                👍
              </button>
            )}
          </div>
        ))}
        {t.done && (
          <span className="reaction" title="Claude marked this done">
            ✓ Claude
          </span>
        )}
        {sent && (
          <span
            className="delivery"
            title={sent.seenAt ? "Claude has read this" : "Sent to Claude, not read yet"}
          >
            {sent.seenAt ? "Seen" : "Sent"}
          </span>
        )}
      </div>
      {/* Resolved under a reply or edit being typed: the box stays, text and focus included. */}
      {resolved && (editing !== null || replying) && (
        <div className="unsent-note">
          {editing !== null
            ? "Resolved. Your edit isn't saved; saving it reopens this."
            : "Resolved. Your reply isn't sent; sending it reopens this."}
        </div>
      )}
      {/* Hidden, not removed, during an edit, so a half-typed reply is kept. */}
      {((props.active && !resolved) || replying) && (
        <div hidden={editing !== null}>
          <Composer placeholder="Reply" threadId={t.id} onSubmit={props.onReply} />
        </div>
      )}
    </div>
  );
}
