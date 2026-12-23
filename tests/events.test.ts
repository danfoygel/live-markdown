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
