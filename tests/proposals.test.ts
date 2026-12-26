// The logic behind review mode: where a proposal applies, when it's out of
// date, and that a draft saved as proposals always comes back as it was.
import { describe, expect, test } from "bun:test";
import { modesOf, parseEvents, eventLine, proposalsOf, withProposals, type LogEvent } from "../shared/companion";
import { anchorAt, applyChanges, changesBetween, draftOf, follow, locate, pin, saveDraft } from "../shared/proposals";
import type { Proposal } from "../shared/types";

let n = 0;
const make = (a: Pick<Proposal, "before" | "after" | "prefix" | "suffix" | "start">, by: "you" | "claude" = "you"): Proposal => ({
  id: `p_${++n}`, by, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...a,
});
const on = (text: string, before: string, after: string, from = text.indexOf(before)) =>
  make({ ...anchorAt(text, from, from + before.length), after });

const DOC = `# Plan

First paragraph, about storage.

- one
- two
- three

Second paragraph, about sync.

## Later

TODO

Last words.
`;

describe("locate", () => {
  test("a proposal moves with its passage when other text changes", () => {
    const p = on(DOC, "Second paragraph, about sync.", "x");
    const now = DOC.replace("First paragraph, about storage.", "A much longer first paragraph.");
    expect(now.slice(locate(now, p)!.from)).toStartWith("Second paragraph");
  });
  test("a changed passage is out of date, and pinned with the text there now", () => {
    const p = on(DOC, "Second paragraph, about sync.", "x");
    const now = DOC.replace("about sync", "about merging");
    expect(locate(now, p)).toBeNull();
    const at = pin(now, p);
    expect(now.slice(at.from, at.to)).toBe("Second paragraph, about merging.");
  });
  test("a deleted passage is out of date, with nothing there now", () => {
    const p = on(DOC, "Second paragraph, about sync.\n\n", "x");
    const now = DOC.replace("Second paragraph, about sync.\n\n", "");
    expect(locate(now, p)).toBeNull();
    const at = pin(now, p);
    expect(at.from).toBe(at.to);
    expect(now.slice(at.from)).toStartWith("## Later");
  });
  test("the same words elsewhere aren't taken for a passage that changed", () => {
    const text = "Alpha section starts here.\n\nTODO\n\nMiddle of the document.\n\nTODO\n\nThe end of it all.\n";
    const p = on(text, "TODO", "done");
    const now = text.replace("TODO", "Written");
    expect(locate(now, p)).toBeNull();
  });
  test("an addition stays between its neighbours", () => {
    const at = DOC.indexOf("\n\nSecond");
    const p = make({ ...anchorAt(DOC, at, at), after: "\n\nNew." });
    const now = DOC.replace("# Plan", "# The plan");
    expect(draftOf(now, [p])).toBe(now.replace("- three", "- three\n\nNew."));
  });
});

test("follow keeps a proposal on its own copy of repeated text", () => {
  const text = "- TODO\n- TODO\n- TODO\n";
  const p = on(text, "TODO", "x", 9);
  const now = "- first\n- TODO\n- TODO\n- TODO\n";
  const [q] = follow(text, now, [[0, 0, "- first\n"]], [p]);
  expect(draftOf(now, [q])).toBe("- first\n- TODO\n- x\n- TODO\n");
});

