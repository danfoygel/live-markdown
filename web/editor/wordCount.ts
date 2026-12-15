// Word and character counts of the rendered text, for the top bar's count
// (components/WordCount.tsx). Markdown syntax, raw HTML and image paths don't
// count, a closed toggle's text does, and a word is any run of non-space
// characters holding a letter or digit (so "AI-safety" is one, "—" none).

import type { Node as PMNode } from "@tiptap/pm/model";

export type Counts = { words: number; chars: number; charsNoSpaces: number };

// A textblock's inline content as text: line breaks as spaces or newlines,
// images and raw inline markdown left out.
function inlineText(content: PMNode | ReturnType<PMNode["slice"]>["content"]): string {
  let out = "";
  content.forEach((n) => {
    if (n.isText) out += n.text;
    else if (n.type.name === "softBreak") out += " ";
    else if (n.type.name === "hardBreak") out += "\n";
  });
  return out;
}

export function countTexts(texts: string[]): Counts {
  const counts: Counts = { words: 0, chars: 0, charsNoSpaces: 0 };
  for (const t of texts) {
    counts.words += t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
    counts.chars += [...t.replace(/\n/g, "")].length;
    counts.charsNoSpaces += [...t.replace(/\s/g, "")].length;
  }
  return counts;
}

const cache = new WeakMap<PMNode, Counts>();

/** Counts for the whole document, cached per document (selection changes reuse them). */
export function docCounts(doc: PMNode): Counts {
  let counts = cache.get(doc);
  if (!counts) {
    const texts: string[] = [];
    doc.descendants((node) => {
      if (!node.isTextblock) return true;
      texts.push(inlineText(node));
      return false;
    });
    counts = countTexts(texts);
    cache.set(doc, counts);
  }
  return counts;
}

/** Counts for the text between two positions (a selection). */
export function rangeCounts(doc: PMNode, from: number, to: number): Counts {
  const texts: string[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    const start = Math.max(from, pos + 1) - pos - 1;
    const end = Math.min(to, pos + 1 + node.content.size) - pos - 1;
    if (end > start) texts.push(inlineText(node.slice(start, end).content));
    return false;
  });
  return countTexts(texts);
}
