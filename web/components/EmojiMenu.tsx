// The emoji list under a comment box, open while a ":name" is being typed. The
// box keeps the focus and handles the keys (Threads.tsx).

import { autoUpdate, computePosition, flip, offset, shift, size } from "@floating-ui/dom";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { EmojiMatch } from "../lib/emoji";

export function EmojiMenu(props: {
  id: string;
  anchor: HTMLElement;
  items: EmojiMatch[];
  index: number;
  onPick: (item: EmojiMatch) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Follows the box as it grows or the page scrolls, and opens above it when
  // there's no room below.
  useLayoutEffect(() => {
    const el = ref.current!;
    return autoUpdate(props.anchor, el, () => {
      void computePosition(props.anchor, el, {
        strategy: "fixed",
        placement: "bottom-start",
        middleware: [
          offset(4),
          flip({ padding: 8 }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply: ({ availableHeight }) => {
              el.style.maxHeight = `${Math.min(320, availableHeight)}px`;
            },
          }),
        ],
      }).then(({ x, y }) => {
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      });
    });
  }, [props.anchor]);
  useLayoutEffect(() => {
    ref.current?.children[props.index]?.scrollIntoView({ block: "nearest" });
  }, [props.index, props.items]);

  // In the body, so the margin's layers and the card's edges don't cut it off.
  return createPortal(
    <div
      ref={ref}
      id={props.id}
      className="slash-menu emoji-menu"
      role="listbox"
      aria-label="Emojis"
      // Keeps the focus in the box, and the click from reaching the card.
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {props.items.map((item, i) => (
        <button
          key={item.emoji}
          id={`${props.id}-${i}`}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={i === props.index}
          className={`slash-item${i === props.index ? " active" : ""}`}
          onClick={() => props.onPick(item)}
        >
          <span className="emoji-char">{item.emoji}</span>
          <span className="emoji-name">:{item.name}:</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
