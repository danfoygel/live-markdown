// Comments follow a doc that's renamed in git, and can be re-attached when git
// can't tell where it went (server/comments.ts, server/git.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommentStore } from "../server/comments";
import { earlierPaths } from "../server/git";
import { quotesFrom } from "../server/quoteAnchor";
import type { Anchor } from "../shared/types";

const anchor: Anchor = { exact: "storage", prefix: "durable ", suffix: ".", start: 8 };

let dir: string;
let repo: string;
const git = (...args: string[]) => {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo },
  );
  if (!r.success) throw new Error(r.stderr.toString());
};
const make = () => new CommentStore(join(dir, "data"), repo);
const at = (p: string) => join(repo, p);
const sidecar = (p: string) => at(p.replace(/\.md$/, ".history.html"));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rename-")));
  repo = join(dir, "repo");
  mkdirSync(join(repo, "docs"), { recursive: true });
  mkdirSync(join(dir, "data"));
  git("init", "-q");
  writeFileSync(at("docs/old é.md"), "# Plan\n\nWe need durable storage.\n\nAnd more text.\n");
  git("add", ".");
  git("commit", "-qm", "one");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a rename git knows about", () => {
  test("staged: the comments move, under the same id and only one path", () => {
    const s = make();
    const t = s.createThread(at("docs/old é.md"), anchor, "q");
    git("mv", "docs/old é.md", "new.md");
    expect(s.followRename(at("new.md"))).toBe("docs/old é.md");
    expect(s.threadsFor(at("new.md")).map((x) => x.id)).toEqual([t.id]);
    expect(s.getThread(t.id)?.path).toBe(at("new.md"));
    expect(s.allThreads()).toHaveLength(1);
    expect(existsSync(sidecar("docs/old é.md"))).toBe(false);
    expect(make().getThread(t.id)?.path).toBe(at("new.md"));
  });

  test("committed, over several renames", () => {
    const s = make();
    s.createThread(at("docs/old é.md"), anchor, "q");
    git("mv", "docs/old é.md", "b.md");
    git("commit", "-qm", "two");
    git("mv", "b.md", "c.md");
    git("commit", "-qm", "three");
    git("mv", "c.md", "d.md");
    expect(earlierPaths(at("d.md"))).toEqual(["c.md", "b.md", "docs/old é.md"]);
    expect(s.followRename(at("d.md"))).toBe("docs/old é.md");
  });

  test("leaves a doc alone that already has comments, or whose old name is still there", () => {
    const s = make();
    s.createThread(at("docs/old é.md"), anchor, "q");
    git("mv", "docs/old é.md", "new.md");
    writeFileSync(at("docs/old é.md"), "back again\n");
    expect(s.followRename(at("new.md"))).toBeNull();
    rmSync(at("docs/old é.md"));
    s.createThread(at("new.md"), anchor, "mine");
    expect(s.followRename(at("new.md"))).toBeNull();
    expect(existsSync(sidecar("docs/old é.md"))).toBe(true);
  });

  test("git's history isn't searched when no comments file has lost its doc", () => {
    const s = make();
    s.followRename(at("docs/old é.md"), () => {
      throw new Error("ran git");
    });
  });
});

test("a search that found nothing isn't repeated until git's index changes", () => {
  const s = make();
  s.createThread(at("docs/old é.md"), anchor, "q");
  renameSync(at("docs/old é.md"), at("new.md"));
  let searches = 0;
  const look = () => s.followRename(at("new.md"), (d) => (searches++, earlierPaths(d)));
  look();
  look();
  expect(searches).toBe(1);
  git("add", "-A");
  expect(look()).toBe("docs/old é.md");
});

describe("a plain move", () => {
  test("isn't followed, but is listed and can be attached", () => {
    const s = make();
    const t = s.createThread(at("docs/old é.md"), anchor, "q");
    renameSync(at("docs/old é.md"), at("new.md"));
    expect(s.followRename(at("new.md"))).toBeNull();
    expect(s.orphans(at("new.md")).map((o) => o.path)).toEqual(["docs/old é.md"]);
    expect(s.attach(at("new.md"), "docs/old é.md")).toBe(true);
    expect(s.threadsFor(at("new.md")).map((x) => x.id)).toEqual([t.id]);
    expect(s.orphans(at("new.md"))).toEqual([]);
  });

  test("attaching keeps comments the doc already has", () => {
    const s = make();
    s.createThread(at("docs/old é.md"), anchor, "old");
    renameSync(at("docs/old é.md"), at("new.md"));
    s.createThread(at("new.md"), anchor, "new");
    s.attach(at("new.md"), "docs/old é.md");
    expect(make().threadsFor(at("new.md")).map((t) => t.messages[0].body)).toEqual(["old", "new"]);
  });

  test("only a listed file can be attached", () => {
    const s = make();
    s.createThread(at("docs/old é.md"), anchor, "q");
    writeFileSync(at("new.md"), "x\n");
    for (const from of ["docs/old é.md", "../outside.md", "nope.md"])
      expect(s.attach(at("new.md"), from)).toBe(false);
    expect(existsSync(sidecar("docs/old é.md"))).toBe(true);
  });
});

test("a quote matches with its surroundings, not on one common word", () => {
  expect(quotesFrom("We need durable storage. And", { ...anchor, prefix: "need durable " })).toBe(true);
  expect(quotesFrom("Other storage here", { ...anchor, prefix: "need durable " })).toBe(false);
  expect(quotesFrom("the plan", { exact: "plan", prefix: "", suffix: "", start: 0 })).toBe(false);
});
