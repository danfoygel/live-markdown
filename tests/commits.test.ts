// Short commit titles: drop the prefix most of a doc's commit subjects share.
import { expect, test } from "bun:test";
import type { Commit } from "../shared/types";
import { commitLabel, commitTitles } from "../web/lib/commits";

const c = (short: string, subject: string): Commit => ({
  hash: `${short}000`,
  short,
  subject,
  when: "",
  at: "",
  author: "",
  path: "doc.md",
});

test("a prefix shared with two other commits is dropped at a word boundary", () => {
  const commits = [
    c("aaa", "docs: 'Cool Ways' draft, eleventh pass (review)"),
    c("bbb", "docs: 'Cool Ways' draft, eighth pass (editor)"),
    c("ccc", "docs: 'Cool Ways' draft, seventh pass"),
    c("ddd", "docs: baseline of the 'Cool Ways' post"),
  ];
  const t = commitTitles(commits);
  expect(t.get("bbb000")).toBe("…eighth pass (editor)");
  expect(t.get("aaa000")).toBe("…eleventh pass (review)");
  expect(t.get("ddd000")).toBe("docs: baseline of the 'Cool Ways' post");
  expect(commitLabel(commits[1], t)).toBe("bbb eighth pass (editor)");
});

test("a prefix only one other commit shares is kept", () => {
  const commits = [
    c("aaa", "feat(lab/editor): local images"),
    c("bbb", "feat(lab/editor): fold less in the diff view"),
    c("ccc", "fix(lab/editor): typo"),
  ];
  const t = commitTitles(commits);
  expect(t.get("aaa000")).toBe("feat(lab/editor): local images");
});
