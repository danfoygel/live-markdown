# Local editor

A local, Notion-style editor for markdown files, built for writing with Claude. The file on
disk stays the source of truth. You edit rendered text in the browser, Claude edits the same
file with its normal tools, and the editor keeps the two in sync.

It was built at [Kairos](https://kairos-project.org) as an internal tool, where it's called
the Kairos editor (the name the app and its messages still use), and is shared here as is.
Nearly all of the code was written by Claude.

## What it does

- **Rich editing** with a "/" command menu, a selection toolbar, toggles, tables, task lists
  and images. A raw markdown mode is one shortcut away.
- **Small saves.** A save rewrites only the blocks you changed, and everything else goes back
  to disk byte for byte, so git diffs stay small and nobody's formatting gets rewritten.
- **Live reload.** When Claude (or anything else) changes the file on disk, the page updates
  and the changed blocks flash. If you were typing at the same moment, the two edits are
  merged block by block.
- **Rendered diffs**, inline or side by side, against the last commit, any commit, any local
  version, or "before Claude's latest edits" (⌘⇧C). Each change has an Undo button.
- **Local version history** of every save and every outside edit, labeled you or Claude, with
  restore.
- **Comments for Claude.** Select text, leave a comment, and a watching Claude Code session
  edits the file and replies in the thread.
- **Optional extras**: Pangram AI-detection highlights, and a one-way push to a linked Notion
  page.

## Quick start

You need [Bun](https://bun.sh) and git.

```bash
git clone https://github.com/jesenator/local-editor.git ~/local-editor
```

```bash
cd ~/local-editor && bun install
```

```bash
bun ~/local-editor/cli.ts open path/to/doc.md --browser
```

`open` starts the server if it isn't running (port 3070, or `EDITOR_PORT`) and prints the
page's URL. Add `--create` to start a new empty file. Run `bun ~/local-editor/cli.ts` with
no arguments to see every command.

## Using it with Claude Code

Comments reach Claude through Claude Code's session messaging, so the session has to be the
one that opens the file.

1. Copy the skill into your Claude Code skills folder:

   ```bash
   mkdir -p ~/.claude/skills && cp -r ~/local-editor/skills/editor-watch ~/.claude/skills/
   ```

2. If you cloned somewhere other than `~/local-editor`, open
   `~/.claude/skills/editor-watch/SKILL.md` and change the path on its `EDITOR_CLI` line.
3. In a Claude Code session, ask Claude to open a markdown file in the editor. It runs
   `cli.ts open`, shows you the page, and starts watching.
4. Select text in the editor and leave a comment. Claude edits the file and either replies
   or marks the comment done. Press ⌘⇧C to see exactly what it changed.

The editor also works without Claude Code, as a plain markdown editor with diffs and
history.

## Optional features

- **Pangram** (AI-detection highlights): put `PANGRAM_API_KEY=...` in `pangram/.env`. Needs
  `python3` and a [Pangram](https://www.pangram.com) API key. Each check uses Pangram
  credits.
- **Notion push**: put `NOTION_API_KEY=...` in a `.env` file in this folder, and share the
  target page with that Notion integration. The push replaces the page's content with the
  file's, after showing you a preview.
- **Google Docs push** is not included in this copy. It depends on internal tooling.

## Where your data goes

- Everything runs on your machine. The server listens on localhost only.
- History snapshots, comments and Pangram scores are kept in `data/` inside this folder,
  which is gitignored. It holds full copies of the documents you open, so treat it like the
  documents themselves. `EDITOR_DATA_DIR` moves it.
- Text leaves your machine only when you run a Pangram check or a Notion push.

## Development

```bash
bun test
```

```bash
bun run check-types
```

`bun run dev` starts the server with hot reload. The page is in `web/`, the server in
`server/`, and types shared by both in `shared/`.

## Status

This is a snapshot of a tool that is developed inside Kairos's private repository and
exported here from time to time. Issues and pull requests are welcome, but may sit for a
while.

## License

MIT. See [LICENSE](LICENSE).
