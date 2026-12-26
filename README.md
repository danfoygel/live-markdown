# Live Markdown

A local, Notion-style editor for markdown files, built for writing with Claude Code. You read
and edit the rendered page in a browser. Claude edits the same file on disk with its normal
tools. You talk to Claude by leaving comments in the page, and it answers in the thread.

The file on disk stays the source of truth. Nothing is uploaded, and the markdown stays plain
markdown.

## How it works

A Claude Code skill, `editor-watch`, ties a Claude Code session to the editor:

1. You ask Claude to open a file in the editor. It opens the page and starts watching it.
2. You select text and leave a comment, such as "tighten this" or "is this claim right?".
3. The editor sends the comment to that Claude session, even if it's idle.
4. Claude edits the file and marks the comment done, or replies in the thread. The page
   updates live and the changed text flashes.
5. Press ⌘⇧C to see exactly what Claude changed, with an Undo button on each change.

You stay in the editor the whole time. Claude keeps the chat quiet and answers in the doc.

## Setup

You need [Bun](https://bun.sh), git, and Claude Code.

1. Clone the repo and install its packages:

   ```bash
   git clone https://github.com/danfoygel/live-markdown.git ~/Dev/live-markdown
   ```

   ```bash
   cd ~/Dev/live-markdown && bun install
   ```

2. Link the skill into your Claude Code skills folder. A link, rather than a copy, picks up
   changes when you pull:

   ```bash
   mkdir -p ~/.claude/skills && ln -s ~/Dev/live-markdown/skills/editor-watch ~/.claude/skills/editor-watch
   ```

3. If you cloned somewhere other than `~/Dev/live-markdown`, change the path on the
   `EDITOR_CLI` line of `skills/editor-watch/SKILL.md`.

That's all. Claude starts the editor's server when it first needs it. After pulling a new
version, restart it to run the new code:

```bash
bun ~/Dev/live-markdown/cli.ts restart
```

## Working with Claude

Start a Claude Code session in the folder you're working in and ask it to open a file:

> Open docs/proposal.md in the editor.

Claude runs `cli.ts open`, shows you the page (in the Claude desktop app, in its browser pane;
otherwise in your browser), and says it's watching. The editor's top bar shows "Claude
watching". Then:

- **Comment to ask for changes.** Select text, press ⌘⇧M (or the comment button over the
  selection), and write what you want. If Claude did exactly that, it reacts with a check mark
  and resolves the thread. If it has a question, or did something other than what you asked,
  it replies.
- **Reply to keep going.** Replies in a thread reach Claude the same way.
- **Add emojis by name.** Type `:` and a name in a comment (`:tada`), and pick from the list.
- **Edit what you wrote.** Point at one of your comments and click the pencil. Claude gets the
  new text along with the old, so it can adjust what it already did.
- **Thumbs-up is a go-ahead.** Claude only edits the doc on its own. For work outside it, like
  a code change or another file, it proposes the work in the thread. React with a thumbs-up
  to tell it to go ahead. The 👍 button over a selection does the same for the doc's own text:
  on a proposal it means go ahead, on a statement it means you agree. Anything that
  leaves your machine, like a git push, still needs a yes in chat.
- **Edit directly.** Type in the page as usual. When you leave the paragraph, Claude gets a
  diff of what you changed. It fixes knock-on effects elsewhere in the file (a renamed term, a
  number that no longer matches) and leaves your text alone. A request typed into the doc,
  like "add an example here", is handled like a comment.
- **Claude can start threads too,** when something needs your call: a question, a
  contradiction, a change it disagrees with.
- **Ask for an overall read.** ⌘⇧O asks Claude how the doc is looking. It answers in chat with
  a few suggested changes and asks which to make.
- **Refer to your selection in chat.** "Tighten this paragraph" in chat means the text you
  have selected in the editor.
- **Review Claude's work.** ⌘⇧C shows a rendered diff of Claude's latest round of edits. You
  can also diff against the last commit, any commit, or any saved version, inline or side by
  side, and comment on text in the diff.

### Edit, review and comment modes

You and Claude each have a mode on each doc, set separately in the top bar:

- **Edit:** changes go straight into the file. A new doc starts with both of you here.
- **Review:** changes show as proposals, with deletions struck through and additions underlined in
  their author's color. The file doesn't change until the other one approves.
- **Comment:** no changes to the text, only comments.

With Claude in review, each of its changes has Approve and Reject buttons beside it, and Claude
gets your reason if you give one. It can still fix typos directly. With you in review, everything
you type waits for Claude, which approves it, asks about it, or rejects it with a reason in a
thread. Your changes are split by paragraph or list item (new ones typed in a row count as one),
and each is approved or rejected as a whole. If you go back to edit mode with changes still waiting, each has an Apply now button.

If the text under a proposal changes, it's marked out of date and can't be approved until its
author updates it. If the file changes on disk while Claude isn't in edit mode, the editor says so
and offers Undo. It leaves the change in, since it may be yours, from another app.

Modes and proposals are kept in the doc's companion file, so review and comment modes need a git
repo.

When Claude revises text you wrote, it can open the file on the diff from your version, so
⌘⇧C shows its changes straight away.

Other ways to start: "watch the editor" watches every file no session has opened, and
"address my comments on proposal.md" picks up threads left while no one was watching.

To stop, click "Claude watching" in the top bar, then **Stop watching**, or tell Claude to stop
watching. The Claude session stays open, and new comments wait until a session watches again.
The button also ends a watch on every file, if a session has one.

## Optional: one status line instead of notices in chat

Each comment or edit normally shows in your Claude chat as a message from another session,
followed by Claude's handling of it. The `live-markdown-status` mod replaces all of that with
one line above the prompt box, such as "Live Markdown · proposal.md · 2 comments, 1 edit by
you · Claude: 3 edits, 1 reply". The line clears when you type a prompt. Claude's answer to
⌘⇧O, any question Claude asks you, and any tool call beyond the editor's CLI and the doc
itself (a command, a code change, a file written anew) still show in chat. The mod takes only messages that start
exactly with the editor's header and hold nothing but its notices. To see what it folded away,
press Show details on the status line or run `/live-markdown-details`; do either again to fold
it back.

Install it from a terminal session's prompt:

```
/plugin install live-markdown-status --marketplace danfoygel/live-markdown
```

Answer `y` to add the marketplace, then pick a scope. In the desktop app, click + next to the
prompt box, then Plugins, Add marketplace with `danfoygel/live-markdown`, then Add plugin.

Claude still reads each notice as the editor wrote it, relayed by the mod.

The mod also keeps Claude to its mode: while Claude is in review or comment mode on a doc, its
Edit and Write tools are refused there, and it's told how to propose the change instead. Without
the mod, Claude is only told its mode, and the editor flags any direct edit.

## When comments don't arrive

Comments reach Claude through Claude Code's session messaging, so they go to the session that
opened or watched the file. If `open` doesn't print a "Watching" line, that session can't
receive them (for example, a Claude Code version without session messaging). Claude will tell you, and
you can ask it to check for comments (`cli.ts comments`) after you leave one.

The editor shows what became of each message. A comment says "Sent" when it goes to Claude's
session and "Seen" once Claude reads it, and the top bar does the same for your direct edits.
If Claude hasn't read anything for 10 minutes, the top bar says it may not be receiving
comments. It may only be busy, and clicking the warning gives you a line to say in its chat.

`bun ~/Dev/live-markdown/cli.ts status` shows whether the server is up, which sessions are
watching, and how many comments are waiting.

## Where your data goes

- Everything runs on your machine. The server listens on localhost only.
- Each doc in a git repo gets a companion file beside it, such as `PLAN.history.html` for
  `PLAN.md`, to commit with the doc. You choose what it holds:
  - **Open comments only.** Also your modes and the changes waiting for approval. A resolved
    comment or settled change is deleted. This is how a new doc starts.
  - **Full history.** Every comment and every edit is kept. That includes text you type and then
    delete, and removing it later means rewriting git history.

  Claude asks which you want the first time it opens a doc, and the editor's History panel can
  change it. Full history starts only once you confirm it in the editor, which also asks whether
  to add versions saved before then.
- To read a companion file, open it in a browser. It shows a timeline of comments, edits and
  commits, what each edit changed, and the doc as it was at any point, with no server or network.
  GitHub shows it as source, so download it first, or use an extension that renders HTML files.
- Branches combine: the editor adds `*.history.html merge=union` to the repo's `.gitattributes`,
  so git keeps both sides' comments and edits. Commit that file too. GitHub may not
  apply that setting when merging a pull request in the browser. If it reports a conflict in a
  companion file, merge locally.
- Docs commented on before companion files keep theirs in `.comments/` until you've made that
  choice, and then they move.
- A doc outside a git repo can't be commented on. If you rename a doc with git, its companion
  file follows the next time you open it. After a move git doesn't know about, the editor offers
  to attach the comments, or use "Attach comments from a moved or renamed file" in the commands
  list (⌘K).
- Without full history, versions of the docs you open are kept in `data/` inside this folder,
  which is gitignored. They're full copies, so treat them like the documents themselves.
  `EDITOR_DATA_DIR` moves it.
- No text leaves your machine.

## Development

```bash
bun test
```

```bash
bun run check-types
```

`bun run dev` starts the server with hot reload. The page is in `web/`, the server in
`server/`, types shared by both in `shared/`, the skill in `skills/editor-watch/`, and the
status-line mod in `mod/` (its tests: `claude plugin test mod`).

## Origin

This is a fork of [local-editor](https://github.com/jesenator/local-editor). Nearly all of the
code was written by Claude.

## License

MIT. See [LICENSE](LICENSE).
