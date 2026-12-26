// The raw markdown textarea. A textarea can't paint highlights, so ⌘F matches
// are drawn by a transparent copy of the text laid over it (same font, padding
// and wrapping) whose <mark>s show through, scrolled in step with it.

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { firstFrom, matchOffsets } from "../lib/findText";
import type { FindRequest, FindStatus } from "./FindBar";

export type RawHandle = {
  /** Closing ⌘F: selects the current match and focuses the textarea */
  endFind(): void;
};

type Shown = { starts: number[]; current: number; len: number };

export const RawEditor = forwardRef<
  RawHandle,
  {
    value: string;
    readOnly?: boolean;
    onChange: (text: string) => void;
    find: FindRequest | null;
    onFindStatus: (s: FindStatus) => void;
  }
>(function RawEditor(props, ref) {
  const area = useRef<HTMLTextAreaElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const state = useRef({ query: "", nav: 0, starts: [] as number[], current: -1 });
  const [shown, setShown] = useState<Shown | null>(null);
  const scrollTo = useRef(false);

  useEffect(() => {
    const f = props.find;
    const prev = state.current;
    const starts = f ? matchOffsets(props.value, f.query) : [];
    const was = prev.starts[prev.current];
    let current = -1;
    if (f && starts.length) {
      if (f.query !== prev.query) {
        const from = was ?? area.current?.selectionStart ?? 0;
        current = firstFrom(starts, (s) => s >= from);
      } else if (f.nav.n !== prev.nav) {
        current =
          prev.current < 0
            ? f.nav.dir === 1
              ? 0
              : starts.length - 1
            : (prev.current + f.nav.dir + starts.length) % starts.length;
      } else {
        // The text changed: stay on the match nearest the old one.
        current = firstFrom(starts, (s) => s >= (was ?? 0));
      }
      scrollTo.current = f.query !== prev.query || f.nav.n !== prev.nav;
    }
    state.current = { query: f?.query ?? "", nav: f?.nav.n ?? 0, starts, current };
    if (f) props.onFindStatus({ count: starts.length, current });
    setShown(f && starts.length ? { starts, current, len: f.query.length } : null);
  }, [props.find, props.value]); // eslint-disable-line react-hooks/exhaustive-deps

  // The copy covers the textarea's padding box (not its scrollbar), so its text
  // wraps at the same width.
  const fit = () => {
    const a = area.current;
    const o = overlay.current;
    if (!a || !o) return;
    o.style.width = `${a.clientWidth}px`;
    o.style.height = `${a.clientHeight}px`;
    o.scrollTop = a.scrollTop;
  };
  useEffect(() => {
    if (!shown || !area.current) return;
    const obs = new ResizeObserver(fit);
    obs.observe(area.current);
    return () => obs.disconnect();
  }, [Boolean(shown)]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const a = area.current;
    const o = overlay.current;
    if (!a || !o) return;
    fit();
    if (scrollTo.current) {
      scrollTo.current = false;
      const mark = o.querySelector<HTMLElement>("mark.find-current");
      if (mark) {
        const top = mark.offsetTop;
        if (top < a.scrollTop + 40 || top > a.scrollTop + a.clientHeight - 60)
          a.scrollTop = top - a.clientHeight / 2;
      }
    }
    o.scrollTop = a.scrollTop;
  }, [shown]);

  useImperativeHandle(ref, () => ({
    endFind() {
      const a = area.current;
      if (!a) return;
      const { starts, current, query } = state.current;
      const s = starts[current];
      if (s !== undefined) a.setSelectionRange(s, s + query.length);
      a.focus();
    },
  }));

  const parts: ReactNode[] = [];
  if (shown) {
    let at = 0;
    shown.starts.forEach((s, i) => {
      parts.push(props.value.slice(at, s));
      parts.push(
        <mark key={i} className={i === shown.current ? "find-current" : undefined}>
          {props.value.slice(s, s + shown.len)}
        </mark>,
      );
      at = s + shown.len;
    });
    // The zero-width space keeps a trailing newline's empty line, as the textarea has it.
    parts.push(props.value.slice(at) + "​");
  }

  return (
    <div className="raw-host">
      <textarea
        readOnly={props.readOnly}
        ref={area}
        className="raw-editor"
        value={props.value}
        spellCheck={false}
        onChange={(e) => props.onChange(e.target.value)}
        onScroll={fit}
      />
      {shown && (
        <div className="raw-editor raw-marks" ref={overlay} aria-hidden>
          {parts}
        </div>
      )}
    </div>
  );
});
