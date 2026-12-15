// Sections of a markdown document, for comparing one section with another in
// the diff views. A section runs from a top-level heading to the next
// top-level heading of the same or higher level (or the end of the file), as
// Pangram's "sections left out" does. Headings inside toggles, lists and
// quotes don't start sections.
//
// Sections are named by their heading's rendered text, compared loosely
// (`sectionKey`). A name two headings share can't be resolved, so it's
// refused rather than guessed.

import type * as M from "mdast";
import { groupToggles, parseMarkdown } from "./convert";

export type Section = { text: string; level: number; from: number; to: number };

/** How a heading's text is compared: trimmed, spacing collapsed, no trailing colon, any case. */
export function sectionKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").replace(/:$/, "").toLowerCase();
}

// A heading's text as the editor renders it (its textContent): text and code,
// without raw HTML or image captions.
function phrasingText(nodes: M.PhrasingContent[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.type === "text" || n.type === "inlineCode") out += n.value;
    else if ("children" in n) out += phrasingText(n.children as M.PhrasingContent[]);
  }
  return out;
}

/** Every section, in document order, as source offsets into `src`. */
export function markdownSections(src: string): Section[] {
  return sectionsOf(parseMarkdown(src), src);
}

function sectionsOf(root: M.Root, src: string): Section[] {
  const heads: { text: string; level: number; from: number }[] = [];
  for (const n of groupToggles(root.children)) {
    if (n.type !== "heading" || n.position?.start.offset === undefined) continue;
    heads.push({
      text: phrasingText(n.children).trim(),
      level: n.depth,
      from: n.position.start.offset,
    });
  }
  return heads.map((h, i) => {
    const next = heads.slice(i + 1).find((x) => x.level <= h.level);
    return { ...h, to: next ? next.from : src.length };
  });
}

export type SectionLookup =
  | { ok: true; section: Section }
  | { ok: false; reason: "missing" | "ambiguous" };

export function findSection(sections: Section[], heading: string): SectionLookup {
  const key = sectionKey(heading);
  const hits = sections.filter((s) => sectionKey(s.text) === key);
  if (hits.length === 1) return { ok: true, section: hits[0] };
  return { ok: false, reason: hits.length ? "ambiguous" : "missing" };
}

/**
 * The markdown of the section under `heading`, heading line included, plus
 * the file's link and footnote definitions from outside it, so a
 * `[text][ref]` in the section still renders as a link.
 */
export function sliceSection(
  src: string,
  heading: string,
): { ok: true; text: string } | { ok: false; reason: "missing" | "ambiguous" } {
  const root = parseMarkdown(src);
  const r = findSection(sectionsOf(root, src), heading);
  if (!r.ok) return r;
  const { from, to } = r.section;
  const defs = root.children
    .filter((n) => n.type === "definition" || n.type === "footnoteDefinition")
    .map((n) => [n.position?.start.offset ?? -1, n.position?.end.offset ?? -1])
    .filter(([a, b]) => a >= 0 && (b <= from || a >= to))
    .map(([a, b]) => src.slice(a, b));
  const body = src.slice(from, to).replace(/\s+$/, "");
  return { ok: true, text: [body, ...defs].join("\n\n") + "\n" };
}

/**
 * When a compared heading is renamed (`before` -> `after`), the new name of
 * the section in its place: same position among the sections and same level,
 * with the section count unchanged. Null when `name` is still there, or the
 * rename can't be told apart from a restructure.
 */
export function renamedSection(before: string, after: string, name: string): string | null {
  const now = markdownSections(after);
  if (findSection(now, name).ok) return null;
  const was = markdownSections(before);
  const i = was.findIndex((s) => sectionKey(s.text) === sectionKey(name));
  if (i < 0 || was.length !== now.length) return null;
  const s = now[i];
  return s.text && s.level === was[i].level && findSection(now, s.text).ok ? s.text : null;
}

export function sectionProblem(heading: string, reason: "missing" | "ambiguous"): string {
  return reason === "missing"
    ? `There's no section called "${heading}".`
    : `Two sections are called "${heading}". Rename one to compare them.`;
}

// ---------------------------------------------------------------------------
// Diff baselines that aren't versions of the open file: another file
// (`file:<path>`), a section of another file (`file:<path>#<heading>`), or
// another section of the open file (`section:<heading>`).
// ---------------------------------------------------------------------------

export type OtherRef =
  | { kind: "file"; path: string; heading: string | null }
  | { kind: "section"; heading: string };

/** Splits a `file:` or `section:` ref; null for version refs (snap:, git:, head). */
export function parseOtherRef(ref: string): OtherRef | null {
  if (ref.startsWith("section:")) return { kind: "section", heading: ref.slice(8) };
  if (!ref.startsWith("file:")) return null;
  // The path ends at its markdown extension, so a "#" in the heading (or a
  // ".md" after it) doesn't confuse the split.
  const m = ref.slice(5).match(/^(.*?\.(?:md|markdown))(?:#(.*))?$/i);
  if (!m) return { kind: "file", path: ref.slice(5), heading: null };
  return { kind: "file", path: m[1], heading: m[2] || null };
}

export function fileRef(path: string, heading?: string): string {
  return heading ? `file:${path}#${heading}` : `file:${path}`;
}
