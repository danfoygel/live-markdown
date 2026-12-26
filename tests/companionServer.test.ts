// A real server recording a doc's edits in its companion file: how typing is
// grouped, that nothing is lost when it stops, and the routes around it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editsOf, parseEvents, versions } from "../shared/companion";
import type { Companion, FileInfo, Snapshot } from "../shared/types";

const PORT = 20_000 + Math.floor(Math.random() * 20_000);
const BASE = `http://localhost:${PORT}`;
const ORIGIN = { origin: BASE };
let dir: string;
let repo: string;
let doc: string;
let file: string;
let server: ReturnType<typeof Bun.spawn>;

const git = (...args: string[]) => {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo },
  );
  if (!r.success) throw new Error(r.stderr.toString());
};
async function startServer() {
  server = Bun.spawn(["bun", join(import.meta.dir, "..", "server", "server.ts")], {
    cwd: repo,
    env: { ...process.env, EDITOR_PORT: String(PORT), EDITOR_DATA_DIR: join(dir, "data"), EDITOR_REPO_ROOT: repo, NODE_ENV: "production" },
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
    headers: body ? ORIGIN : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(data.error);
  return data;
}
const q = () => `path=${encodeURIComponent(doc)}`;
const events = () => parseEvents(readFileSync(file, "utf8")).events;
const edits = () => editsOf(events());
const save = async (text: string) => {
  const { hash } = await call<FileInfo>(`/api/file?${q()}`);
  return call<{ snapshot: string }>("/api/file/save", { path: doc, text, baseHash: hash });
};
const history = () => call<{ snapshots: Snapshot[]; companion: Companion }>(`/api/history?${q()}`);

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "companion-server-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
  doc = join(repo, "PLAN.md");
  file = join(repo, "PLAN.history.html");
  git("init", "-q");
  writeFileSync(doc, "one\n");
  git("add", ".");
  git("commit", "-qm", "first");
  await startServer();
});
afterAll(() => {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("nothing is written beside a doc for opening or editing it, before the user answers", async () => {
  await call(`/api/file?${q()}`);
  await save("one two\n");
  expect(existsSync(file)).toBe(false);
  expect((await history()).companion).toMatchObject({ history: null, exists: false, versions: 1 });
});

test("a yes passed on by Claude only asks the user, who can dismiss it", async () => {
  const cli = () =>
    fetch(`${BASE}/api/companion`, { method: "POST", body: JSON.stringify({ path: doc, history: true }) });
  expect((await cli()).ok).toBe(true);
  expect((await history()).companion).toMatchObject({ history: null, requested: true });
  expect(existsSync(file)).toBe(false);
  await call("/api/companion/dismiss", { path: doc });
  expect((await history()).companion.requested).toBe(false);
  await cli();
});

test("a yes has to say whether earlier versions go in, and can leave them out", async () => {
  await expect(call("/api/companion", { path: doc, history: true })).rejects.toThrow("earlier versions");
  await call("/api/companion", { path: doc, history: true, versions: false });
  expect((await history()).companion).toMatchObject({ history: true, requested: false });
  expect(edits().map((e) => e.text)).toEqual(["one two\n"]);
  await call("/api/companion", { path: doc, history: false });
});

test("earlier versions go in when asked for, then one edit is recorded per flush", async () => {
  await call("/api/companion", { path: doc, history: true, versions: true });
  expect(edits()).toHaveLength(2);
  await save("one two th\n");
  await save("one two three\n");
  expect(edits()).toHaveLength(2); // still typing
  expect((await history()).snapshots).toHaveLength(3); // but listed
  await call("/api/edits/flush", { path: doc });
  expect(edits()).toHaveLength(3);
  expect(versions(events())(edits()[2].hash)).toBe("one two three\n");
});

test("an edit on disk is its own, after the typing it interrupted, and reads back by id", async () => {
  await save("typing\n");
  writeFileSync(doc, "typing, then Claude\n");
  for (let i = 0; i < 60 && edits().length < 5; i++) await Bun.sleep(50);
  expect(edits().slice(3).map((e) => e.by)).toEqual(["you", "external"]);
  const v = await call<{ text: string }>(`/api/version?${q()}&ref=snap:${edits()[3].id}`);
  expect(v.text).toBe("typing\n");
});

test("a commit is marked with the version it holds, at the next edit", async () => {
  git("add", ".");
  git("commit", "-qm", "second");
  await save("after the commit\n");
  await call("/api/edits/flush", { path: doc });
  const c = events().find((e) => e.type === "commit" && e.subject === "second");
  expect(c?.type === "commit" && versions(events())(c.hash)).toBe("typing, then Claude\n");
  expect(events().some((e) => e.type === "commit" && e.subject === "first")).toBe(false);
});

test("the doc and its file reverted together by git aren't an edit", async () => {
  git("add", ".");
  git("commit", "-qm", "third");
  git("checkout", "-q", "HEAD~1", "--", ".");
  const n = edits().length;
  await Bun.sleep(2200);
  expect(edits()).toHaveLength(n);
  git("checkout", "-q", "HEAD", "--", ".");
  await Bun.sleep(400);
});

test("typing under way is recorded when the server stops", async () => {
  await save("unfinished\n");
  server.kill("SIGTERM");
  await server.exited;
  expect(versions(events())(edits().at(-1)!.hash)).toBe("unfinished\n");
  await startServer();
});

test("opening a doc changed meanwhile doesn't touch its file", async () => {
  writeFileSync(doc, "changed while closed\n");
  const before = readFileSync(file, "utf8");
  await call(`/api/file?${q()}`);
  await Bun.sleep(1800);
  expect(readFileSync(file, "utf8")).toBe(before);
  await save("next\n");
  await call("/api/edits/flush", { path: doc });
  expect(edits().slice(-2).map((e) => e.label)).toEqual(["Changed while closed", undefined]);
});

test("the page is served in a sandbox, and errors reach the client as messages", async () => {
  const r = await fetch(`${BASE}/api/companion/page?${q()}`);
  expect(r.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  expect(r.headers.get("content-security-policy")).not.toContain("allow-same-origin");
  writeFileSync(join(repo, "B.md"), "b\n");
  writeFileSync(join(repo, "B.history.html"), "mine");
  const anchor = { exact: "b", prefix: "", suffix: "", start: 0 };
  await expect(call("/api/threads", { path: join(repo, "B.md"), anchor, body: "q" })).rejects.toThrow(
    "isn't a companion file",
  );
});

test("attaching a history to a doc nobody was asked about needs the user's yes", async () => {
  const [old, now] = ["OLD.md", "NOW.md"].map((n) => join(repo, n));
  writeFileSync(old, "b\n");
  writeFileSync(now, "b\n");
  await call("/api/companion", { path: old, history: true, versions: false });
  const anchor = { exact: "b", prefix: "", suffix: "", start: 0 };
  await call("/api/threads", { path: old, anchor, body: "q" });
  rmSync(old);
  const where = `path=${encodeURIComponent(now)}`;
  const { orphans } = await call<{ orphans: unknown[] }>(`/api/orphans?${where}`);
  expect(orphans).toMatchObject([{ path: "OLD.md", threads: 1, history: true }]);
  await expect(call("/api/orphans/attach", { path: now, from: "OLD.md" })).rejects.toThrow("confirm in the editor");
  expect(existsSync(join(repo, "NOW.history.html"))).toBe(false);
  await call("/api/orphans/attach", { path: now, from: "OLD.md", history: true });
  const c = await call<{ companion: Companion }>(`/api/companion?${where}`);
  expect(c.companion.history).toBe(true);
});

test("a no puts the versions back on this machine and out of the file", async () => {
  const n = edits().length;
  await call("/api/companion", { path: doc, history: false });
  expect(edits()).toHaveLength(0);
  expect((await history()).snapshots.length).toBeGreaterThanOrEqual(n);
});
