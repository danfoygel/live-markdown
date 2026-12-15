import { describe, expect, test } from "bun:test";
import {
  MIN_CHUNK_WORDS,
  countWords,
  planChunk,
  spliceWindows,
  summarizeWindows,
} from "../server/pangram-splice";
import type { PangramWindow } from "../shared/types";

// Twelve paragraphs of 100 words each, so chunks are easy to reason about.
const para = (i: number) => Array.from({ length: 100 }, (_, k) => `p${i}w${k}`).join(" ");
const doc = Array.from({ length: 12 }, (_, i) => para(i)).join("\n\n");

describe("planChunk", () => {
  test("covers the edit with whole paragraphs, at least the minimum words", () => {
    const edited = doc.replace("p6w50", "changed");
    const plan = planChunk(doc, edited)!;
    const chunk = edited.slice(plan.start, plan.end);
    expect(chunk).toContain("changed");
    expect(countWords(chunk)).toBeGreaterThanOrEqual(MIN_CHUNK_WORDS);
    expect(countWords(chunk)).toBeLessThan(600);
    expect(plan.start === 0 || edited.slice(plan.start - 2, plan.start) === "\n\n").toBe(true);
    // Everything outside the chunk is unchanged.
    expect(edited.slice(0, plan.start)).toBe(doc.slice(0, plan.start));
    expect(edited.slice(plan.end)).toBe(doc.slice(plan.end - (edited.length - doc.length)));
  });

  test("an edit at the very end still gets a full-size chunk", () => {
    const edited = `${doc} and a few more words at the end`;
    const plan = planChunk(doc, edited)!;
    expect(plan.end).toBe(edited.length);
    expect(countWords(edited.slice(plan.start, plan.end))).toBeGreaterThanOrEqual(MIN_CHUNK_WORDS);
  });

  test("a short document gets a full check instead", () => {
    const short = Array.from({ length: 5 }, (_, i) => para(i)).join("\n\n");
    expect(planChunk(short, short.replace("p2w3", "x"))).toBeNull();
  });

  test("no change, no chunk", () => {
    expect(planChunk(doc, doc)).toBeNull();
  });
});

describe("spliceWindows", () => {
  test("clips the old windows at the chunk and tiles the new text", () => {
    const edited = doc.replace("p6w50", "a much longer replacement");
    const plan = planChunk(doc, edited)!;
    const old: PangramWindow[] = [
      { start: 0, end: 3000, score: 0.1, label: "Human Written" },
      { start: 3000, end: doc.length, score: 0.9, label: "AI-Generated" },
    ];
    const chunkLen = plan.end - plan.start;
    const fresh: PangramWindow[] = [{ start: 0, end: chunkLen, score: 0.5, label: "AI-Generated" }];
    const out = spliceWindows(old, doc.length, edited.length, plan, fresh)!;
    expect(out).not.toBeNull();
    expect(out[0].start).toBe(0);
    expect(out[out.length - 1].end).toBe(edited.length);
    for (let i = 1; i < out.length; i++) expect(out[i].start).toBe(out[i - 1].end);
    expect(out.some((w) => w.score === 0.5 && w.start === plan.start)).toBe(true);
  });

  test("returns null when the chunk's windows don't tile it", () => {
    const edited = doc.replace("p6w50", "x");
    const plan = planChunk(doc, edited)!;
    const old: PangramWindow[] = [{ start: 0, end: doc.length, score: 0.1 }];
    expect(
      spliceWindows(old, doc.length, edited.length, plan, [{ start: 0, end: 5, score: 1 }]),
    ).toBeNull();
  });
});

describe("summarizeWindows", () => {
  test("fractions are character shares, verdict follows Pangram's cut-offs", () => {
    const w = (start: number, end: number, label: string): PangramWindow => ({
      start,
      end,
      score: label === "AI-Generated" ? 0.9 : 0.1,
      label,
    });
    expect(
      summarizeWindows([w(0, 95, "Human Written"), w(95, 100, "AI-Generated")], 100),
    ).toMatchObject({
      verdict: "Human",
      fractionAi: 0.05,
    });
    expect(
      summarizeWindows([w(0, 70, "Human Written"), w(70, 100, "AI-Generated")], 100).verdict,
    ).toBe("Mixed");
    expect(
      summarizeWindows([w(0, 15, "Human Written"), w(15, 100, "AI-Generated")], 100).verdict,
    ).toBe("AI");
  });
});
