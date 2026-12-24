import { expect, test } from "bun:test";
import { afterSend, getDraft, heldThreads, holdForEdit, releaseDraft, setDraft } from "../web/lib/drafts";

test("a thread with typed text is held, and can't be released", () => {
  setDraft("t_a", "half a rep");
  releaseDraft("t_a");
  expect(heldThreads().has("t_a")).toBe(true);
  expect(getDraft("t_a")).toBe("half a rep");
});

test("emptying the box keeps the thread until it's released", () => {
  setDraft("t_b", "x");
  setDraft("t_b", "");
  expect(heldThreads().has("t_b")).toBe(true);
  releaseDraft("t_b");
  expect(heldThreads().has("t_b")).toBe(false);
});

test("the held set only changes identity when its members do", () => {
  setDraft("t_c", "a");
  const before = heldThreads();
  setDraft("t_c", "ab");
  expect(heldThreads()).toBe(before);
});

test("text typed while a reply was sending is kept", () => {
  expect(afterSend("first", "first")).toBe("");
  expect(afterSend("first\nsecond", "first")).toBe("second");
  expect(afterSend("rewritten", "first")).toBe("rewritten");
});

test("an edit holds the thread on its own, whatever happens to a reply", () => {
  const stop = holdForEdit("t_d");
  setDraft("t_d", "x");
  setDraft("t_d", "");
  releaseDraft("t_d");
  expect(heldThreads().has("t_d")).toBe(true);
  stop();
  expect(heldThreads().has("t_d")).toBe(false);
});
