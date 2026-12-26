// The cards beside proposed changes, and the controls for who's in which mode.

import { useContext, useState } from "react";
import type { Mode, Modes, Party, ProposalView } from "../../shared/types";
import { api } from "../lib/api";
import { ClaudeIcon, DeliveryContext, PersonIcon } from "./Threads";

const clip = (s: string) => {
  const t = s.replace(/^\n+|\n+$/g, "");
  return t.length > 600 ? `${t.slice(0, 600)}...` : t;
};

function Passage(props: { label: string; text: string; tag?: "ins" | "del" }) {
  const Tag = props.tag ?? "span";
  return (
    <div className="prop-passage">
      <div className="muted small">{props.label}</div>
      {props.text.trim() ? <Tag>{clip(props.text)}</Tag> : <span className="muted">(nothing)</span>}
    </div>
  );
}

export function ProposalCard(props: {
  p: ProposalView;
  active: boolean;
  modes: Modes;
  /** Whether a Claude session is watching */
  listening: boolean;
  /** The change can't be drawn in the text, so the card shows it */
  spellOut: boolean;
  onActivate: () => void;
  onError: (text: string) => void;
}) {
  const { p } = props;
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const delivery = useContext(DeliveryContext)[p.id];
  const mine = p.by === "you";
  const stale = p.now !== undefined;
  const act = async (action: string, body: object = {}) => {
    setBusy(true);
    try {
      await api(`/api/proposals/${p.id}/${action}`, body);
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, action: string, cls = "ghost", title?: string) => (
    <button
      className={`btn small ${cls}`}
      disabled={busy}
      title={title}
      onClick={() => void act(action, action === "reject" ? { reason: reason.trim() } : {})}
    >
      {label}
    </button>
  );
  const kind = !p.before.trim() ? "Add" : !p.after.trim() ? "Delete" : "Change";
  const status = !props.listening && !p.told
    ? "Waits for a Claude session to watch"
    : !p.told || !delivery
      ? "Waiting for Claude"
      : delivery.seenAt
        ? "Claude has seen it"
        : "Sent to Claude";
  return (
    <div
      className={`thread-card prop-card${props.active ? " active" : ""}`}
      onMouseDown={(e) => {
        if (!props.active && !(e.target as HTMLElement).closest("button,input")) props.onActivate();
      }}
    >
      <div className={`msg ${p.by}`}>
        <div className="msg-author">
          {mine ? <PersonIcon /> : <ClaudeIcon />}
          {mine ? "Your change" : `Claude: ${kind.toLowerCase()}`}
          {stale && <span className="prop-stale">Out of date</span>}
        </div>
        {p.why && <div className="msg-body">{p.why}</div>}
      </div>
      {stale ? (
        <>
          <Passage label="Written against" text={p.before} />
          <Passage label="The text now" text={p.now!} />
          <Passage label="Proposed" text={p.after} tag="ins" />
        </>
      ) : (
        props.spellOut && (
          <>
            <div className="muted small">You have a change waiting on the same text.</div>
            <Passage label="In the file" text={p.before} tag="del" />
            <Passage label="Proposed" text={p.after} tag="ins" />
          </>
        )
      )}
      {mine ? (
        <>
          {!stale && <div className="muted small">{status}</div>}
          <div className="prop-actions">
            {stale && button("Use my version", "renew", "", "Propose your version in place of the text now")}
            {!stale && props.modes.you === "edit" && button("Apply now", "approve", "", "You're in edit mode, so it needs no approval")}
            {button(stale ? "Discard" : "Withdraw", "withdraw")}
          </div>
        </>
      ) : (
        <>
          {stale && <div className="muted small">It can't be approved until Claude updates it.</div>}
          {props.active && (
            <input
              className="prop-reason"
              value={reason}
              placeholder="Reason for rejecting (optional)"
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && reason.trim() && !e.nativeEvent.isComposing)
                  void act("reject", { reason: reason.trim() });
              }}
            />
          )}
          <div className="prop-actions">
            {!stale && button("Approve", "approve", "primary")}
            {button("Reject", "reject")}
          </div>
        </>
      )}
    </div>
  );
}

/** The narrow layout's stand-in for a card. */
export function ProposalMarker(props: { p: ProposalView; onOpen: () => void }) {
  return (
    <button
      className={`comment-marker prop-marker by-${props.p.by}`}
      title={`${props.p.by === "you" ? "Your" : "Claude's"} proposed change. Click to open.`}
      aria-label="Open proposed change"
      onMouseDown={(e) => {
        e.preventDefault();
        props.onOpen();
      }}
    >
      ±
    </button>
  );
}

export const MODE_LABEL: Record<Mode, string> = { edit: "Edit", review: "Review", comment: "Comment" };
const WHAT: Record<Party, Record<Mode, string>> = {
  you: {
    edit: "Your changes go straight into the file",
    review: "Your changes wait for Claude's approval",
    comment: "You can comment, but not change the text",
  },
  claude: {
    edit: "Claude's changes go straight into the file",
    review: "Claude's changes wait for your approval",
    comment: "Claude can comment, but not change the text",
  },
};

export function ModeControls(props: {
  modes: Modes;
  available: boolean;
  onChange: (who: Party, mode: Mode) => void;
}) {
  return (
    <div className="modes">
      {(["you", "claude"] as const).map((who) => (
        <label
          key={who}
          className={props.modes[who] === "edit" ? "" : "on"}
          title={
            props.available
              ? WHAT[who][props.modes[who]]
              : "Review and comment modes need a git repo, and this file isn't in one"
          }
        >
          {who === "you" ? "You" : "Claude"}
          <select
            value={props.modes[who]}
            disabled={!props.available}
            aria-label={who === "you" ? "Your mode" : "Claude's mode"}
            onChange={(e) => props.onChange(who, e.target.value as Mode)}
          >
            {(["edit", "review", "comment"] as const).map((m) => (
              <option key={m} value={m} title={WHAT[who][m]}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}
