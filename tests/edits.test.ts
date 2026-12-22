// The user's direct edits reach the watching Claude session as a diff after a
// pause (server/edits.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { EditNotifier, formatEditsForClaude, lineDiff } from "../server/edits";

describe("lineDiff", () => {
  test("is empty for equal texts", () => {
    expect(lineDiff("a\nb\n", "a\nb\n")).toBe("");
  });

  test("shows a changed line with context and its line number in the new text", () => {
    const before = "# Plan\n\nUse Postgres.\n\nShip Friday.\n";
    const after = "# Plan\n\nUse SQLite.\n\nShip Friday.\n";
    expect(lineDiff(before, after)).toBe(
      ["@@ line 1 @@", "  # Plan", "  ", "- Use Postgres.", "+ Use SQLite.", "  ", "  Ship Friday."].join(
        "\n",
      ),
    );
  });

  test("splits far-apart changes into separate hunks", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = [...lines];
    after[1] = "LINE 2";
    after[17] = "LINE 18";
    const d = lineDiff(lines.join("\n"), after.join("\n"), 1);
    expect(d.split("\n").filter((l) => l.startsWith("@@"))).toEqual(["@@ line 1 @@", "@@ line 17 @@"]);
    expect(d).toContain("- line 18\n+ LINE 18");
  });

  test("ignores a change to the trailing newline only", () => {
    expect(lineDiff("a\nb", "a\nb\n")).toBe("");
  });

  test("clips a very long diff", () => {
    const d = lineDiff("", "x".repeat(10_000), 2, 100);
    expect(d.length).toBeLessThan(200);
    expect(d).toContain("diff clipped");
  });
});

describe("EditNotifier", () => {
  let n: EditNotifier | null = null;
  afterEach(() => n?.dispose());

  function make(opts: { quietMs?: number; maxWaitMs?: number; watched?: boolean } = {}) {
    const sent: { path: string; parts: string[] }[] = [];
    n = new EditNotifier({
      quietMs: opts.quietMs ?? 30,
      maxWaitMs: opts.maxWaitMs ?? 10_000,
      isWatched: () => opts.watched ?? true,
      send: async (path, parts) => (sent.push({ path, parts }), true),
    });
    return { n, sent };
  }

  test("sends one diff after the user pauses, covering every save in the burst", async () => {
    const { n, sent } = make();
    n.seen("/doc.md", "Hello world.\n");
    n.userSaved("/doc.md", "Hello there world.\n");
    await Bun.sleep(10);
    n.userSaved("/doc.md", "Hello there, world.\n");
    expect(sent).toEqual([]);
    await Bun.sleep(60);
    expect(sent).toHaveLength(1);
    expect(sent[0].parts).toHaveLength(1);
    expect(sent[0].parts[0]).toContain("- Hello world.\n+ Hello there, world.");
  });

  test("does nothing when no session watches the file", async () => {
    const { n, sent } = make({ watched: false });
    n.seen("/doc.md", "a\n");
    n.userSaved("/doc.md", "b\n");
    await Bun.sleep(60);
    expect(sent).toEqual([]);
  });

  test("does nothing for changes that aren't the user's", async () => {
    const { n, sent } = make();
    n.seen("/doc.md", "a\n");
    n.otherChanged("/doc.md", "b\n");
    await Bun.sleep(60);
    expect(sent).toEqual([]);
  });

  test("sends nothing when the user's edits cancel out", async () => {
    const { n, sent } = make();
    n.seen("/doc.md", "a\n");
    n.userSaved("/doc.md", "ab\n");
    n.userSaved("/doc.md", "a\n");
    await Bun.sleep(60);
    expect(sent).toEqual([]);
  });

  test("keeps Claude's edit out of the diff when it lands mid-burst", async () => {
    const { n, sent } = make();
    n.seen("/doc.md", "Intro.\n\nMiddle.\n\nEnd.\n");
    n.userSaved("/doc.md", "Intro, edited.\n\nMiddle.\n\nEnd.\n");
    n.otherChanged("/doc.md", "Intro, edited.\n\nMiddle, by Claude.\n\nEnd.\n");
    n.userSaved("/doc.md", "Intro, edited.\n\nMiddle, by Claude.\n\nThe end.\n");
    await Bun.sleep(60);
    expect(sent).toHaveLength(1);
    const [first, second] = sent[0].parts;
    expect(sent[0].parts).toHaveLength(2);
    expect(first).toContain("+ Intro, edited.");
    expect(second).toContain("+ The end.");
    expect(sent[0].parts.join("\n")).not.toContain("+ Middle, by Claude.");
  });

  test("steady typing is sent once the max wait is up", async () => {
    const { n, sent } = make({ quietMs: 40, maxWaitMs: 60 });
    n.seen("/doc.md", "0\n");
    for (let i = 1; i <= 6; i++) {
      n.userSaved("/doc.md", `${i}\n`);
      await Bun.sleep(20);
    }
    expect(sent.length).toBeGreaterThanOrEqual(1);
  });

  test("a save to a file it never saw starts the baseline there", async () => {
    const { n, sent } = make();
    n.userSaved("/doc.md", "first\n");
    n.userSaved("/doc.md", "second\n");
    await Bun.sleep(60);
    expect(sent).toHaveLength(1);
    expect(sent[0].parts[0]).toContain("- first\n+ second");
  });

  test("a flush (the cursor left the paragraph) sends at once, without waiting for the timer", async () => {
    const { n, sent } = make({ quietMs: 60_000 });
    n.seen("/doc.md", "a\n");
    n.userSaved("/doc.md", "b\n");
    expect(await n.flush("/doc.md")).toBe(true);
    expect(sent).toHaveLength(1);
    expect(n.pendingPaths()).toEqual([]);
    expect(await n.flush("/doc.md")).toBe(false);
  });

  test("is off when quietMs is 0", async () => {
    const { n, sent } = make({ quietMs: 0 });
    n.seen("/doc.md", "a\n");
    n.userSaved("/doc.md", "b\n");
    await Bun.sleep(30);
    expect(sent).toEqual([]);
  });
});

describe("formatEditsForClaude", () => {
  test("says it's a notice, names the file and gives the comment command", () => {
    const msg = formatEditsForClaude(["@@ line 1 @@\n- a\n+ b"], "PLAN.md", "/r/PLAN.md", "bun cli.ts");
    expect(msg.split("\n")[0]).toContain("edited PLAN.md directly");
    expect(msg).toContain("File: /r/PLAN.md");
    expect(msg).toContain("bun cli.ts comment /r/PLAN.md");
    expect(msg).not.toContain("--- part");
  });

  test("labels parts when there are several", () => {
    const msg = formatEditsForClaude(["x", "y"], "PLAN.md", "/r/PLAN.md", "cli");
    expect(msg).toContain("2 parts");
    expect(msg).toContain("--- part 2 ---");
  });
});
