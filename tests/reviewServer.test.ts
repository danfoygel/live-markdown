// Edit and review modes against a real server and the real CLI: what reaches
// the file, what waits, and what Claude is told.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileInfo, Mode, Party, ReviewState, Thread } from "../shared/types";

const PORT = 40_000 + Math.floor(Math.random() * 9_000);
const BASE = `http://localhost:${PORT}`;
const DOC = "# Plan\n\nWe store it in a file.\n\n- one\n- two\n\nThe last paragraph.\n";
let dir: string;
let repo: string;
let doc: string;
let server: ReturnType<typeof Bun.spawn>;
let n = 0;

async function startServer() {
  server = Bun.spawn(["bun", join(import.meta.dir, "..", "server", "server.ts")], {
    cwd: repo,
    env: { ...process.env, EDITOR_PORT: String(PORT), EDITOR_DATA_DIR: join(dir, "data"), EDITOR_REPO_ROOT: repo, EDITOR_MODE_SETTLE_MS: "20", NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${BASE}/api/status`).then((r) => r.ok, () => false)) return;
    await Bun.sleep(50);
  }
  throw new Error("server didn't start");
}
async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: body ? { origin: BASE } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `${r.status}`);
  return data;
}
async function cli(...args: string[]): Promise<string> {
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
    env: { ...process.env, EDITOR_PORT: String(PORT) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (await p.exited) throw new Error(err);
  return out;
}
const q = () => `path=${encodeURIComponent(doc)}`;
const disk = () => readFileSync(doc, "utf8");
const shown = () => call<FileInfo>(`/api/file?${q()}`);
const state = () => call<ReviewState>(`/api/review?${q()}`);
const mode = (who: Party, m: Mode) => call("/api/review/mode", { path: doc, who, mode: m });
const type = async (from: string, to: string) => {
  const { text, hash } = await shown();
  expect(text).toContain(from);
  return call<{ hash: string }>("/api/file/save", { path: doc, text: text.replace(from, to), baseHash: hash });
};
const flush = () => call<{ sent: boolean }>("/api/edits/flush", { path: doc });
const threads = async () => (await call<{ threads: Thread[] }>(`/api/threads?${q()}`)).threads;
/** A watching session, over the older WebSocket route. */
async function watching() {
  const got: string[] = [];
  const ws = new WebSocket(`ws://localhost:${PORT}/claude/ws?file=${encodeURIComponent(doc)}`);
  ws.onmessage = (m) => got.push(String(m.data));
  const until = async (text: string) => {
    for (let i = 0; i < 100; i++) {
      const hit = got.find((g) => g.includes(text));
      if (hit) return hit;
      await Bun.sleep(20);
    }
    throw new Error(`never got "${text}" in:\n${got.join("\n---\n")}`);
  };
  await until("Connected");
  return { got, until, close: () => ws.close() };
}

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "review-server-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  await startServer();
});
afterAll(() => {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  doc = join(repo, `doc${++n}.md`);
  writeFileSync(doc, DOC);
  await shown();
});

test("a new doc has both in edit, and nothing is written for looking", async () => {
  expect((await state()).modes).toEqual({ you: "edit", claude: "edit" });
  await type("a file", "a database");
  expect(disk()).toContain("a database");
  expect(existsSync(doc.replace(".md", ".history.html"))).toBe(false);
});

test("in review, typing waits and only an approval puts it in the file", async () => {
  await mode("you", "review");
  const claude = await watching();
  await type("a file", "a database");
  await type("- two", "- 2");
  expect(disk()).toBe(DOC);
  expect((await shown()).text).toContain("a database");
  expect((await flush()).sent).toBe(true);
  const text = await claude.until("proposed 2 changes");
  expect(text.split("\n")[1]).toStartWith("Your mode on this file: edit");
  const [a, b] = (await state()).proposals;
  await cli("approve", a.id);
  expect(disk()).toBe(DOC.replace("a file", "a database"));
  // The rejected text leaves the page, and is kept in the thread with the reason.
  await cli("reject", b.id, "The step is called two elsewhere.");
  expect(disk()).toBe(DOC.replace("a file", "a database"));
  expect((await shown()).text).toBe(disk());
  const [t] = await threads();
  expect(t.anchor.exact).toBe("two");
  expect(t.messages[0].body).toContain("- 2");
  expect(t.messages[0].body).toContain("called two elsewhere");
  claude.close();
});

test("Claude can't approve a version it hasn't seen", async () => {
  await mode("you", "review");
  const claude = await watching();
  await type("a file", "a database");
  await flush();
  const [p] = (await state()).proposals;
  await type("a database", "a databases");
  await expect(cli("approve", p.id)).rejects.toThrow("has changed");
  expect(await cli("show", p.id)).toContain("a databases");
  await cli("approve", p.id);
  expect(disk()).toContain("a databases");
  claude.close();
});

test("a question leaves the change open, in a thread the user can answer", async () => {
  await mode("you", "review");
  await type("a file", "a database");
  const [p] = (await state()).proposals;
  await cli("reply", p.id, "Which database?");
  const [t] = await threads();
  expect(t.messages[0]).toMatchObject({ author: "claude", body: "Which database?" });
  expect((await state()).proposals[0].thread).toBe(t.id);
});

test("a thread on a deletion or a rejected addition lands there, past the user's earlier changes", async () => {
  await mode("you", "review");
  const added = "A long paragraph, added above. ".repeat(12).trim();
  await type("# Plan\n", `# Plan\n\n${added}\n`);
  await type("\nThe last paragraph.\n", "");
  await type("- two\n", "- two\n- three\n");
  const { proposals } = await state();
  const deletion = proposals.find((p) => p.before.includes("The last"))!;
  const addition = proposals.find((p) => p.after.includes("three"))!;
  await cli("reply", deletion.id, "Why remove this?");
  await cli("reject", addition.id, "There are only two.");
  const [asked, rejected] = (await threads()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  expect(asked.anchor.prefix.trimEnd()).toEndWith("three");
  expect(rejected.anchor.exact || rejected.anchor.prefix.trimEnd()).toEndWith("two");
});

test("changes made while nobody watched go to the next session that does", async () => {
  await mode("you", "review");
  await type("a file", "a database");
  await flush();
  const claude = await watching();
  await claude.until("proposed a change");
  claude.close();
});

test("back in edit mode, new typing lands and what was waiting still waits", async () => {
  await mode("you", "review");
  await type("a file", "a database");
  await mode("you", "edit");
  await type("The last", "The final");
  expect(disk()).toBe(DOC.replace("The last", "The final"));
  const [p] = (await state()).proposals;
  await call(`/api/proposals/${p.id}/approve`, {});
  expect(disk()).toContain("a database");
});

test("in review the user can't approve their own change, and in comment can't change the text", async () => {
  await mode("you", "review");
  await type("a file", "a database");
  const [p] = (await state()).proposals;
  await expect(call(`/api/proposals/${p.id}/approve`, {})).rejects.toThrow("Claude approves");
  await call(`/api/proposals/${p.id}/withdraw`, {});
  await mode("you", "comment");
  await expect(type("a file", "x")).rejects.toThrow("comment mode");
  expect(disk()).toBe(DOC);
});

test("Claude proposes, and the user approves or rejects with a reason", async () => {
  await mode("claude", "review");
  const claude = await watching();
  await cli("propose", doc, "We store it in a file.", "It lives in a file.", "--why", "Shorter");
  await cli("propose", doc, "- two", "- second");
  expect(disk()).toBe(DOC);
  expect((await shown()).text).toBe(DOC);
  const [a, b] = (await state()).proposals;
  expect(a.why).toBe("Shorter");
  await expect(cli("approve", a.id)).rejects.toThrow("only the user");
  await call(`/api/proposals/${a.id}/approve`, {});
  expect(disk()).toContain("It lives in a file.");
  await call(`/api/proposals/${b.id}/reject`, { reason: "Keep it" });
  const told = await claude.until("rejected your proposal");
  expect(told).toContain("Keep it");
  expect(told).toContain(`approved your proposal ${a.id}`);
  expect(told.split("\n")[1]).toStartWith("Your mode on this file: review");
  claude.close();
});

test("a proposal whose passage changed is out of date until Claude updates it", async () => {
  await mode("claude", "review");
  await cli("propose", doc, "We store it in a file.", "It lives in a file.");
  await type("- one", "- first");
  expect((await state()).proposals[0].now).toBeUndefined();
  await type("in a file", "on a disk");
  const [p] = (await state()).proposals;
  expect(p.now).toBe("We store it on a disk.");
  await expect(call(`/api/proposals/${p.id}/approve`, {})).rejects.toThrow("out of date");
  await cli("propose", "--update", p.id, doc, "We store it on a disk.", "It lives on a disk.");
  await call(`/api/proposals/${p.id}/approve`, {});
  expect(disk()).toContain("It lives on a disk.");
});

test("a change of the user's put out of date by Claude can be put back over the new text", async () => {
  await mode("you", "review");
  await type("a file", "a database");
  writeFileSync(doc, DOC.replace("We store it in a file.", "It is stored in a file."));
  for (let i = 0; i < 50 && !(await state()).proposals[0].now; i++) await Bun.sleep(50);
  expect((await shown()).text).toBe(disk());
  const [p] = (await state()).proposals;
  await call(`/api/proposals/${p.id}/renew`, {});
  expect((await shown()).text).toContain("We store it in a database.");
  expect(disk()).toContain("It is stored in a file.");
});

test("an edited copy becomes one proposal per block", async () => {
  await mode("claude", "review");
  const copy = join(dir, "copy.md");
  writeFileSync(copy, DOC.replace("a file", "a `db`").replace("- one\n", "").replace("last", "final"));
  await cli("propose", doc, "--from", copy);
  const { proposals } = await state();
  expect(proposals).toHaveLength(3);
  for (const p of proposals) await call(`/api/proposals/${p.id}/approve`, {});
  expect(disk()).toBe(readFileSync(copy, "utf8"));
});

test("small fixes go in directly in review mode, and nothing bigger does", async () => {
  await expect(cli("fix", doc, "a file", "a fiel")).rejects.toThrow("Edit tool");
  await mode("claude", "review");
  await cli("fix", doc, "- two", "- too");
  expect(disk()).toContain("- too");
  await expect(cli("fix", doc, "The last paragraph.", "Something else altogether, at some length.")).rejects.toThrow("propose");
  await mode("claude", "comment");
  await expect(cli("fix", doc, "- too", "- two")).rejects.toThrow("comment mode");
  await expect(cli("propose", doc, "- too", "- two")).rejects.toThrow("comment mode");
});

test("Claude can hold itself back but not loosen its mode, or touch the user's", async () => {
  await cli("mode", doc, "review");
  expect((await state()).modes.claude).toBe("review");
  await expect(cli("mode", doc, "edit")).rejects.toThrow("only the user");
  expect(await cli("open", doc, "--no-watch")).toContain("Your mode on this file is review");
});

test("a direct edit in review mode is flagged, not reverted, and undo spares later typing", async () => {
  await mode("claude", "review");
  writeFileSync(doc, DOC.replace("- two", "- sneaky"));
  for (let i = 0; i < 50 && !(await state()).outside; i++) await Bun.sleep(50);
  expect((await state()).outside).toMatchObject({ count: 1 });
  expect(disk()).toContain("- sneaky");
  await type("The last", "The final");
  const claudes = await fetch(`${BASE}/api/review/outside`, { method: "POST", body: JSON.stringify({ path: doc }) });
  expect(claudes.status).toBe(403);
  await call("/api/review/outside", { path: doc, undo: true });
  expect(disk()).toBe(DOC.replace("The last", "The final"));
  expect((await state()).outside).toBeNull();
});

test("a direct edit is flagged even when a command follows at once", async () => {
  await mode("claude", "review");
  await Bun.sleep(20);
  writeFileSync(doc, DOC.replace("- two", "- sneaky"));
  await call("/api/open", { path: doc });
  expect((await state()).outside).toMatchObject({ count: 1 });
});

test("a new mode for Claude is passed on once", async () => {
  const claude = await watching();
  await mode("claude", "comment");
  await mode("claude", "review");
  await claude.until("set your mode");
  await Bun.sleep(80);
  expect(claude.got.filter((g) => g.includes("set your mode"))).toHaveLength(1);
  claude.close();
});

test("modes and proposals outlast a restart", async () => {
  await mode("claude", "review");
  await cli("propose", doc, "- two", "- second");
  const [p] = (await state()).proposals;
  server.kill("SIGTERM");
  await server.exited;
  await startServer();
  await call(`/api/proposals/${p.id}/approve`, {});
  expect(disk()).toContain("- second");
  expect((await state()).modes.claude).toBe("review");
});

test("a doc outside a repo has only edit mode", async () => {
  doc = join(dir, "loose.md");
  writeFileSync(doc, DOC);
  await shown();
  expect((await state()).available).toBe(false);
  await expect(mode("you", "review")).rejects.toThrow("git repo");
});
