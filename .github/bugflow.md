# Live Markdown's notes for bugflow

bugflow (github.com/danfoygel/bugflow) triages bug reports, fixes approved ones and reviews PRs. Each `##` section
below goes into one of its prompts, read from main; `.github/bugflow.json` has the values. README.md and PLAN.md stay
the source for how the editor works: these notes only say what each step should look at.

## About

Live Markdown is a local, Notion-style markdown editor for writing with Claude (Bun server in `server/`, React + TipTap page in `web/`,
shared types in `shared/`, the `cli.ts` a Claude session drives, and the `editor-watch` skill in `skills/`). The file on
disk is the source of truth. It's Dan's fork of jesenator/local-editor, used by Dan. Reports are issues in this repo
that Dan labels `bug`; Dan writes and merges the PRs.

## Triage

- Rendering, editing and round-trip bugs (markdown changing on save): `web/markdown/`, `web/editor/` and the
  round-trip tests in `tests/roundtrip.test.ts`. A report that pastes the markdown that went wrong reproduces it.
- Comments not reaching Claude or not anchoring: `server/inbox.ts`, `server/events.ts`, `server/comments.ts`,
  `server/quoteAnchor.ts`, and `skills/editor-watch/SKILL.md`.
- Live reload, merges and history: `server/files.ts`, `server/history.ts`, `server/edits.ts`.
- The companion file (`<name>.history.html`): `shared/companion.ts` (the log), `server/companion.ts` (the file) and
  `web/viewer/` (the page in it).
- Features listed in PLAN.md (edit/review modes) are proposed, not bugs: point at the
  plan item and leave the call to Dan.

## Review

- Saves must stay minimal: unchanged blocks go back to disk byte for byte. A change to serialization needs a case in
  `tests/roundtrip.test.ts` or `tests/blocks.test.ts`.
- Comment threads live in the doc's companion file, `<name>.history.html`. With history on they're kept forever,
  resolved ones included. With it off, resolving a thread removes it, and nothing else may lose a thread or its
  anchor. A doc whose user hasn't been asked yet keeps using `<repo>/.comments/<path>.json`, with every thread.
- The server reads and writes any markdown file on the machine: `server/guard.ts` (Origin and Host checks) and the
  path rules in `server/files.ts` must not loosen, and it must listen on localhost only.
- Text never leaves the machine: the editor has no feature that sends a doc anywhere.
- `cli.ts` commands and `skills/editor-watch/SKILL.md` must stay in step: the skill documents every command.

## Risk

High risk: `server/guard.ts`, `server/files.ts` and `server/versions.ts` (which files can be read or written),
`server/store.ts`, `server/history.ts`, `server/comments.ts` and `server/companion.ts` (stored history and threads, which must never be
lost), `server/assets.ts` (writes images beside docs), `server/inbox.ts` and `cli.ts` (messages into Claude sessions),
`skills/` (instructions a Claude session follows), and the dependency
files (`package.json`, `bun.lock`, `bunfig.toml`'s release-age floor).

## Fix

- Run `bun install --frozen-lockfile` in the worktree first. Tests and the type check take a couple of seconds.
- Never add or upgrade dependencies to fix a bug unless the report needs it; `bunfig.toml` refuses versions under 3
  days old.
- Don't touch `data/` or the main checkout's documents. Use an `EDITOR_DATA_DIR` and an `EDITOR_PORT` other than 3070
  in the scratchpad when running the server, so the owner's running editor isn't disturbed.
- To screenshot: copy `tests/fixtures/guide.md` (or a minimal doc that shows the bug) to the scratchpad, run
  `EDITOR_PORT=3171 EDITOR_DATA_DIR=<scratch>/data bun cli.ts open <scratch>/guide.md`, and open the printed URL in a
  browser. Keep the doc outside the worktree: comments on a doc in a git repo are written to a file beside it.
- **To try it** in the "Fix ready" comment: the doc content and steps in the editor that showed the problem.

## Ship

- Branches from Dan's sessions are named `claude/…`. Upstream (jesenator/local-editor) changes come in by merging
  `upstream/main`; resolve conflicts in favor of keeping both sides' features and rerun `verify`.

## Privacy

Issues here are public. Don't copy document text, file paths from Dan's machine, or comment threads from a report
into code, tests or commit messages: write a minimal fixture instead.
