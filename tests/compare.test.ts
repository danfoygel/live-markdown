// Comparing the open file with another file or another section: section
// slicing (web/markdown/sections.ts and its editor-document twin in
// editor/plaintext.ts), the file: and section: refs that GET /api/version
// resolves (server/versions.ts), the origin guard in front of it, and the
// offset map that keeps a one-section view's comments in that section.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originGuard } from "../server/guard";
import { versionText } from "../server/versions";
import { diffDocs } from "../web/diff/engine";
import { offsetMapInto } from "../web/diff/textmap";
import { docSections, plainText, sectionAround, sectionPlainRange } from "../web/editor/plaintext";
import { parseDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";
import {
  fileRef,
  findSection,
  markdownSections,
  parseOtherRef,
  renamedSection,
  sliceSection,
} from "../web/markdown/sections";

const schema = editorSchema();

const OFFERS = `# Offers

Intro line.

## Offer for Ada

Dear Ada,

We're delighted to offer you the role, starting on March 1 at $90,000 a year.

### Notes

Send by Friday.

## Offer for Grace

Dear Grace,

We're delighted to offer you the role, starting on April 1 at $95,000 a year.
`;

const slice = (src: string, heading: string) => {
  const r = sliceSection(src, heading);
  if (!r.ok) throw new Error(r.reason);
  return r.text;
};

describe("sections of a markdown file", () => {
  test("a section runs to the next heading of the same or higher level", () => {
    const secs = markdownSections(OFFERS);
    expect(secs.map((s) => [s.text, s.level])).toEqual([
      ["Offers", 1],
      ["Offer for Ada", 2],
      ["Notes", 3],
      ["Offer for Grace", 2],
    ]);
    const ada = slice(OFFERS, "Offer for Ada");
    expect(ada.startsWith("## Offer for Ada\n")).toBe(true);
    expect(ada).toContain("### Notes\n\nSend by Friday.");
    expect(ada).not.toContain("Grace");
    expect(slice(OFFERS, "Notes")).toBe("### Notes\n\nSend by Friday.\n");
    // The last one runs to the end of the file, and the title holds them all.
    expect(slice(OFFERS, "Offer for Grace")).toEndWith("$95,000 a year.\n");
    expect(slice(OFFERS, "Offers")).toBe(OFFERS);
  });

  test("names match loosely, and a missing or shared name is refused", () => {
    expect(slice(OFFERS, "  offer   for ADA: ")).toBe(slice(OFFERS, "Offer for Ada"));
    expect(sliceSection(OFFERS, "Offer for Linus")).toEqual({ ok: false, reason: "missing" });
    const twice = `${OFFERS}\n## Offer for Ada\n\nA second draft.\n`;
    expect(sliceSection(twice, "Offer for Ada")).toEqual({ ok: false, reason: "ambiguous" });
  });

  test("headings in code, toggles, lists and quotes don't start sections", () => {
    const src = [
      "## A",
      "",
      "```md",
      "## Not a heading",
      "```",
      "",
      "<details>",
      "<summary>More</summary>",
      "",
      "## Inside a toggle",
      "",
      "</details>",
      "",
      "- ## In a list",
      "",
      "> ## In a quote",
      "",
      "## B",
      "",
      "Last.",
      "",
    ].join("\n");
    expect(markdownSections(src).map((s) => s.text)).toEqual(["A", "B"]);
    expect(slice(src, "A")).toContain("## Inside a toggle");
    expect(slice(src, "B")).toBe("## B\n\nLast.\n");
  });

  test("setext headings, and heading text as the editor renders it", () => {
    const src = "Title\n=====\n\nOne.\n\nPart **two** `x` [link](https://a.b)\n----\n\nTwo.\n";
    expect(markdownSections(src).map((s) => [s.text, s.level])).toEqual([
      ["Title", 1],
      ["Part two x link", 2],
    ]);
    expect(slice(src, "part two x link")).toEndWith("Two.\n");
  });

  test("link and footnote definitions from outside a section come along", () => {
    const src = [
      "## A",
      "",
      "See [the doc][d] and a note[^n].",
      "",
      "## B",
      "",
      "Also [the doc][d].",
      "",
      "[d]: https://example.com/doc",
      "",
      "[^n]: The note.",
      "",
    ].join("\n");
    expect(slice(src, "A")).toBe(
      "## A\n\nSee [the doc][d] and a note[^n].\n\n[d]: https://example.com/doc\n\n[^n]: The note.\n",
    );
    // B holds them already, so they aren't doubled.
    expect(slice(src, "B").match(/\[d\]:/g)?.length).toBe(1);
    // And the slice renders the reference as a link.
    const { doc } = parseDocument(slice(src, "A"), schema);
    let linked = false;
    doc.descendants((n) => {
      if (n.isText && n.text === "the doc" && n.marks.some((m) => m.type.name === "link"))
        linked = true;
    });
    expect(linked).toBe(true);
  });

  test("a renamed heading is followed to its new name", () => {
    const after = OFFERS.replace("## Offer for Ada", "## Offer for Ada Byron");
    expect(renamedSection(OFFERS, after, "Offer for Ada")).toBe("Offer for Ada Byron");
    // Still there: nothing to follow.
    expect(renamedSection(OFFERS, after, "Offer for Grace")).toBeNull();
    // A section added or removed meanwhile is a restructure, not a rename.
    const restructured = after.replace("### Notes\n\nSend by Friday.\n\n", "");
    expect(renamedSection(OFFERS, restructured, "Offer for Ada")).toBeNull();
    // Nor is a change of level, or a new name another heading has.
    expect(
      renamedSection(OFFERS, OFFERS.replace("## Offer for Ada", "# Offer for Ada"), "x"),
    ).toBeNull();
    const clash = OFFERS.replace("## Offer for Ada", "## Offer for Grace");
    expect(renamedSection(OFFERS, clash, "Offer for Ada")).toBeNull();
  });

  test("two sections diff like two documents", () => {
    const rows = diffDocs(slice(OFFERS, "Offer for Ada"), slice(OFFERS, "Offer for Grace")).rows;
    expect(rows[0].type).toBe("mod");
    expect(rows.some((r) => r.type === "del")).toBe(true); // Ada's notes
  });
});

describe("file: and section: refs", () => {
  test("parsing", () => {
    expect(parseOtherRef("file:/a/b.md")).toEqual({ kind: "file", path: "/a/b.md", heading: null });
    expect(parseOtherRef("file:/a/b.md#Offer for Ada")).toEqual({
      kind: "file",
      path: "/a/b.md",
      heading: "Offer for Ada",
    });
    // The path ends at its extension, so "#" and ".md" can appear in the heading.
    expect(parseOtherRef("file:/a/b.MD#Notes on c.md #2")).toEqual({
      kind: "file",
      path: "/a/b.MD",
      heading: "Notes on c.md #2",
    });
    expect(parseOtherRef("file:/a/b.markdown#")).toEqual({
      kind: "file",
      path: "/a/b.markdown",
      heading: null,
    });
    expect(parseOtherRef("section:Offer for Ada")).toEqual({
      kind: "section",
      heading: "Offer for Ada",
    });
    for (const ref of ["snap:abc", "git:abc|x.md", "head", ""])
      expect(parseOtherRef(ref)).toBeNull();
    expect(parseOtherRef(fileRef("/a/b.md", "X"))).toEqual({
      kind: "file",
      path: "/a/b.md",
      heading: "X",
    });
  });

  const dir = mkdtempSync(join(tmpdir(), "editor-compare-"));
  const open = join(dir, "offers.md");
  const other = join(dir, "other.md");
  writeFileSync(open, OFFERS);
  writeFileSync(other, "# Other\n\nSomething else.\n");
  writeFileSync(join(dir, "notes.txt"), "not markdown");
  mkdirSync(join(dir, "folder.md"));

  test("another markdown file, whole or one section", () => {
    expect(versionText(open, fileRef(other))).toEqual({
      text: "# Other\n\nSomething else.\n",
      source: other,
    });
    expect(versionText(other, fileRef(open, "Offer for Grace"))).toEqual({
      text: slice(OFFERS, "Offer for Grace"),
      source: open,
    });
    // Paths go through the same rules as the rest of the server.
    expect(versionText(open, `file:${dir}/../${dir.split("/").pop()}/other.md`)).toMatchObject({
      source: other,
    });
  });

  test("another section of the open file", () => {
    expect(versionText(open, "section:Offer for Ada")).toEqual({
      text: slice(OFFERS, "Offer for Ada"),
    });
  });

  test("anything that isn't a markdown file is refused", () => {
    const status = (ref: string) => {
      const r = versionText(open, ref);
      return "status" in r ? r.status : 200;
    };
    expect(status(`file:${join(dir, "notes.txt")}`)).toBe(400);
    expect(status("file:/etc/passwd")).toBe(400);
    expect(status("file:../../../etc/passwd")).toBe(400);
    expect(status("file:")).toBe(400);
    expect(status(`file:${join(dir, "missing.md")}`)).toBe(404);
    expect(status(`file:${join(dir, "folder.md")}`)).toBe(404); // a folder
  });

  test("a missing or shared section name is an error, not a guess", () => {
    const missing = versionText(open, fileRef(open, "Offer for Linus"));
    expect(missing).toMatchObject({ status: 404 });
    expect("error" in missing && missing.error).toContain("no section called");
    // 400, since the web client takes a 409 for a save conflict.
    const twice = join(dir, "twice.md");
    writeFileSync(twice, "## A\n\nOne.\n\n## A\n\nTwo.\n");
    expect(versionText(open, fileRef(twice, "A"))).toMatchObject({ status: 400 });
    expect(versionText(twice, "section:A")).toMatchObject({ status: 400 });
  });
});

describe("the origin guard in front of /api/version", () => {
  const guard = originGuard(3070);
  const req = (headers: Record<string, string>) =>
    new Request("http://localhost:3070/api/version?path=a.md&ref=file:b.md", { headers });

  test("the editor's own pages and Claude's CLI get through", () => {
    expect(guard(req({ host: "localhost:3070", origin: "http://localhost:3070" }))).toBeNull();
    expect(guard(req({ host: "127.0.0.1:3070", origin: "http://127.0.0.1:3070" }))).toBeNull();
    expect(guard(req({ host: "localhost:3070" }))).toBeNull();
  });

  test("other origins and hosts are refused", () => {
    expect(guard(req({ host: "localhost:3070", origin: "https://evil.example" }))?.status).toBe(
      403,
    );
    // Another editor server on another port is another origin too.
    expect(guard(req({ host: "localhost:3070", origin: "http://localhost:3071" }))?.status).toBe(
      403,
    );
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1.
    expect(guard(req({ host: "evil.example:3070" }))?.status).toBe(403);
  });

  test("a <script> or <img> from another site, which sends no Origin, is refused", () => {
    const from = (site: string) => guard(req({ host: "localhost:3070", "sec-fetch-site": site }));
    expect(from("cross-site")?.status).toBe(403);
    // Another localhost port is the same site but another origin.
    expect(from("same-site")?.status).toBe(403);
    expect(from("same-origin")).toBeNull();
    // Typed into the address bar, or opened by the browser pane.
    expect(from("none")).toBeNull();
  });
});

describe("sections of the editor's document", () => {
  const { doc } = parseDocument(OFFERS, schema);
  const pt = plainText(doc);
  const posOf = (text: string) => {
    let at = -1;
    doc.descendants((n, pos) => {
      if (at < 0 && n.isText && n.text!.includes(text)) at = pos + n.text!.indexOf(text);
    });
    return at;
  };
  const range = (heading: string) => {
    const r = findSection(docSections(doc), heading);
    if (!r.ok) throw new Error(r.reason);
    return sectionPlainRange(pt, r.section);
  };

  test("the same sections as the markdown", () => {
    expect(docSections(doc).map((s) => [s.text, s.level])).toEqual(
      markdownSections(OFFERS).map((s) => [s.text, s.level]),
    );
    // A setext heading over two lines: its soft break reads as a space on both sides.
    const two = "Offer for\nAda\n---\n\nText.\n";
    const names = (d: typeof doc) => docSections(d).map((s) => s.text);
    expect(names(parseDocument(two, schema).doc)).toEqual(["Offer for Ada"]);
    expect(markdownSections(two).map((s) => s.text.replace(/\s+/g, " "))).toEqual([
      "Offer for Ada",
    ]);
  });

  test("a section's span of the rendered text", () => {
    const [a, b] = range("Offer for Ada");
    expect(pt.text.slice(a, b)).toStartWith("Offer for Ada\n\nDear Ada,");
    expect(pt.text.slice(a, b)).toEndWith("Send by Friday.");
    const [c, d] = range("Offer for Grace");
    expect(pt.text.slice(c, d)).toStartWith("Offer for Grace");
    expect(pt.text.slice(c, d)).toEndWith("$95,000 a year.");
    expect(d).toBe(pt.text.length);
  });

  test("the section around the cursor", () => {
    expect(sectionAround(doc, posOf("Dear Grace"), 2)?.text).toBe("Offer for Grace");
    expect(sectionAround(doc, posOf("Dear Grace"))?.text).toBe("Offer for Grace");
    expect(sectionAround(doc, posOf("Dear Grace"), 3)).toBeNull();
    // Under a subheading: the innermost section, or the one at the level asked for.
    expect(sectionAround(doc, posOf("Send by"))?.text).toBe("Notes");
    expect(sectionAround(doc, posOf("Send by"), 2)?.text).toBe("Offer for Ada");
    // Above the first level-2 heading there's no level-2 section.
    expect(sectionAround(doc, posOf("Intro"), 2)).toBeNull();
    expect(sectionAround(doc, posOf("Intro"))?.text).toBe("Offers");
  });

  test("the diff's text for one section maps into that section, not its near-copy", () => {
    const [a, b] = range("Offer for Ada");
    // The diff's new side: this section's text, with an image caption read
    // slightly differently, as the diff does ("[alt]").
    const shown = pt.text.slice(a, b).replace("Dear Ada,", "Dear [Ada],");
    const m = offsetMapInto(shown, pt.text, a, b);
    const at = shown.indexOf("delighted");
    expect(pt.text.slice(m.forward(at), m.forward(at) + 9)).toBe("delighted");
    expect(m.forward(at)).toBeLessThan(b);
    const [f, t] = m.forwardRange(at, at + 9);
    expect(pt.text.slice(f, t)).toBe("delighted");
    // And back from the file's text to the diff's.
    const grace = pt.text.indexOf("delighted", b);
    expect(shown.slice(...m.backRange(m.forward(at), m.forward(at) + 9))).toBe("delighted");
    // Offsets in another section come out at the edge, as an empty range.
    const [x, y] = m.backRange(grace, grace + 9);
    expect(y - x).toBe(0);
  });
});
