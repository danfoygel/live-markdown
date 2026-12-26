#!/usr/bin/env bun
// CLI for Live Markdown, mostly for Claude Code sessions.
//
//   bun cli.ts open <file.md> [--browser] [--create] [--no-watch]
//                                                        open a file (starts the server if needed) and,
//                                                        from a Claude Code session, watch its comments
//   bun cli.ts start                          start the server in the background
//   bun cli.ts restart                        stop the server and start it from this checkout's code
//   bun cli.ts status                         server, watchers, waiting comments
//   bun cli.ts context                        file + selection open in the editor
//   bun cli.ts event <id>                     the full text behind a one-line editor notice
//   bun cli.ts comments [file] [--all]        list comment threads (open ones by default)
//   bun cli.ts show <thread>                  one thread in full
//   bun cli.ts working <thread>               show "Claude is working" on a thread
//   bun cli.ts reply <thread> "<message>" [--resolve]
//   bun cli.ts done <thread>                  react with a check mark: done, no reply needed
//   bun cli.ts resolve <thread>
//   bun cli.ts comment <file.md> "<quote>" "<message>"
//                                             start a thread on a passage, quoted as it reads
//   bun cli.ts history <file.md> [on|off]     whether its companion file keeps history (the user's call)
//   bun cli.ts watch [file]                   send comments on a file (or all files) to this session
//   bun cli.ts unwatch [file]                 stop sending them here
//   bun cli.ts watch-url [file]               WebSocket URL for the Monitor tool (the older way to watch)

import { existsSync, mkdirSync, openSync } from "node:fs";
import { basename, join } from "node:path";
import type { Companion, Thread } from "./shared/types";

