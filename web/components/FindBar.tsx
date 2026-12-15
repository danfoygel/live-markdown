// The ⌘F bar. The app holds the query and asks the visible view to step
// through matches; each view (editor, diff, raw markdown) finds and highlights
// its own matches and reports back how many there are.

import { useLayoutEffect, useRef } from "react";

/** What the open view is asked to find. `nav.n` counts steps, so each one is a change. */
export type FindRequest = { query: string; nav: { n: number; dir: 1 | -1 } };
/** What the view found: the match count and the current match's index (-1 for none). */
export type FindStatus = { count: number; current: number };

export function FindBar(props: {
  query: string;
  status: FindStatus;
  /** Bumped on every ⌘F, to focus the input and select its text */
  focusTick: number;
  onQuery: (q: string) => void;
  onNav: (dir: 1 | -1) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  // A layout effect, so keys typed right after ⌘F already land in the input.
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [props.focusTick]);

  const { count, current } = props.status;
  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        value={props.query}
        placeholder="Find"
        spellCheck={false}
        onChange={(e) => props.onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            props.onNav(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            props.onClose();
          }
        }}
      />
      <span className={`find-count${props.query && !count ? " none" : ""}`}>
        {props.query ? (count ? `${current + 1} of ${count}` : "No results") : ""}
      </span>
      <button
        className="icon-btn"
        title="Previous match (⇧↵)"
        disabled={!count}
        onClick={() => props.onNav(-1)}
      >
        ↑
      </button>
      <button
        className="icon-btn"
        title="Next match (↵)"
        disabled={!count}
        onClick={() => props.onNav(1)}
      >
        ↓
      </button>
      <button className="icon-btn" title="Close (Esc)" onClick={props.onClose}>
        ×
      </button>
    </div>
  );
}
