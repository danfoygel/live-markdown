// Anchors for comments Claude starts from the CLI. The editor anchors comments
// to the document's rendered text (no markdown syntax), so this builds that
// same text from the markdown file with the editor's own parser and schema,
// and anchors the quote in it the way a selection in the editor would be.

import { makeAnchor, makePointAnchor } from "../web/editor/anchor";
import { plainText } from "../web/editor/plaintext";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";
import type { Anchor } from "../shared/types";

let schema: ReturnType<typeof editorSchema> | null = null;

/** The document's text as the editor renders it. */
export function renderedText(markdown: string): string {
  schema ??= editorSchema();
  return plainText(parseDocument(markdown, schema).doc).text;
}

function occurrences(text: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Whether a comment's quote, with a little of the text around it, is in this
 * rendered text. The surroundings keep a one-word quote from matching any doc.
 */
export function quotesFrom(text: string, a: Anchor): boolean {
  const quote = a.prefix.slice(-16) + a.exact + a.suffix.slice(0, 16);
  return quote.trim().length >= 12 && text.includes(quote);
}

/**
 * The anchor for `quote` in the document. The quote may be rendered text or
 * the markdown source of it (`**bold**` finds "bold"). It must appear exactly
 * once, so a comment can't land on the wrong one of two matches.
 */
export function anchorForQuote(markdown: string, quote: string): { anchor: Anchor } | { error: string } {
  const q = quote.trim();
  if (!q) return { error: "the quote is empty" };
  const text = renderedText(markdown);
  const tried = new Set<string>();
  for (const candidate of [q, renderedText(q).trim()]) {
    if (!candidate || tried.has(candidate)) continue;
    tried.add(candidate);
    const at = occurrences(text, candidate);
    if (at.length === 1)
      return { anchor: makeAnchor({ text, segs: [] }, at[0], at[0] + candidate.length) };
    if (at.length > 1)
      return {
        error: `the quote appears ${at.length} times in the document; quote more of the passage so it matches once`,
      };
  }
  return {
    error:
      "the quote isn't in the document. Quote a passage exactly as it reads, from within one paragraph, heading or list item",
  };
}

/**
 * An anchor for a thread about a proposal: the rendered text of `source`,
 * which is at `offset` in the markdown, or where it would be if it's gone.
 */
export function anchorNear(markdown: string, source: string, offset: number): Anchor {
  const text = renderedText(markdown);
  const pt = { text, segs: [] };
  const near = renderedText(markdown.slice(0, offset)).length;
  const quote = renderedText(source.trim()).split("\n\n")[0].trim();
  const at = quote ? occurrences(text, quote) : [];
  if (at.length) {
    const from = at.reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a));
    return makeAnchor(pt, from, from + quote.length);
  }
  return makePointAnchor(pt, Math.min(near, text.length), quote);
}
