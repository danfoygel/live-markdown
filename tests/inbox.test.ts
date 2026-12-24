// Comments reach an idle Claude Code session through its inbox socket
// (server/inbox.ts). These tests stand a plain Unix socket in for the session.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { alive, post, socketIdentity, Watchers, wireLines, type Watcher } from "../server/inbox";

// A Unix socket path is capped near 104 bytes, and os.tmpdir() is long on macOS.
let dir = "";
const servers: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync("/tmp/ed-inbox-");
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
  rmSync(dir, { recursive: true, force: true });
});

/** A stand-in session inbox: collects each connection's text. */
async function inbox(name: string): Promise<{ path: string; got: string[]; server: Server }> {
  const path = join(dir, name);
  const got: string[] = [];
  const server = createServer((c) => {
    let text = "";
    c.on("data", (d) => (text += d));
    c.on("end", () => got.push(text));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(path, r));
  return { path, got, server };
}

function watcher(path: string, over: Partial<Watcher> = {}): Watcher {
  const id = socketIdentity(path);
  if ("error" in id) throw new Error(id.error);
  return { socket: path, ...id, file: null, since: Date.now(), label: "test", ...over };
}

const messages = (got: string[]) =>
  got.map((text) =>
    text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  );

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
}

test("a message is one JSON line, after the auth line when there's a token", () => {
  expect(wireLines("two\nlines").split("\n")).toEqual([
    JSON.stringify({ type: "user", message: { role: "user", content: "two\nlines" } }),
    "",
  ]);
  const [auth, user, end] = wireLines("hi", "secret").split("\n");
  expect(JSON.parse(auth)).toEqual({ type: "auth", token: "secret" });
  expect(JSON.parse(user).message.content).toBe("hi");
  expect(end).toBe("");
});

test("a post writes the auth line and the message, then closes", async () => {
  const box = await inbox("a.sock");
  expect(await post(watcher(box.path, { token: "tok" }), "A comment")).toBe(true);
  await until(() => box.got.length === 1);
  expect(messages(box.got)).toEqual([
    [
      { type: "auth", token: "tok" },
      { type: "user", message: { role: "user", content: "A comment" } },
    ],
  ]);
});

test("only a socket the user owns can register", () => {
  expect(socketIdentity("relative.sock")).toEqual({ error: "socket path must be absolute" });
  expect("error" in socketIdentity(join(dir, "missing.sock"))).toBe(true);
  // A directory is not a socket.
  expect("error" in socketIdentity(dir)).toBe(true);
});

test("a post is refused when another process has since bound the same path", async () => {
  const first = await inbox("reused.sock");
  const w = watcher(first.path);
  await new Promise((r) => first.server.close(() => r(null)));
  expect(await post(w, "to the old session")).toBe(false);
  expect(await alive(w)).toBe(false);

  // The OS reuses process ids, so a later session can bind the same path.
  const second = await inbox("reused.sock");
  expect(statSync(second.path).ino).not.toBe(w.ino);
  expect(await post(w, "to the old session")).toBe(false);
  expect(await alive(w)).toBe(false);
  await Bun.sleep(30);
  expect(second.got).toEqual([]);
  expect(await alive(watcher(second.path))).toBe(true);
});

test("a file's own watchers come before all-files ones, newest first in each", async () => {
  const a = await inbox("a.sock");
  const b = await inbox("b.sock");
  const ws = new Watchers(null);
  ws.add(watcher(a.path, { file: "/docs/x.md", since: 1 }));
  ws.add(watcher(b.path, { file: null, since: 2 }));
  ws.add(watcher(b.path, { file: "/docs/y.md", since: 3 }));
  // b watches every file and registered later, but a opened x.md.
  expect(ws.watching("/docs/x.md").map((w) => w.socket)).toEqual([a.path, b.path]);
  expect(ws.watching("/docs/y.md").map((w) => [w.socket, w.file])).toEqual([
    [b.path, "/docs/y.md"],
    [b.path, null],
  ]);

  // Opening the same file again replaces the registration.
  ws.add(watcher(a.path, { file: "/docs/x.md", since: 4 }));
  expect(ws.all().length).toBe(3);
  expect(ws.watching("/docs/x.md")[0].since).toBe(4);
  // Another session opening the file later takes its comments.
  ws.add(watcher(b.path, { file: "/docs/x.md", since: 5 }));
  expect(ws.watching("/docs/x.md").map((w) => w.socket)).toEqual([b.path, a.path, b.path]);
  expect(ws.remove(b.path, "/docs/x.md")).toBe(1);

  expect(ws.remove(b.path, "/docs/y.md")).toBe(1);
  expect(ws.remove(b.path)).toBe(1);
  expect(ws.all().map((w) => w.socket)).toEqual([a.path]);
});

test("stopping a file's watches ends its own and all-files ones, and no other file's", async () => {
  const a = await inbox("a.sock");
  const b = await inbox("b.sock");
  const store = join(dir, "watchers.json");
  const w = new Watchers(store);
  w.add(watcher(a.path, { file: "/x/one.md" }));
  w.add(watcher(a.path, { file: "/x/two.md" }));
  w.add(watcher(b.path));
  expect(w.removeWatching("/x/one.md")).toBe(2);
  expect(w.watching("/x/one.md")).toEqual([]);
  expect(new Watchers(store).all().map((x) => [x.socket, x.file])).toEqual([[a.path, "/x/two.md"]]);
  expect(w.removeWatching("/x/one.md")).toBe(0);
  // With no file, only all-files watches go.
  w.add(watcher(b.path));
  expect(w.removeWatching(null)).toBe(1);
  expect(w.all().map((x) => x.file)).toEqual(["/x/two.md"]);
});

test("registrations survive a server restart, and dead ones are pruned", async () => {
  const live = await inbox("live.sock");
  const gone = await inbox("gone.sock");
  const store = join(dir, "watchers.json");
  const first = new Watchers(store);
  first.add(watcher(live.path, { file: "/docs/x.md", token: "tok" }));
  first.add(watcher(gone.path));
  expect(statSync(store).mode & 0o777).toBe(0o600);

  await new Promise((r) => gone.server.close(() => r(null)));
  const second = new Watchers(store);
  expect(second.all().length).toBe(2);
  expect(await second.prune()).toBe(true);
  expect(second.all().map((w) => w.socket)).toEqual([live.path]);
  expect(await second.prune()).toBe(false);
  expect(new Watchers(store).all().map((w) => w.token)).toEqual(["tok"]);
});

test("comments in quick succession go as one message, not a burst", async () => {
  const box = await inbox("burst.sock");
  const ws = new Watchers(null, "[from the editor]", 150);
  const w = watcher(box.path);
  const sent = await Promise.all([ws.send(w, "one"), ws.send(w, "two"), ws.send(w, "three")]);
  expect(sent).toEqual([true, true, true]);
  await until(() => box.got.length === 2);
  expect(messages(box.got).map((m) => m[0].message.content)).toEqual([
    "[from the editor] one",
    "[from the editor]\ntwo\nthree",
  ]);
});

test("multi-line texts in one batch are still split by a line of dashes", async () => {
  const box = await inbox("multi.sock");
  const ws = new Watchers(null, "[from the editor]", 150);
  const w = watcher(box.path);
  await Promise.all([ws.send(w, "first"), ws.send(w, "a\nb"), ws.send(w, "c")]);
  await until(() => box.got.length === 2);
  expect(messages(box.got).map((m) => m[0].message.content)).toEqual([
    "[from the editor] first",
    "[from the editor]\na\nb\n\n----------\n\nc",
  ]);
});
