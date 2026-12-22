# Handoff: live Markdown co-editing with Claude Code

Written 2026-12-22 from a claude.ai chat.

## Status (2026-12-22, later)

- **Decided:** editing happens on a fully rendered page, so this repo is `local-editor`
  (upstream remote `upstream`) with patches on top. The from-scratch design below is not used.
- **Done:** comment threads are retained in the doc's repo, in `.comments/<path>.json`,
  committed with the doc (`server/comments.ts`). Docs outside a repo still use `data/comments/`.
- **Done:** inbox spike (`spike/inbox-send.mjs`). Delivery to a busy session and waking an idle
  one both work on v2.1.332. `server/inbox.ts` sends the same lines.
- **Done:** the user's direct edits reach Claude as a diff once they leave the paragraph (`server/edits.ts`,
  fallback `EDITOR_EDIT_QUIET_MS`, default 2 min; `EDITOR_EDIT_MAX_WAIT_MS`, default 5 min).
- **Done:** Claude can start threads (`cli.ts comment`, `server/quoteAnchor.ts`).
- Both patches were tested end to end against a live session, including typing in the editor.

## Goal

A Google Docs-style experience for Markdown files in a repo. Claude Code drafts
`PLAN.md`; the user opens it in a browser and comments and edits while Claude, in
parallel, responds to comments and makes its own edits.

## Requirements (stated by the user)

1. Editing and commenting happen in a web browser, with Claude working in parallel.
2. The output must live in the repo after the editing session. Hard constraint.
3. Claude must not act only when tagged. "Only when tagged" is a deal breaker.

## Open decision: ask the user first

**Is editing Markdown source acceptable** (styled headings, bold and lists, but the
text is still Markdown), or is a fully rendered page needed?

- Source is fine: build from scratch, as below. This was the recommendation.
- Rendered page needed: patch `local-editor` instead (see "Fallback").

The user suggested building from scratch might be easier, but has not confirmed
this decision or the design below.

## Proposed design (not yet approved)

Rough estimate: 1,000-1,500 lines.

- **Editor:** CodeMirror 6 in the browser, comment threads in the margin.
- **Server:** localhost only. Watches the file and pushes changes to the browser.
  Does a three-way text merge when the browser and disk both changed.
- **Source of truth:** the file on disk. Claude edits it with its normal Edit tool.
- **Storage:** comments and history live outside the repo, so the `.md` stays clean.
- **Triggers to Claude, no tag needed:**
  - New comments and replies: sent immediately.
  - The user's direct edits: sent as a diff after a pause (about 20 s, configurable).
  - Claude's own edits must not trigger a message. Browser saves should use their
    own route so authorship is known.
- **CLI for Claude:** open/watch, list, show, reply, resolve, and start a new comment.
- **Skill file** with the behavior rules below.

### Behavior rules for Claude

- Always act on comments.
- After a user edit, fix only knock-on effects (a renamed component, a step that now
  contradicts another section).
- Comment rather than edit when disagreeing or asking a question.
- Otherwise stay silent. Do not "fix" half-finished text.

### Hard parts

- Keeping comments anchored when the text under them is rewritten.
- Tuning when Claude reacts to edits: every wake-up uses tokens.
- Same-spot conflicts. `local-editor` keeps the user's version and tells Claude what
  was dropped so it can redo the change. That is a good default.

### Security

The server can read and write files, so bind to localhost, check `Origin`, `Host` and
`Sec-Fetch-Site`, and limit access to the opened files or the repo. Any stored session
token should be readable only by the user (mode 0600).

## Waking a Claude Code session

Docs: https://code.claude.com/docs/en/cross-session-messaging

- Each session has an inbox socket. A message starts a turn if the session is idle, or
  is read between tool calls if it is busy.
- Bash commands get `CLAUDE_CODE_MESSAGING_SOCKET` (path) and
  `CLAUDE_CODE_MESSAGING_TOKEN`. A CLI run by Claude can register both with the server.
- Needs v2.1.224+ on macOS and Linux, v2.1.234+ on native Windows, and v2.1.248+ on
  Bedrock and similar providers.
- Optional first line on macOS/Linux, required on native Windows:
  `{"type":"auth","token":"<token>"}`
- Message line used by `local-editor`, newline-terminated:
  `{"type":"user","message":{"role":"user","content":"<text>"}}`
  **Its author says this format comes from Claude Code's debug log, not the docs.**
  It could change, so isolate this code and verify it first.
- Rapid bursts are refused and identical repeats dropped. Batch messages;
  `local-editor` leaves 1.5 s between sends.
- `crossSessionInbound` set to `hold` or `refuse` blocks delivery, and managed settings
  can set it. Sessions that bypass permissions may hold messages for approval.
- Messages do not count as user approval. Normal permission prompts still apply.
- **Fallback:** the Monitor tool, using a script or WebSocket. Watches last 30 minutes
  at most and must be restarted.
  https://code.claude.com/docs/en/tools-reference#monitor-tool

## Fallback: patch `local-editor`

https://github.com/jesenator/local-editor (MIT, Bun, TipTap/React). About 16,200
lines plus 3,000 lines of tests. Source was read, never run.

- Already does: live reload, block-level merge, threads, untagged comments to Claude.
- Missing: the user's direct edits do not notify Claude, and Claude cannot start a
  thread, only reply.
- Patch points in `server/server.ts`: `/api/file/save` (browser saves only) and
  `sendToClaude()`. Add a debounced diff between them.
- Useful to read even for a new build: `server/inbox.ts`, `server/guard.ts`,
  `server/comments.ts`, `skills/editor-watch/SKILL.md`, `tests/merge.test.ts`.

## Options ruled out

| Option | Why |
|---|---|
| Claude Docs | Acts only when tagged; no documented sync to a repo file |
| smarchone/docs | Page is read-only while Claude works; `.docs/` only; marked UNLICENSED; ignores plain edits |
| Muesli | Two-way file sync, but needs a server; no push of comments to Claude found |
| Proof | Hosted by default; needs an explicit pull to get the file into the repo |
| Roughdraft, Plannotator | Turn-based review, not live |

## Suggested order

1. Settle the open decision above.
2. Spike the riskiest part: a script that posts to the session inbox and wakes an idle
   session. If it fails, use Monitor.
3. File sync and three-way merge, with tests.
4. Editor, then comments and anchoring.
5. Edit-diff trigger, CLI and skill file.
6. Real session on a throwaway branch: comment while Claude is idle, type while Claude
   edits elsewhere, then confirm `git diff` shows only the intended lines.
