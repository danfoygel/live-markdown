// The comment margin beside a document column, shared by the editor and the
// diff views.
//
// Every card (anchored, detached, and the new-comment composer) is placed
// absolutely next to its anchor; detached cards go to the top. Earlier cards
// move up so the active one can sit at its anchor, then one forward pass with
// a floor at 0 guarantees no two cards overlap. Card size changes (a new
// reply, the reply box opening) trigger a re-layout.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { THUMBS_UP, type Thread } from "../../shared/types";
import { api } from "../lib/api";
import { CommentMarker, NewCommentCard, ThreadCard } from "./Threads";

/**
 * Lays out the margin beside `grid` after every render, and returns whether
 * it's in the narrow layout (threads collapsed to markers).
 */
/** Shown instead of a new comment on a file outside a git repo (server/comments.ts). */
export const NEEDS_REPO = "Comments need a git repo, and this file isn't in one.";

/** Beside the Comment button over a selection: posts a 👍 comment in one click. */
export function ThumbsUpButton(props: { onClick: () => void }) {
  return (
    <button
      title="Comment 👍"
      aria-label="Comment thumbs-up"
      onMouseDown={(e) => {
        e.preventDefault(); // keeps the selection
        props.onClick();
      }}
    >
      {THUMBS_UP}
    </button>
  );
}

export function useCommentMargin(opts: {
  gridRef: RefObject<HTMLDivElement | null>;
  marginRef: RefObject<HTMLDivElement | null>;
  /** The grid's natural width, padding included */
  gridWidth: number;
  /** Viewport y of a card's anchor (a thread id, or "new" for the composer); null puts it at the top */
  topOf: (key: string) => number | null;
  /**
   * True on a render whose anchors are out of date, with a re-render on its
   * way: the cards stay where they are until then, and `topOf` isn't called.
   */
  stale?: () => boolean;
}): boolean {
  const { gridRef, marginRef } = opts;
  const [layoutTick, setLayoutTick] = useState(0);
  // Narrow: no room for cards beside the document, so threads show as small
  // markers in the right gutter and an open card overlays the page. The
  // document itself never moves or narrows for comments.
  const [narrow, setNarrow] = useState(false);
  const narrowRef = useRef(false);
  narrowRef.current = narrow;
  useEffect(() => {
    const scroll = gridRef.current?.closest(".doc-scroll");
    if (!scroll || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setLayoutTick((t) => t + 1));
    ro.observe(scroll);
    return () => ro.disconnect();
  }, [gridRef]);
  useEffect(() => {
    const margin = marginRef.current;
    if (!margin || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setLayoutTick((t) => t + 1));
    for (const el of margin.querySelectorAll("[data-card]")) ro.observe(el);
    return () => ro.disconnect();
  });
  useLayoutEffect(() => {
    const margin = marginRef.current;
    const grid = gridRef.current;
    if (!margin || !grid) return;
    const scroll = grid.closest<HTMLElement>(".doc-scroll");
    if (scroll) {
      // Three layouts, from the space available (Jesse, 2026-09-27):
      // - wide: cards fit to the right of the centered document;
      // - squeeze: the document gives up some width (and moves left) so the
      //   cards fit in the margin, as long as its text stays at least
      //   MIN_TEXT wide;
      // - narrow: below that, threads collapse to markers near the right
      //   edge and open as an overlay card.
      // The grid has 32px of padding each side, and the cards start 24px
      // right of the text.
      const W = scroll.clientWidth;
      const G = opts.gridWidth;
      const hasCards = margin.querySelector("[data-card]") !== null;
      const MIN_TEXT = 480;
      let mode: "wide" | "squeeze" | "narrow" = "wide";
      let cardW = 280;
      let gridLeft: number | null = null;
      let gridWidth: number | null = null;
      if (hasCards) {
        const besideCentered = (W - G) / 2 - 4;
        if (besideCentered >= 240) {
          cardW = Math.min(300, besideCentered);
        } else {
          cardW = 260;
          const right = W - 4 - cardW;
          const left = Math.max(0, right - G);
          if (right - left - 64 >= MIN_TEXT) {
            mode = "squeeze";
            gridLeft = left;
            gridWidth = right - left;
          } else {
            mode = "narrow";
          }
        }
      }
      const wantNarrow = mode === "narrow";
      if (wantNarrow !== narrowRef.current) {
        setNarrow(wantNarrow);
        return;
      }
      grid.style.marginLeft = gridLeft === null ? "" : `${gridLeft}px`;
      grid.style.maxWidth = gridWidth === null ? "" : `${gridWidth}px`;
      if (wantNarrow) {
        // Markers (and an opened card) sit near the window's right edge.
        const outside = scroll.getBoundingClientRect().right - grid.getBoundingClientRect().right;
        margin.style.width = "";
        margin.style.right = `${10 - outside}px`;
      } else {
        margin.style.width = `${cardW}px`;
        margin.style.right = "";
      }
    }
    if (opts.stale?.()) return;
    const base = margin.getBoundingClientRect().top;
    const GAP = 8;
    const placed = [...margin.querySelectorAll<HTMLElement>("[data-card]")]
      .map((el) => {
        const y = opts.topOf(el.dataset.key ?? "");
        const top = y === null ? 0 : y - base;
        return { el, top, h: el.offsetHeight, active: el.dataset.active === "1" };
      })
      .sort((a, b) => a.top - b.top);
    if (!placed.length) return;
    const tops = placed.map((c) => c.top);
    const activeIdx = placed.findIndex((c) => c.active);
    for (let i = activeIdx - 1; i >= 0; i--)
      tops[i] = Math.min(tops[i], tops[i + 1] - placed[i].h - GAP);
    tops[0] = Math.max(0, tops[0]);
    for (let i = 1; i < placed.length; i++)
      tops[i] = Math.max(tops[i], tops[i - 1] + placed[i - 1].h + GAP);
    placed.forEach((c, i) => {
      c.el.style.top = `${tops[i]}px`;
    });
  });
  void layoutTick;
  return narrow;
}

