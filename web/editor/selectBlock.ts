// Cmd-A selects the text of the block the cursor is in, the way Notion does (Jesse,
// 2026-10-12). Pressed again once that block is fully selected (or in an empty block),
// it falls through to the stock select-all of the whole document.
//
// DOM-free, so the tests can run it on a plain EditorState.

import type { EditorState } from "@tiptap/pm/state";

// The range Cmd-A should select, or null to let the stock select-all run.
export function blockSelectRange(state: EditorState): { from: number; to: number } | null {
  const { $from, $to } = state.selection;
  if (!$from.parent.isTextblock || !$from.sameParent($to)) return null;
  const from = $from.start();
  const to = $from.end();
  if (from === to) return null;
  if ($from.pos === from && $to.pos === to) return null;
  return { from, to };
}