describe("changesBetween", () => {
  const cases: [string, string][] = [
    [DOC, DOC.replace("storage", "disks").replace("- two", "- 2")],
    [DOC, DOC.replace("- two\n", "")],
    [DOC, DOC.replace("Last words.\n", "")],
    [DOC, DOC.replace("# Plan\n\n", "")],
    [DOC, `${DOC}\nMore.\n`],
    [DOC, DOC.replace("TODO\n\n", "TODO\n\n\n\n")],
    [DOC, `---\na: 1\n---\n\n${DOC}`],
    [DOC, ""],
    ["", DOC],
    ["\n", "Hello\n"],
    ["1. a\n2. b\n3. c\n", "1. a\n2. c\n"],
    ["a\nb\nc\n", "a\n\nb\nc"],
  ];
  test.each(cases)("applied, they give the new text %#", (a, b) => {
    expect(applyChanges(a, changesBetween(a, b))).toBe(b);
  });
  test("two edited blocks are two changes", () => {
    expect(changesBetween(...cases[0])).toHaveLength(2);
  });
  test("random edits round-trip through proposals", () => {
    let seed = 7;
    const rnd = (k: number) => (seed = (seed * 48271) % 2147483647) % k;
    const words = ["x", " ", "\n", "\n\n", "- ", "TODO", "**b**", "# ", "1. ", "", "`"];
    for (let round = 0; round < 300; round++) {
      let draft = DOC;
      let mine: Proposal[] = [];
      for (let step = 0; step < 4; step++) {
        const at = rnd(draft.length + 1);
        draft = draft.slice(0, at) + words[rnd(words.length)] + draft.slice(at + rnd(12));
        const r = saveDraft(DOC, draft, mine, "review", (a) => make(a));
        expect(r.text).toBe(DOC);
        expect(draftOf(DOC, r.mine)).toBe(draft);
        mine = r.mine;
      }
    }
  });
});

describe("saveDraft", () => {
  test("typing on in a proposed paragraph keeps the proposal, and undoing it withdraws it", () => {
    const one = saveDraft(DOC, DOC.replace("storage", "disk"), [], "review", (a) => make(a));
    const two = saveDraft(DOC, DOC.replace("storage", "disks"), one.mine, "review", (a) => make(a));
    expect(two.mine.map((p) => p.id)).toEqual(one.mine.map((p) => p.id));
    expect(two.mine[0].after).toContain("disks");
    const none = saveDraft(DOC, DOC, two.mine, "review", (a) => make(a));
    expect(none.mine).toEqual([]);
    expect(none.withdrawn.map((p) => p.id)).toEqual([two.mine[0].id]);
  });
  test("in edit mode, new edits land while a waiting proposal keeps waiting", () => {
    const { mine } = saveDraft(DOC, DOC.replace("sync", "merging"), [], "review", (a) => make(a));
    const draft = DOC.replace("sync", "merging").replace("storage", "disks");
    const r = saveDraft(DOC, draft, mine, "edit", (a) => make(a));
    expect(r.text).toBe(DOC.replace("storage", "disks"));
    expect(draftOf(r.text, r.mine)).toBe(draft);
    expect(r.mine[0].id).toBe(mine[0].id);
  });
  test("an out-of-date proposal is kept, not withdrawn, by a save", () => {
    const p = on(DOC, "Second paragraph, about sync.", "x");
    const now = DOC.replace("about sync", "about merging");
    const r = saveDraft(now, now, [p], "review", (a) => make(a));
    expect(r.mine).toEqual([p]);
  });
});

describe("the log", () => {
  const p = make({ before: "a", after: "</script>", prefix: "", suffix: "", start: 0 }, "claude");
  const back = (e: LogEvent[]) => parseEvents(e.map(eventLine).join("\n")).events;
  test("an open proposal reads back, and settling it leaves its id with history off", () => {
    const open = back(withProposals([], [p]));
    expect(proposalsOf(open)).toEqual([p]);
    const done = withProposals(open, [], [{ id: p.id, state: "approved" }]);
    expect(proposalsOf(done)).toEqual([]);
    // Merged with a branch where it was still open, it stays settled.
    expect(proposalsOf(back([...done, ...open]))).toEqual([]);
    expect(JSON.stringify(done)).not.toContain("script");
  });
  test("with history on, a settled proposal is kept as what became of it", () => {
    const h: LogEvent = { id: "history", ts: "2026-01-01T00:00:00.000Z", type: "history", on: true };
    const done = withProposals(withProposals([h], [p]), [], [{ id: p.id, state: "rejected" }]);
    expect(done.find((e) => e.id === p.id)).toMatchObject({ state: "rejected", after: p.after });
  });
  test("a doc starts with both in edit", () => {
    expect(modesOf([])).toEqual({ you: "edit", claude: "edit" });
  });
});
