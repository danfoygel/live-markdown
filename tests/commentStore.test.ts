// Comment threads live in the doc's companion file, so they're committed with it,
// and docs outside a repo can't have any (server/comments.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommentStore, formatForClaude } from "../server/comments";
import { parseEvents, threadsOf } from "../shared/companion";
import type { Anchor } from "../shared/types";

const anchor: Anchor = { exact: "storage", prefix: "durable ", suffix: ".", start: 8 };

let dir: string;
let repo: string;
let data: string;
let outside: string;
// The repo root for a doc, without running git: docs under `repo` are in it.
const rootOf = (doc: string) => (doc.startsWith(`${repo}/`) ? repo : null);
const make = () => new CommentStore(data, repo, rootOf);
const companion = () => join(repo, "docs", "PLAN.history.html");
const stored = () => threadsOf(parseEvents(readFileSync(companion(), "utf8")).events);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "comments-"));
  repo = join(dir, "repo");
  data = join(dir, "data");
  outside = join(dir, "elsewhere");
  for (const d of [join(repo, "docs"), data, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repo, "docs", "PLAN.md"), "# Plan\n");
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("CommentStore", () => {
  test("keeps a repo doc's threads in the companion file beside it", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const t = make().createThread(doc, anchor, "Why durable?");
    expect(stored()).toEqual([{ ...t, path: "" }]);
    expect(readFileSync(companion(), "utf8")).not.toContain(repo);
    expect(existsSync(join(repo, ".comments"))).toBe(false);
  });

  test("a new server finds the threads by id and by doc", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const t = make().createThread(doc, anchor, "Why durable?");
    const again = make();
    expect(again.getThread(t.id)?.messages[0].body).toBe("Why durable?");
    expect(again.threadsFor(doc)[0].path).toBe(doc);
  });

  test("finds threads committed in the repo that this machine never saw", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const t = make().createThread(doc, anchor, "From a teammate");
    rmSync(data, { recursive: true });
    mkdirSync(data);
    expect(make().getThread(t.id)?.path).toBe(doc);
  });

  test("re-reads the file when it changes on disk (a pull or branch switch)", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "first");
    const line = JSON.stringify({
      id: "m_x",
      ts: "2099-01-01T00:00:00.000Z",
      type: "message",
      t: t.id,
      by: "claude",
      body: "pulled",
    });
    writeFileSync(companion(), readFileSync(companion(), "utf8").replace("\nnull\n", `\n${line},\nnull\n`));
    expect(s.getThread(t.id)?.messages.map((m) => m.body)).toEqual(["first", "pulled"]);
  });

  test("replies are written through, and with history off a resolved or deleted thread is gone", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    s.addMessage(t.id, "claude", "a");
    expect(stored()[0].messages).toHaveLength(2);
    expect(s.setState(t.id, "resolved")?.state).toBe("resolved");
    const other = s.createThread(doc, anchor, "second");
    s.deleteThread(other.id);
    expect(s.threadsFor(doc)).toEqual([]);
    expect(s.getThread(t.id)).toBeUndefined();
    const text = readFileSync(companion(), "utf8");
    expect(text).not.toContain('"body":"q"');
    expect(text).not.toContain("second");
  });

  test("an unchanged anchor isn't rewritten", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    const before = statSync(companion());
    s.updateAnchor(t.id, { ...anchor });
    expect(statSync(companion()).ino).toBe(before.ino); // a write replaces the file
  });

  test("a thumbs-up on a message is stored, and can be taken back", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "Shall I remove it?", undefined, "claude");
    const m = t.messages[0].id;
    expect(s.react(t.id, m, true)?.message.reaction).toBe("up");
    expect(stored()[0].messages[0].reaction).toBe("up");
    expect(s.react(t.id, m, false)?.message.reaction).toBeUndefined();
    expect(s.react(t.id, "m_missing", true)).toBeUndefined();
  });

  describe("editing the user's messages", () => {
    const doc = () => join(repo, "docs", "PLAN.md");
    const text = (s: CommentStore, id: string) => formatForClaude(s.getThread(id)!, "PLAN.md", "cli");

    test("a comment Claude never got is just sent as it now reads", () => {
      const s = make();
      const t = s.createThread(doc(), anchor, "do tht");
      expect(s.editMessage(t.id, t.messages[0].id, "do that")?.changed).toBe(true);
      expect(make().getThread(t.id)?.messages[0].body).toBe("do that");
      expect(text(s, t.id)).toContain("New comment");
      expect(text(s, t.id)).not.toContain("tht");
    });

    test("one Claude got waits again, and is sent with what it said before", () => {
      const s = make();
      const t = s.createThread(doc(), anchor, "cut it");
      s.setState(t.id, "delivered");
      s.markDone(t.id);
      s.editMessage(t.id, t.messages[0].id, "shorten it");
      s.editMessage(t.id, t.messages[0].id, "halve it"); // still unsent
      expect(s.getThread(t.id)).toMatchObject({ state: "waiting", done: false });
      const sent = text(make(), t.id); // survives a restart
      expect(sent).toContain("Edited comment");
      expect(sent).toContain("It now says: halve it");
      expect(sent).toContain("It said before: cut it");
      s.setState(t.id, "delivered");
      expect(s.getThread(t.id)?.pendingEdit).toBeUndefined();
    });

    test("a new reply goes first, with an unsent edit of an earlier comment noted", () => {
      const s = make();
      const t = s.createThread(doc(), anchor, "cut it");
      s.addMessage(t.id, "claude", "Done.");
      s.editMessage(t.id, t.messages[0].id, "shorten it");
      s.addMessage(t.id, "you", "and the title");
      const sent = text(s, t.id);
      expect(sent).toContain("New reply");
      expect(sent).toContain("Reply: and the title");
      expect(sent).toContain('edited an earlier comment: "shorten it" (it said: "cut it")');
    });

    test("a failed send keeps the edits for next time", () => {
      const s = make();
      const t = s.createThread(doc(), anchor, "one");
      s.setState(t.id, "delivered");
      s.editMessage(t.id, t.messages[0].id, "two");
      const pending = s.getThread(t.id)!.pendingEdit;
      s.setState(t.id, "delivered");
      s.undelivered(t.id, pending);
      expect(s.getThread(t.id)?.state).toBe("waiting");
      expect(text(s, t.id)).toContain("It said before: one");
    });

    test("the same text changes nothing, and Claude's messages can't be edited", () => {
      const s = make();
      const t = s.createThread(doc(), anchor, "q");
      s.addMessage(t.id, "claude", "a");
      expect(s.editMessage(t.id, t.messages[0].id, "q")?.changed).toBe(false);
      expect(s.getThread(t.id)?.state).toBe("replied");
      expect(s.editMessage(t.id, t.messages[1].id, "b")).toBeUndefined();
      expect(s.editMessage(t.id, "m_missing", "b")).toBeUndefined();
    });
  });

  test("a doc outside any repo can't be commented on", () => {
    const doc = join(outside, "notes.md");
    writeFileSync(doc, "x\n");
    const s = make();
    expect(s.canComment(doc)).toBe(false);
    expect(() => s.createThread(doc, anchor, "q")).toThrow("git repo");
    expect(s.threadsFor(doc)).toEqual([]);
    expect(existsSync(join(outside, ".comments"))).toBe(false);
    expect(existsSync(join(data, "comments"))).toBe(false);
  });
});
