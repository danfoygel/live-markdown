// ⌘⇧C's baseline: the snapshot before Claude's latest round of edits.
import { expect, test } from "bun:test";
import { ROUND_GAP_MS, roundStart } from "../server/history";
import type { Author, Snapshot } from "../shared/types";

const t0 = Date.parse("2026-10-15T12:00:00Z");
const snaps = (...list: [string, Author, number][]): Snapshot[] =>
  list.map(([id, author, min]) => ({
    id,
    author,
    ts: new Date(t0 + min * 60_000).toISOString(),
    hash: id,
  }));

test("a run of Claude edits goes back to the snapshot before its first edit", () => {
  const s = snaps(
    ["open", "you", 0],
    ["c1", "claude", 1],
    ["c2", "claude", 2],
    ["c3", "claude", 3],
  );
  expect(roundStart(s)?.id).toBe("open");
});

test("your own save ends the round", () => {
  const s = snaps(["open", "you", 0], ["c1", "claude", 1], ["me", "you", 2], ["c2", "claude", 3]);
  expect(roundStart(s)?.id).toBe("me");
});

test("your saves after Claude's round don't hide it", () => {
  const s = snaps(["open", "you", 0], ["c1", "claude", 1], ["c2", "claude", 2], ["me", "you", 5]);
  expect(roundStart(s)?.id).toBe("open");
});

test("a long pause between Claude edits starts a new round", () => {
  const gap = ROUND_GAP_MS / 60_000 + 1;
  const s = snaps(["open", "you", 0], ["c1", "claude", 1], ["c2", "claude", 1 + gap]);
  expect(roundStart(s)?.id).toBe("c1");
});

test("no round without an outside edit", () => {
  expect(roundStart(snaps(["open", "you", 0], ["me", "you", 1]))).toBeUndefined();
  expect(roundStart([])).toBeUndefined();
});