const PORT = Number(process.env.EDITOR_PORT) || 3070;
const BASE = `http://localhost:${PORT}`;
const DIR = import.meta.dir;

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(BASE + path, {
    method: init?.method ?? (init?.body ? "POST" : "GET"),
    headers: { "content-type": "application/json" },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

async function running(): Promise<boolean> {
  try {
    await fetch(`${BASE}/api/status`, { signal: AbortSignal.timeout(800) });
    return true;
  } catch {
    return false;
  }
}

async function ensureServer(cwd = process.cwd()): Promise<void> {
  if (await running()) return;
  mkdirSync(join(DIR, "data"), { recursive: true });
  const log = openSync(join(DIR, "data", "server.log"), "a");
  const proc = Bun.spawn(["bun", join(DIR, "server", "server.ts")], {
    cwd,
    stdio: ["ignore", log, log],
    env: { ...process.env, NODE_ENV: "production" },
  });
  proc.unref();
  for (let i = 0; i < 60; i++) {
    await Bun.sleep(150);
    if (await running()) return;
  }
  throw new Error(`server didn't start; see ${join(DIR, "data", "server.log")}`);
}

/** What holds the server's port, or null. Throws when it isn't this editor. */
function serverProcess(): { pid: number; cwd: string | null } | null {
  const run = (...cmd: string[]) => Bun.spawnSync(cmd).stdout.toString().trim();
  const pid = Number(run("lsof", "-nP", "-t", `-iTCP:${PORT}`, "-sTCP:LISTEN").split("\n")[0]);
  if (!pid) return null;
  const command = run("ps", "-o", "command=", "-p", String(pid));
  if (!/\bbun\b.*\bserver\/server\.ts\b/.test(command))
    throw new Error(`port ${PORT} is held by something else, left alone: ${command} (pid ${pid})`);
  const cwd = run("lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn").match(/^n(.+)$/m)?.[1];
  return { pid, cwd: cwd && existsSync(cwd) ? cwd : null };
}

// Relative paths resolve against the repo the server was started in
// (server/store.ts), so the new one starts in the same folder as the old one.
async function restart(): Promise<string> {
  const old = serverProcess();
  if (old) {
    process.kill(old.pid);
    for (let i = 0; i < 50 && serverProcess(); i++) await Bun.sleep(100);
    if (serverProcess()) throw new Error(`the server (pid ${old.pid}) didn't stop within 5 seconds`);
  } else if (await running()) {
    throw new Error("a server is running, but its process wasn't found (is lsof installed?)");
  }
  await ensureServer(old?.cwd ?? undefined);
  return old ? "Restarted" : "It wasn't running. Started";
}

const absolute = (p: string) =>
  p.startsWith("/") || p.startsWith("~") ? p : join(process.cwd(), p);

// Registers this Claude Code session's inbox socket with the server, so
// comments reach it as messages and wake it when it's idle (server/inbox.ts).
// Returns null outside a session that has one.
async function watch(file: string | null): Promise<string | null> {
  const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
  if (!socket) return null;
  const r = await call<{ pending: number }>("/api/claude/watch", {
    body: {
      socket,
      token: process.env.CLAUDE_CODE_MESSAGING_TOKEN,
      file: file ?? undefined,
      label: basename(process.cwd()),
    },
  });
  const waiting = r.pending
    ? ` ${r.pending} comment${r.pending === 1 ? " was" : "s were"} already waiting and ${r.pending === 1 ? "is" : "are"} on the way.`
    : "";
  return `Watching ${file ?? "all files"}: comments arrive in this session as messages, with nothing left running.${waiting}`;
}

const NO_INBOX =
  "This session has no inbox socket (CLAUDE_CODE_MESSAGING_SOCKET is unset), so comments can't be sent to it. Watch with the Monitor tool instead:";
const watchUrl = (file: string | null) =>
  `ws://localhost:${PORT}/claude/ws${file ? `?file=${encodeURIComponent(file)}` : ""}`;

// The first time a doc is opened, the user is asked about its companion file.
// This puts the numbers for that question in front of Claude (editor-watch skill).
function historyQuestion(c: Companion, file: string): string {
  const facts = [
    "The user confirms a yes in the editor, which also asks about versions from before now.",
    c.resolved && `No would delete its ${plural(c.resolved, "resolved thread")}.`,
  ].filter(Boolean);
  return [
    `Not asked yet: should ${c.file} keep the full history of this doc? Ask the user (editor-watch skill, "Asking about history"), then run: history ${file} on|off`,
    ...facts,
  ].join("\n  ");
}
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

function printThread(t: Thread & { display?: string }, full = false): void {
  console.log(`${t.id}  [${t.state}]  ${t.display ?? t.path}`);
  const on = t.anchor.exact || `[removed text] ${t.anchor.removed ?? ""}`;
  console.log(`  on: "${clip(on.replace(/\s+/g, " "), full ? 2000 : 120)}"`);
  const msgs = full ? t.messages : t.messages.slice(-2);
  for (const m of msgs)
    console.log(
      `  ${m.author === "you" ? "User" : "Claude"}: ${full ? m.body : clip(m.body, 200)}`,
    );
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const args = rest.filter((a) => !a.startsWith("--"));

  switch (cmd) {
    case "start":
      await ensureServer();
      console.log(`Editor running at ${BASE}`);
      return 0;
    case "restart":
      console.log(`${await restart()}: ${BASE}, running the code in ${DIR}`);
      return 0;
    case "open": {
      if (!args[0]) throw new Error("usage: open <file.md>");
      await ensureServer();
      const r = await call<{ url: string; path: string; companion?: Companion | null }>("/api/open", {
        body: { path: absolute(args[0]), create: flags.has("--create") },
      });
      console.log(r.url);
      if (flags.has("--browser")) Bun.spawnSync(["open", r.url]);
      // Opening a file for someone means watching it too (editor-watch skill).
      // The file is open either way, so a failed registration (a server from
      // before this route, a socket that has gone) isn't a failed `open`.
      if (!flags.has("--no-watch")) {
        try {
          const watching = await watch(r.path);
          if (watching) console.log(watching);
        } catch (e) {
          console.log(
            `Not watching: ${e instanceof Error ? e.message : e}. Watch with the Monitor tool instead: ${watchUrl(r.path)}`,
          );
        }
      }
      if (r.companion?.history === null) console.log(historyQuestion(r.companion, r.path));
      return 0;
    }
    case "status": {
      if (!(await running())) {
        console.log("Editor server is not running (start it with: bun cli.ts start)");
        return 1;
      }
      const s = await call<{
        listeners: { file: string | null; via: string; label?: string }[];
        editors: number;
        pending: number;
      }>("/api/status");
      console.log(`Server: ${BASE}`);
      console.log(`Editor tabs open: ${s.editors}`);
      console.log(`Claude sessions watching: ${s.listeners.length}`);
      for (const l of s.listeners)
        console.log(
          `  ${l.file ?? "all files"} (${l.via === "inbox" ? `inbox${l.label ? `, ${l.label}` : ""}` : "Monitor"})`,
        );
      console.log(`Comments waiting for Claude: ${s.pending}`);
      return 0;
    }
    case "context": {
      const r = await call<{
        context: { display: string; path: string; selection: string; at: string } | null;
      }>("/api/context");
      if (!r.context) console.log("No editor context yet.");
      else {
        console.log(`File: ${r.context.path}`);
        console.log(
          `Selection (${r.context.at}): ${r.context.selection ? `"${r.context.selection}"` : "(none)"}`,
        );
      }
      return 0;
    }
    case "comments": {
      const all = flags.has("--all");
      const r = await call<{ threads: (Thread & { display: string })[] }>("/api/threads/all");
      const filter = args[0]
        ? args[0].startsWith("/")
          ? args[0]
          : join(process.cwd(), args[0])
        : null;
      const list = r.threads.filter(
        (t) => (all || t.state !== "resolved") && (!filter || t.path === filter),
      );
      if (!list.length) console.log("No comment threads.");
      for (const t of list) printThread(t);
      return 0;
    }
    case "event": {
      // Several notices can come in one message; each id is printed in turn.
      if (!args.length) throw new Error("usage: event <id> [<id> ...]");
      const texts = [];
      for (const id of args) texts.push((await call<{ text: string }>(`/api/events/${id}`)).text);
      console.log(texts.join("\n\n----------\n\n"));
      return 0;
    }
    case "show": {
      const r = await call<{ thread: Thread; display: string }>(`/api/threads/${args[0]}`);
      printThread({ ...r.thread, display: r.display }, true);
      return 0;
    }
    case "working":
      await call(`/api/threads/${args[0]}/state`, { body: { state: "working" } });
      console.log(`${args[0]} marked as working`);
      return 0;
    case "reply": {
      const [id, ...words] = args;
      if (!id || !words.length) throw new Error('usage: reply <thread> "<message>" [--resolve]');
      await call(`/api/threads/${id}/reply`, {
        body: { body: words.join(" "), author: "claude", resolve: flags.has("--resolve") },
      });
      console.log(`Replied on ${id}${flags.has("--resolve") ? " and resolved it" : ""}`);
      return 0;
    }
    case "done":
      await call(`/api/threads/${args[0]}/done`, { body: {} });
      console.log(`${args[0]} marked done (check mark, no reply)`);
      return 0;
    case "resolve":
      await call(`/api/threads/${args[0]}/state`, { body: { state: "resolved" } });
      console.log(`${args[0]} resolved`);
      return 0;
    case "comment": {
      const [file, quote, ...words] = args;
      if (!file || !quote || !words.length)
        throw new Error('usage: comment <file.md> "<quote>" "<message>"');
      await ensureServer();
      const r = await call<{ thread: Thread; display: string; editorOpen: boolean }>(
        "/api/threads/claude",
        { body: { path: absolute(file), quote, body: words.join(" ") } },
      );
      console.log(`Started ${r.thread.id} on ${r.display}: "${clip(r.thread.anchor.exact, 80)}"`);
      if (!r.editorOpen) console.log("No editor tab is open, so the user sees it when they open the file.");
      return 0;
    }
    case "history": {
      const [file, answer] = args;
      if (!file || (answer && answer !== "on" && answer !== "off"))
        throw new Error("usage: history <file.md> [on|off]");
      await ensureServer();
      const path = absolute(file);
      const { companion: c } = await call<{ companion: Companion | null }>(
        answer ? "/api/companion" : `/api/companion?path=${encodeURIComponent(path)}`,
        answer ? { body: { path, history: answer === "on" } } : undefined,
      );
      if (!c) console.log("This file isn't in a git repo, so it has no companion file.");
      else if (c.requested)
        console.log(
          `Not on yet: the user has to confirm it in the editor, in the bar above the doc. If it isn't open, open ${path} for them.`,
        );
      else if (c.history === null) console.log(historyQuestion(c, path));
      else
        console.log(
          c.history
            ? `${c.file} keeps every comment and edit.`
            : `${c.file} holds only open comments. Edits are kept on this machine.`,
        );
      return 0;
    }
    case "watch": {
      const file = args[0] ? absolute(args[0]) : null;
      await ensureServer();
      const watching = await watch(file);
      console.log(watching ?? `${NO_INBOX} ${watchUrl(file)}`);
      return watching ? 0 : 3;
    }
    case "unwatch": {
      const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
      if (!socket) throw new Error("this session has no inbox socket, so it isn't registered");
      const r = await call<{ removed: number }>("/api/claude/unwatch", {
        body: { socket, file: args[0] ? absolute(args[0]) : undefined },
      });
      console.log(
        r.removed ? "Stopped watching: comments no longer come here." : "Wasn't watching.",
      );
      return 0;
    }
    case "watch-url":
      console.log(watchUrl(args[0] ? absolute(args[0]) : null));
      return 0;
    default: {
      // Usage = the header comment, up to the first blank line.
      const lines = (await Bun.file(import.meta.path).text()).split("\n");
      console.log(
        lines
          .slice(1, lines.indexOf(""))
          .map((l) => l.replace(/^\/\/ ?/, ""))
          .join("\n"),
      );
      return cmd ? 2 : 0;
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  },
);
