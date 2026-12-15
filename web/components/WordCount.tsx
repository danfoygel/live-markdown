// The word count in the top bar. A click switches it to characters and back
// (Jesse, 2026-10-15), remembered across reloads. With text selected it counts
// the selection too: "120 of 1,234 words".

import { useEditorState, type Editor } from "@tiptap/react";
import { useState } from "react";
import { docCounts, rangeCounts, type Counts } from "../editor/wordCount";

type Unit = "words" | "chars";
const KEY = "editor.countUnit";

function storedUnit(): Unit {
  try {
    return localStorage.getItem(KEY) === "chars" ? "chars" : "words";
  } catch {
    return "words";
  }
}

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function WordCount({ editor }: { editor: Editor | null }) {
  const [unit, setUnit] = useState<Unit>(storedUnit);
  // Re-renders only when a count changes, not on every keystroke.
  const counts = useEditorState({
    editor,
    selector: ({ editor: ed }): { total: Counts; selected: Counts | null } | null => {
      if (!ed) return null;
      const { doc, selection } = ed.state;
      return {
        total: docCounts(doc),
        selected: selection.empty ? null : rangeCounts(doc, selection.from, selection.to),
      };
    },
  });
  if (!counts) return null;
  const pick = (c: Counts) => (unit === "words" ? c.words : c.chars);
  const total = pick(counts.total);
  const label =
    unit === "words" ? plural(total, "word", "words") : plural(total, "character", "characters");
  const flip = () => {
    const next: Unit = unit === "words" ? "chars" : "words";
    setUnit(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {}
  };
  return (
    <button
      className="word-count"
      onClick={flip}
      title={
        unit === "words"
          ? "Click for characters"
          : `${counts.total.charsNoSpaces.toLocaleString()} without spaces. Click for words`
      }
    >
      {counts.selected ? `${pick(counts.selected).toLocaleString()} of ${label}` : label}
    </button>
  );
}
