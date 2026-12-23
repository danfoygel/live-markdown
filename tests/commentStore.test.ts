// Comment threads live in the doc's repo, in .comments/<path>.json, so they're
// committed with it (server/comments.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommentStore } from "../server/comments";
import { fileKey } from "../server/store";
import type { Anchor } from "../shared/types";

const anchor: Anchor = { exact: "storage", prefix: "durable ", suffix: ".", start: 8 };

let dir: string;
let repo: string;
let data: string;
let outside: string;
// The repo root for a doc, without running git: docs under `repo` are in it.
const rootOf = (doc: string) => (doc.startsWith(`${repo}/`) ? repo : null);
const make = () => new CommentStore(data, repo, rootOf);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "comments-"));
  repo = join(dir, "repo");
  data = join(dir, "data");
  outside = join(dir, "elsewhere");
  for (const d of [join(repo, "docs"), data, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repo, "docs", "PLAN.md"), "# Plan\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("CommentStore", () => {
  test("keeps a repo doc's threads in <repo>/.comments, by path in the repo", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const t = make().createThread(doc, anchor, "Why durable?");
    const file = join(repo, ".comments", "docs", "PLAN.md.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.version).toBe(1);
    expect(stored.path).toBe("docs/PLAN.md");
    expect(stored.threads[0].id).toBe(t.id);
    expect(stored.threads[0].path).toBeUndefined();
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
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
    const file = join(repo, ".comments", "docs", "PLAN.md.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.threads[0].messages.push({ id: "m_x", author: "claude", body: "pulled", ts: "now" });
    writeFileSync(file, JSON.stringify(stored));
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    expect(s.getThread(t.id)?.messages.map((m) => m.body)).toEqual(["first", "pulled"]);
  });

  test("replies, states and deletes are written through; deleting the last removes the file", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    s.addMessage(t.id, "claude", "a");
    s.setState(t.id, "resolved");
    const file = join(repo, ".comments", "docs", "PLAN.md.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.threads[0].state).toBe("resolved");
    expect(stored.threads[0].messages).toHaveLength(2);
    s.deleteThread(t.id);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(repo, ".comments"))).toBe(false);
  });

  test("an unchanged anchor isn't rewritten", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "q");
    const file = join(repo, ".comments", "docs", "PLAN.md.json");
    const before = readFileSync(file, "utf8");
    writeFileSync(file, before); // bump mtime so a rewrite would be visible as a re-read
    s.updateAnchor(t.id, { ...anchor });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a thumbs-up on a message is stored, and can be taken back", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const s = make();
    const t = s.createThread(doc, anchor, "Shall I remove it?", undefined, "claude");
    const m = t.messages[0].id;
    expect(s.react(t.id, m, true)?.message.reaction).toBe("up");
    const file = join(repo, ".comments", "docs", "PLAN.md.json");
    expect(JSON.parse(readFileSync(file, "utf8")).threads[0].messages[0].reaction).toBe("up");
    expect(s.react(t.id, m, false)?.message.reaction).toBeUndefined();
    expect(s.react(t.id, "m_missing", true)).toBeUndefined();
  });

  test("a doc outside any repo keeps its threads in the data folder", () => {
    const doc = join(outside, "notes.md");
    writeFileSync(doc, "x\n");
    make().createThread(doc, anchor, "q");
    expect(existsSync(join(data, "comments", `${fileKey(doc)}.json`))).toBe(true);
    expect(existsSync(join(outside, ".comments"))).toBe(false);
  });

  test("moves a repo doc's threads out of the data folder on first read", () => {
    const doc = join(repo, "docs", "PLAN.md");
    const legacy = join(data, "comments", `${fileKey(doc)}.json`);
    mkdirSync(join(data, "comments"));
    const thread = {
      id: "t_old",
      path: doc,
      anchor,
      messages: [{ id: "m_1", author: "you", body: "old", ts: "t" }],
      state: "replied",
      createdAt: "t",
      updatedAt: "t",
    };
    writeFileSync(legacy, JSON.stringify({ path: doc, threads: [thread] }));
    const s = make();
    expect(s.getThread("t_old")?.messages[0].body).toBe("old");
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(join(repo, ".comments", "docs", "PLAN.md.json"))).toBe(true);
  });
});
