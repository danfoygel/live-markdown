// Tab on a list item that has sub-items indents the item alone, the way Notion does
// (Jesse, 2026-10-12). ProseMirror's sinkListItem carries the item's nested list
// along, so its sub-items would end up one level deeper than before. Here the item
// moves under its previous sibling and its sub-items become its following siblings
// there, so they stay at the depth they were at.
//
// Returns false (and the caller falls back to sinkListItem) when the item has no
// sub-items, has no previous sibling, the selection reaches into its sub-items or
// past it, or its sub-items are a different kind of list.
//
// DOM-free, so the tests can run it on a plain EditorState.

import { Fragment } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);

export function sinkKeepingChildren(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  itemName: string,
): boolean {
  const { $from, $to } = state.selection;
  let d = $from.depth;
  while (d > 0 && $from.node(d).type.name !== itemName) d--;
  if (d < 2) return false;

  const item = $from.node(d);
  const nested = item.lastChild;
  if (item.childCount < 2 || !nested || !LIST_TYPES.has(nested.type.name)) return false;
  // The selection has to stay in the item's own text, before its sub-items.
  const nestedStart = $from.start(d) + item.content.size - nested.nodeSize;
  if ($to.pos > nestedStart) return false;

  const list = $from.node(d - 1);
  const index = $from.index(d - 1);
  if (index === 0 || nested.type !== list.type) return false;

  const prev = list.child(index - 1);
  const prevSub = prev.lastChild?.type === list.type ? prev.lastChild : null;
  const prevContent = prevSub
    ? prev.content.cut(0, prev.content.size - prevSub.nodeSize)
    : prev.content;
  const itemAlone = item.copy(item.content.cut(0, item.content.size - nested.nodeSize));
  const subItems = (prevSub ? prevSub.content : Fragment.empty)
    .append(Fragment.from(itemAlone))
    .append(nested.content);
  const sub = list.type.create(prevSub ? prevSub.attrs : null, subItems);
  const newPrev = prev.copy(prevContent.append(Fragment.from(sub)));

  if (dispatch) {
    const itemPos = $from.before(d);
    const prevPos = itemPos - prev.nodeSize;
    const tr = state.tr.replaceWith(prevPos, $from.after(d), newPrev);
    // Where the moved item now starts: inside the previous item, past its own
    // blocks, inside the sublist, past the sub-items it already had.
    const newItemPos = prevPos + 1 + prevContent.size + 1 + (prevSub ? prevSub.content.size : 0);
    tr.setSelection(
      TextSelection.create(
        tr.doc,
        newItemPos + ($from.pos - itemPos),
        newItemPos + ($to.pos - itemPos),
      ),
    );
    dispatch(tr.scrollIntoView());
  }
  return true;
}

// Where the cursor's innermost item of this type sits: "none" outside one, "top" in a
// top-level list, "nested" inside another item's sub-list. Shift-Tab only unindents a
// nested item. On a top-level one it does nothing, rather than turning the bullet
// into a plain paragraph as liftListItem would (Jesse, 2026-10-12).
export function itemNesting(state: EditorState, itemName: string): "none" | "top" | "nested" {
  const { $from } = state.selection;
  let d = $from.depth;
  while (d > 0 && $from.node(d).type.name !== itemName) d--;
  if (d < 2) return "none";
  const outer = $from.node(d - 2).type.name;
  return outer === "listItem" || outer === "taskItem" ? "nested" : "top";
}
