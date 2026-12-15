// Editing one block from the diff view. The diff shows a block as plain
// rendered HTML; clicking it swaps in a small editor holding a copy of that
// textblock (paragraph, heading, list item text, code block). When you're
// done, the copy is written back into the main editor's document, which
// saves it the usual way (only that block is re-serialized).
//
// The main document can change while you type (Claude edits the file), so
// the block's position is mapped through every edit since it was copied.

import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { Mapping } from "@tiptap/pm/transform";
import type { Anchor } from "../../shared/types";

export type BlockEdit = {
  /** The textblock as it was when editing started */
  node: PMNode;
  /** Where the caret goes, as an offset into the block's content */
  caret: number;
  /**
   * Writes the edited nodes back in place of the block. Returns false when
   * nothing changed; throws when the block is gone or the edit can't go there.
   */
  commit(nodes: PMNode[]): boolean;
  /** An anchor for a range of the block's content (offsets), after commit */
  anchor(from: number, to: number): Anchor | null;
};

export class BlockGoneError extends Error {}

/**
 * The transaction that replaces the textblock that started at `from` (mapped
 * through `mapping`) with `nodes`, or null when `nodes` is the block
 * unchanged. Nodes the block's parent can't hold there (a heading inside a
 * list item, say) fall back to the block's own type with the edited text.
 */
export function replaceBlock(
  state: EditorState,
  from: number,
  original: PMNode,
  mapping: Mapping,
  nodes: PMNode[],
): Transaction | null {
  if (nodes.length === 1 && nodes[0].eq(original)) return null;
  const start = mapping.mapResult(from, 1);
  const end = mapping.mapResult(from + original.nodeSize, -1);
  const cur = start.deleted || end.deleted ? null : state.doc.nodeAt(start.pos);
  if (!cur || !cur.isTextblock || start.pos + cur.nodeSize !== end.pos)
    throw new BlockGoneError("That block changed on disk while you were editing it.");
  const $at = state.doc.resolve(start.pos);
  const index = $at.index();
  let content = Fragment.from(nodes);
  if (!nodes.length || !$at.parent.canReplace(index, index + 1, content)) {
    const text = nodes.find((n) => n.isTextblock)?.content ?? Fragment.empty;
    if (!cur.type.validContent(text)) throw new Error("That edit doesn't fit in this block.");
    content = Fragment.from(cur.type.create(cur.attrs, text, cur.marks));
  }
  return state.tr.replaceWith(start.pos, end.pos, content);
}
