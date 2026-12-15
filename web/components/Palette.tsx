// Fuzzy-filter modal list, used for both the command palette (⌘K) and the
// file picker (⌘P).

import { useEffect, useMemo, useRef, useState } from "react";

export type PaletteItem = {
  id: string;
  label: string;
  detail?: string;
  hint?: string;
  run: () => void;
};

function score(q: string, text: string): number {
  if (!q) return 1;
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 1000 - idx - t.length / 100;
  // Subsequence match, rewarding consecutive characters.
  let ti = 0;
  let s = 0;
  let run = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    run = found === ti ? run + 1 : 0;
    s += 1 + run;
    ti = found + 1;
  }
  return s - t.length / 100;
}

export function Palette(props: { items: PaletteItem[]; placeholder: string; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => {
    const query = q.toLowerCase().trim();
    // Every word of the query must match (as a substring or subsequence)
    // somewhere in the label or detail; label matches rank higher.
    const words = query.split(/\s+/).filter(Boolean);
    return props.items
      .map((it) => {
        if (!words.length) return { it, s: 1 };
        let total = 0;
        for (const w of words) {
          const inLabel = score(w, it.label);
          const s = Math.max(
            inLabel >= 0 ? inLabel + 5 : -1,
            score(w, `${it.label} ${it.detail ?? ""}`),
          );
          if (s < 0) return { it, s: -1 };
          total += s;
        }
        return { it, s: total };
      })
      .filter((r) => r.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60)
      .map((r) => r.it);
  }, [q, props.items]);

  useEffect(() => setIndex(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(".pal-item.active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const pick = (it: PaletteItem | undefined) => {
    if (!it) return;
    props.onClose();
    it.run();
  };

  return (
    <div className="overlay" onMouseDown={props.onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={q}
          placeholder={props.placeholder}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setIndex((i) => Math.min(results.length - 1, i + 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(results[index]);
            } else if (e.key === "Escape") props.onClose();
          }}
        />
        <div className="pal-list" ref={listRef}>
          {results.map((it, i) => (
            <button
              key={it.id}
              className={`pal-item${i === index ? " active" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => pick(it)}
            >
              <span className="pal-label">{it.label}</span>
              {it.detail && <span className="pal-detail">{it.detail}</span>}
              {it.hint && <span className="pal-hint">{it.hint}</span>}
            </button>
          ))}
          {!results.length && <div className="pal-empty">No matches</div>}
        </div>
      </div>
    </div>
  );
}
