// The editor sends an inbox one line per event and keeps the full text for
// `cli.ts event` (server/events.ts).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffSize, EventLog, notice, preview } from "../server/events";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("an event's full text can be read back by id, also after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  dirs.push(dir);
  const store = join(dir, "events.json");
  const ev = new EventLog(store).add("/r/TEST.md", "line one\nline two");
  expect(ev.id).toMatch(/^ev_\w+$/);
  expect(new EventLog(store).get(ev.id)?.text).toBe("line one\nline two");
  expect(new EventLog(store).get("ev_missing")).toBeUndefined();
});

test("only the latest 200 events are kept", () => {
  const log = new EventLog(null);
  const first = log.add("/a.md", "0");
  for (let i = 1; i <= 200; i++) log.add("/a.md", String(i));
  expect(log.get(first.id)).toBeUndefined();
});

test("a notice is one line ending in the command for the full text", () => {
  const n = notice(`New comment on TEST.md (t_1): ${preview("Fix\nthis   please")}`, "ev_1", "bun cli.ts");
  expect(n).toBe('New comment on TEST.md (t_1): "Fix this please". Details: `bun cli.ts event ev_1`');
  expect(n.includes("\n")).toBe(false);
});

test("previews are clipped", () => {
  expect(preview("x".repeat(200), 20)).toBe(`"${"x".repeat(17)}..."`);
});

test("diffSize counts added and removed lines across parts", () => {
  expect(diffSize(["@@ line 1 @@\n  same\n- old\n+ new\n+ more", "@@ line 9 @@\n- gone"])).toBe(
    "+2 -2 lines",
  );
  expect(diffSize(["@@ line 1 @@\n+ one"])).toBe("+1 -0 line");
});

test("marks: sent when an inbox takes it, seen when Claude reads it", () => {
  const log = new EventLog(null);
  const a = log.add("/a.md", "comment", { thread: "t_1" });
  expect(log.deliveries("/a.md")).toEqual({ threads: {}, edit: null, unseenSince: null });
  log.sent(a.id);
  const sentAt = log.get(a.id)!.sentAt!;
  expect(log.deliveries("/a.md").threads.t_1).toEqual({ sentAt, seenAt: undefined });
  expect(log.deliveries("/a.md").unseenSince).toBe(sentAt);
  expect(log.deliveries("/b.md").unseenSince).toBeNull();
  expect(log.seen(a.id)).toBe(true);
  expect(log.seen(a.id)).toBe(false);
  expect(log.deliveries("/a.md").threads.t_1.seenAt).toBeDefined();
  expect(log.deliveries("/a.md").unseenSince).toBeNull();
});

test("reading a later notice, or acting on the thread, shows notices arrive", () => {
  const log = new EventLog(null);
  const [a, b, c] = ["t_1", "t_2", "t_3"].map((thread) => log.add("/a.md", "x", { thread }));
  for (const e of [a, b, c]) log.sent(e.id);
  log.seen(b.id);
  expect(log.deliveries("/a.md").unseenSince).toBe(log.get(c.id)!.sentAt!);
  expect(log.seenThread("t_3")).toBe(true);
  expect(log.deliveries("/a.md").unseenSince).toBeNull();
});

test("notices sent to an earlier session don't count as unread", () => {
  const log = new EventLog(null);
  log.sent(log.add("/a.md", "edit", { edit: true }).id);
  expect(log.deliveries("/a.md", Date.now() + 1000).unseenSince).toBeNull();
  expect(log.deliveries("/a.md").edit).not.toBeNull();
});
