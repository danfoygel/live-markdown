// ⌘F in the editor: matches are found in each block's rendered text, so
// "**bold** word" matches "bold word" and a soft line break reads as a space.
// Raw blocks and inline raw markdown match on their source, and images on their
// caption, and those matches cover the whole node.

import type { Node as PMNode } from "@tiptap/pm/model";
import { matchOffsets } from "../lib/findText";

export type FindMatch = { from: number; to: number; block: boolean };

export function findMatches(doc: PMNode, query: string): FindMatch[] {
  const out: FindMatch[] = [];
  if (!query) return out;
  doc.descendants((node, pos) => {
    if (node.type.name === "rawBlock") {
      const n = matchOffsets(String(node.attrs.source), query).length;
      for (let k = 0; k < n; k++) out.push({ from: pos, to: pos + node.nodeSize, block: true });
      return false;
    }
    if (!node.isTextblock) return true;
    // `at[i]` is the document position of character i of the block's text.
    let text = "";
    const at: number[] = [];
    node.forEach((child, offset) => {
      const p = pos + 1 + offset;
      const t = child.isText
        ? child.text!
        : child.type.name === "softBreak"
          ? " "
          : child.type.name === "hardBreak"
            ? "\n"
            : child.type.name === "rawInline"
              ? String(child.attrs.source)
              : child.type.name === "image"
                ? String(child.attrs.alt ?? "")
                : "￼";
      for (let i = 0; i < t.length; i++) at.push(child.isText ? p + i : p);
      text += t;
    });
    for (const i of matchOffsets(text, query)) {
      const last = i + query.length - 1;
      out.push({ from: at[i], to: at[last] + 1, block: false });
    }
    return false;
  });
  return out;
}
