// Emoji auto-complete in comment boxes (web/lib/emoji.ts).
import { describe, expect, test } from "bun:test";
import { emojiNamed, emojiQuery, searchEmoji } from "../web/lib/emoji";

const at = (text: string) => emojiQuery(text, text.length);
const names = (query: string) => searchEmoji(query).map((m) => m.name);

describe("finding the name being typed", () => {
  test("a colon that starts a word opens it, with or without a name", () => {
    expect(at(":")).toEqual({ from: 0, query: "" });
    expect(at("nice :tad")).toEqual({ from: 5, query: "tad" });
    expect(at("one\n:+1")).toEqual({ from: 4, query: "+1" });
    expect(at("(:eyes")).toEqual({ from: 1, query: "eyes" });
  });

  test("ordinary colons and emoticons don't", () => {
    for (const text of ["note:", "10:30", "https:", "a::b", ":)", ":D", ":tada ", ""])
      expect(at(text)).toBeNull();
  });

  test("only text before the cursor counts", () => {
    expect(emojiQuery("a :fire b", 5)).toEqual({ from: 2, query: "fi" });
    expect(emojiQuery("a :fire b", 2)).toBeNull();
  });
});

describe("matching", () => {
  test("a bare colon offers common emojis, all of them real", () => {
    expect(searchEmoji("")[0]).toEqual({ emoji: "👍", name: "+1" });
    expect(searchEmoji("", 99).every((m) => m.emoji)).toBe(true);
  });

  test("exact names come first, then starts, then later words", () => {
    expect(names("heart")[0]).toBe("heart");
    expect(names("tad")[0]).toBe("tada");
    expect(names("check_mark")).toContain("white_check_mark");
  });

  test("common emojis win ties", () => {
    expect(names("thumbs")[0]).toBe("thumbsup");
    expect(names("thi")[0]).toBe("thinking");
  });

  test("tags match, each emoji shows once, and nonsense matches nothing", () => {
    expect(names("hooray")).toContain("tada");
    const emojis = searchEmoji("s", 500).map((m) => m.emoji);
    expect(new Set(emojis).size).toBe(emojis.length);
    expect(searchEmoji("zzzz")).toEqual([]);
  });

  test("a closed name has to be exact", () => {
    expect(emojiNamed("tada")).toBe("🎉");
    expect(emojiNamed("tad")).toBeUndefined();
    expect(emojiNamed("")).toBeUndefined();
  });
});
