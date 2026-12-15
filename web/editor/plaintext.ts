// The document's rendered text (no markdown syntax), with a map back to
// ProseMirror positions. Pangram scores this text and comments anchor to it,
// so both stay attached to what you see, not to markdown characters.

import type { Node as PMNode } from "@tiptap/pm/model";
import type { Section } from "../markdown/sections";

type Seg = { plain: number; pos: number; len: number; atom: boolean };

export type PlainText = {
  text: string;
  segs: Seg[];
  /** Plain-text ranges of blocks left out (Pangram exclusions) */
  excludedBlocks: { from: number; to: number }[];
};

export function headingSections(doc: PMNode): { text: string; level: number }[] {
  const out: { text: string; level: number }[] = [];
  doc.descendants((n) => {
    if (n.type.name === "heading")
      out.push({ text: n.textContent.trim(), level: Number(n.attrs.level) });
    return !n.isTextblock;
  });
  return out;
}

export function plainText(doc: PMNode, excluded: ReadonlySet<string> = new Set()): PlainText {
  const segs: Seg[] = [];
  const excludedBlocks: { from: number; to: number }[] = [];
  let text = "";
  let excludeLevel: number | null = null;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.name === "heading") {
      const level = Number(node.attrs.level);
      if (excludeLevel !== null && level <= excludeLevel) excludeLevel = null;
      if (
        excludeLevel === null &&
        excluded.has(node.textContent.trim().replace(/:$/, "").toLowerCase())
      ) {
        excludeLevel = level;
      }
    }
    if (excludeLevel !== null) {
      excludedBlocks.push({ from: pos, to: pos + node.nodeSize });
      return false;
    }
    if (text.length) text += "\n\n";
    node.forEach((child, offset) => {
      const at = pos + 1 + offset;
      if (child.isText) {
        segs.push({ plain: text.length, pos: at, len: child.text!.length, atom: false });
        text += child.text;
      } else {
        const t =
          child.type.name === "hardBreak"
            ? "\n"
            : child.type.name === "softBreak"
              ? " "
              : child.type.name === "rawInline"
                ? String(child.attrs.source)
                : // An image reads as its caption, so a comment can anchor to it.
                  child.type.name === "image"
                  ? String(child.attrs.alt ?? "").trim() || "image"
                  : "";
        if (t) {
          segs.push({ plain: text.length, pos: at, len: t.length, atom: true });
          text += t;
        }
      }
    });
    return false;
  });
  return { text, segs, excludedBlocks };
}

/** Maps a plain-text range to ProseMirror ranges (one per text segment). */
export function plainToRanges(
  pt: PlainText,
  from: number,
  to: number,
): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const s of pt.segs) {
    const a = Math.max(from, s.plain);
    const b = Math.min(to, s.plain + s.len);
    if (a >= b) continue;
    if (s.atom) out.push({ from: s.pos, to: s.pos + 1 });
    else out.push({ from: s.pos + (a - s.plain), to: s.pos + (b - s.plain) });
  }
  return out;
}

/**
 * ProseMirror position of a plain-text offset. An offset in the gap between
 * two blocks goes to the start of the next one.
 */
export function plainToPos(pt: PlainText, at: number): number {
  let last = 0;
  for (const s of pt.segs) {
    if (at < s.plain) return s.pos;
    if (at <= s.plain + s.len) {
      if (s.atom) return at > s.plain ? s.pos + 1 : s.pos;
      return s.pos + (at - s.plain);
    }
    last = s.atom ? s.pos + 1 : s.pos + s.len;
  }
  return last;
}

/** Plain-text offset of a ProseMirror position (nearest segment). */
export function posToPlain(pt: PlainText, pos: number): number {
  let best = 0;
  for (const s of pt.segs) {
    if (pos < s.pos) break;
    if (s.atom) best = pos > s.pos ? s.plain + s.len : s.plain;
    else best = s.plain + Math.min(pos - s.pos, s.len);
  }
  return best;
}

// ---------------------------------------------------------------------------
// Sections, for comparing one section with another in the diff views. They
// follow the same rules as markdown/sections.ts: top-level headings only, a
// section running to the next heading of the same or higher level.
// ---------------------------------------------------------------------------

/** Every section of the document, as ProseMirror positions. */
export function docSections(doc: PMNode): Section[] {
  const heads: { text: string; level: number; from: number }[] = [];
  doc.forEach((n, pos) => {
    if (n.type.name !== "heading") return;
    // A soft line break (a setext heading over two lines) reads as a space,
    // as markdown/sections.ts reads it.
    const text = n.textBetween(0, n.content.size, "", (leaf) =>
      leaf.type.name === "softBreak" ? " " : "",
    );
    heads.push({ text: text.trim(), level: Number(n.attrs.level), from: pos });
  });
  return heads.map((h, i) => {
    const next = heads.slice(i + 1).find((x) => x.level <= h.level);
    return { ...h, to: next ? next.from : doc.content.size };
  });
}

/** The span of the rendered text a section covers, from its heading to its last character. */
export function sectionPlainRange(pt: PlainText, s: Section): [number, number] {
  return [posToPlain(pt, s.from + 1), posToPlain(pt, s.to)];
}

/**
 * The section a position is in: the innermost one, or with `level`, the one
 * at that level (none when the position isn't under a heading of that level).
 */
export function sectionAround(doc: PMNode, pos: number, level?: number): Section | null {
  let found: Section | null = null;
  for (const s of docSections(doc))
    if (s.from <= pos && pos < s.to && (level === undefined || s.level === level)) found = s;
  return found;
}