export async function threadAction(
  t: Thread,
  action: "reply" | "resolve" | "reopen",
  body?: string,
): Promise<void> {
  if (action === "reply") await api(`/api/threads/${t.id}/reply`, { body, author: "you" });
  if (action === "resolve") await api(`/api/threads/${t.id}/state`, { state: "resolved" });
  if (action === "reopen") await api(`/api/threads/${t.id}/state`, { state: "replied" });
}

/** The cards themselves: one per thread, plus the composer for a new comment. */
export function MarginCards(props: {
  /** Detached threads first, then anchored ones */
  threads: Thread[];
  narrow: boolean;
  active: string | null;
  listening: boolean;
  composing: boolean;
  onActivate: (id: string) => void;
  onChanged: () => void;
  onSubmitNew: (body: string) => Promise<void>;
  onCancelNew: () => void;
  onError: (text: string) => void;
}) {
  // Shows a failure, and passes it on so a reply box keeps its text.
  const reported = async (p: Promise<void>) => {
    try {
      await p;
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
  const act = async (t: Thread, action: "reply" | "resolve" | "reopen", body?: string) => {
    await threadAction(t, action, body);
    props.onChanged();
  };
  return (
    <>
      {props.threads.map((t) => (
        <div
          key={t.id}
          className={`card-slot${props.active === t.id ? " open" : ""}`}
          data-card
          data-key={t.id}
          data-active={props.active === t.id ? "1" : "0"}
        >
          {props.narrow && props.active !== t.id ? (
            <CommentMarker thread={t} onOpen={() => props.onActivate(t.id)} />
          ) : (
            <ThreadCard
              thread={t}
              active={props.active === t.id}
              onActivate={() => props.onActivate(t.id)}
              onReply={(b) => reported(act(t, "reply", b))}
              onResolve={(r) => void reported(act(t, r ? "resolve" : "reopen")).catch(() => {})}
              onReact={(messageId, on) =>
                void api(`/api/threads/${t.id}/react`, { messageId, on }).then(props.onChanged)
              }
              onEdit={async (messageId, body) => {
                await api(`/api/threads/${t.id}/edit`, { messageId, body });
                props.onChanged();
              }}
            />
          )}
        </div>
      ))}
      {props.composing && (
        <div className="card-slot open" data-card data-key="new" data-active="1">
          <NewCommentCard
            listening={props.listening}
            onCancel={props.onCancelNew}
            onSubmit={(body) => reported(props.onSubmitNew(body))}
          />
        </div>
      )}
    </>
  );
}
