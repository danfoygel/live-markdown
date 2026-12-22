#!/usr/bin/env node
// Spike: post one message to a Claude Code session's inbox socket.
//
// Usage: node spike/inbox-send.mjs [--delay SECONDS] [--no-auth] "message text"
//
// Reads CLAUDE_CODE_MESSAGING_SOCKET and CLAUDE_CODE_MESSAGING_TOKEN from the
// environment (Claude Code exports both to Bash commands). Never prints the token.
//
// The message line format is NOT documented. It comes from local-editor, whose
// author took it from Claude Code's debug log:
//   {"type":"user","message":{"role":"user","content":"<text>"}}
// The documented part is only the optional auth first line:
//   {"type":"auth","token":"<token>"}

import net from "node:net";

const args = process.argv.slice(2);
let delay = 0;
let auth = true;
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--delay") delay = Number(args[++i]);
  else if (args[i] === "--no-auth") auth = false;
  else rest.push(args[i]);
}
const text = rest.join(" ");
if (!text) {
  console.error("usage: inbox-send.mjs [--delay S] [--no-auth] <text>");
  process.exit(2);
}

const socketPath = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
if (!socketPath) {
  console.error("CLAUDE_CODE_MESSAGING_SOCKET is not set");
  process.exit(2);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

if (delay > 0) {
  log(`waiting ${delay}s before sending`);
  await new Promise((r) => setTimeout(r, delay * 1000));
}

const lines = [];
if (auth && token) lines.push(JSON.stringify({ type: "auth", token }));
lines.push(
  JSON.stringify({ type: "user", message: { role: "user", content: text } }),
);

const sock = net.createConnection(socketPath);
let received = "";

sock.on("connect", () => {
  log(`connected to ${socketPath}; sending ${lines.length} line(s), auth=${auth && !!token}`);
  sock.write(lines.join("\n") + "\n");
  // Give the server a moment to answer (if it ever does), then close.
  setTimeout(() => sock.end(), 1500);
});
sock.on("data", (d) => {
  received += d.toString("utf8");
});
sock.on("error", (e) => {
  log(`socket error: ${e.code || ""} ${e.message}`);
  process.exitCode = 1;
});
sock.on("close", (hadError) => {
  log(
    `closed (hadError=${hadError}); server replied: ` +
      (received ? JSON.stringify(received) : "<nothing>"),
  );
});
