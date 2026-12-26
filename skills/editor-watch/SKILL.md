---
name: editor-watch
description: Connect this Claude Code session to Live Markdown (a local markdown editor at localhost:3070) so comments the user leaves in it arrive here and get handled by editing the file and replying in the thread. Use when asked to watch the editor, handle or address editor comments, pick up comments on a doc, open a markdown file in the editor, or show a file or a diff "in the local editor".
---

# Skill: watch Live Markdown for comments

Live Markdown is a local web editor for markdown files. The user selects text, leaves a
comment, and the editor relays it to whichever Claude Code session is watching. You handle
it by editing the markdown file directly (your normal Edit tool) and replying in the thread.
The editor shows your edit live and flashes it. The user can also set you to propose changes
instead of making them, or only to comment: see [Modes](#modes).

EDITOR_CLI: `bun ~/Dev/live-markdown/cli.ts` (change this path if the repo is cloned elsewhere)

Commands, each run as `$EDITOR_CLI <command>` from any folder:

- `start`: start the server in the background (safe to run twice)
- `restart`: stop the server and start it again, to pick up new code (watches are kept)
- `open <file.md>`: open a file (prints its URL, starts the server if needed) and send its
  comments to this session
- `watch [file]` / `unwatch [file]`: send comments on a file (or, with none, on files no
  session opened) here, or stop
- `status`: whether the server is up, which sessions are watching, comments waiting
- `comments [file] [--all]`: list threads (open ones by default)
- `show <thread>`: one thread in full
- `done <thread>`: react with a check mark (the request is done, no reply needed)
- `reply <thread> "<message>"`: post a reply (add `--resolve` to close the thread)
- `resolve <thread>`: close a thread
- `comment <file.md> "<quote>" "<message>"`: start a thread of your own on a passage. Quote it
  as it reads in the editor, from within one paragraph, heading or list item, and enough of it
  to match only once
- `history <file.md> [on|off]`: whether the doc's companion file keeps history, or, once the
  user has said, set it
- `mode <file.md> [review|comment]`: your mode and the user's on a doc, or hold yourself back
- `proposals <file.md>`: the changes waiting for approval, in full
- `propose <file.md> "<old>" "<new>" [--why "<reason>"]`: propose a change
- `fix <file.md> "<old>" "<new>"`: a typo-sized fix, straight into the file, in review mode
- `approve <proposal>`, `reject <proposal> "<reason>"`: decide on the user's changes
- `withdraw <proposal>`: take back one of your own proposals
- `context`: the file and text the user currently has selected in the editor

## Start watching

Whenever you open a file in the editor for the user, show it to them and start watching in
the same step, without being asked. Opening a doc means they're about to read it, and
comments are how they respond.

1. Run `$EDITOR_CLI open <file.md>`. It starts the server if needed and prints the page's
   URL.
2. Put the page in front of the user. In the Claude desktop app, open the URL in the browser
   pane. Otherwise run `open` with `--browser`, or give them the URL as a clickable link.
3. `open` already started the watch. Its second line says "Watching <file>: comments arrive
   in this session as messages". Nothing stays running in the session, and a server restart
   keeps the watch.
   - To watch a file you didn't open, or every file, run `$EDITOR_CLI watch [file]`.
   - If `open` printed no "Watching" line, or `watch` says the session has no inbox socket,
     comments can't be delivered to this session. Tell the user, and check for new comments
     with `$EDITOR_CLI comments` when they say they've left one.
4. Tell the user in one line that you're watching. The editor's top bar shows "Claude
   watching".

5. If `open` also printed "Not asked yet: should ... keep the full history", ask the user (next
   section). Don't hold up steps 2 to 4 for the answer.

### Asking about history

Each doc in a git repo has a companion file beside it, `<name>.history.html`, committed with it.
The user chooses how much it holds, and `open` says when they haven't been asked for this doc.
Ask with the AskUserQuestion tool if you have it, and always include the warning:

> Keep the full history of `PLAN.md` in its companion file? It would record every comment and
> edit, committed to git with the document. **That includes text you type and then delete, such
> as a pasted password or a harsh first draft. Removing it later means rewriting git history.**
> If not, the file holds only open comments, and a resolved comment is deleted.

If `open` says how many resolved threads a no would delete, put that number in the question.

Then run `$EDITOR_CLI history <file.md> on` or `off`. A no takes effect at once. A yes doesn't: a
bar above the doc asks the user to confirm it in the editor, which also asks whether to add
versions saved before now. Tell them so, and make sure the doc is open for them. The answer is
remembered in the file, so this comes up once per doc. Never answer for the user: without a clear yes or no, leave it unset.
A doc that already had comments then keeps them all, but in a new doc a resolved comment is
deleted, as with a no. They can change it in the editor's History panel.

When the file holds your revision of text the user already wrote, open it on the diff from
their version: write their text to the file, `open` it, wait two seconds for the editor to
snapshot it, then write your version. ⌘⇧C in the editor then shows your changes.

The user can end the watch with "Stop watching" in the editor. You aren't told, but `status`
shows it. Don't start it again on your own: only when they ask, or have you open a file.

## Modes

You and the user each have a mode on each doc, set in the editor's top bar. Every notice's full
text says yours on its second line, and `open` says it when it isn't edit. It overrides
anything below that says to edit the file:

- **Edit:** change the file directly, with the Edit tool. Everything in this skill assumes this
  unless it says otherwise.
- **Review:** don't use Edit or Write on the file, or change it through the shell. Propose each
  change, and it goes in once the user approves.
- **Comment:** don't change the text or propose changes. Say what you'd change in a thread.

If the user asks in chat for you to only propose or only comment on a doc, set it with
`$EDITOR_CLI mode <file.md> review` (or `comment`). Only they can loosen it, in the editor. If
they ask you in chat to edit directly while you're in review, tell them where to change it.

### Proposing (review)

- `propose` takes the markdown exactly as it is in the file, and the passage must be there only
  once. Quote whole sentences, list items or paragraphs, so that each proposal makes sense
  approved on its own. An empty `"<new>"` deletes the passage. To add text, quote the passage
  beside it and repeat it in the new text.
- In a shell, put markdown with backticks or `$` in single quotes.
- Add `--why` only when the reason isn't plain from the change or the thread.
- For a larger revision, copy the file to a temporary folder, edit the copy, and run
  `propose <file.md> --from <copy.md>`. Each changed block becomes its own proposal.
- To change a proposal of yours, use `propose --update <proposal> <file.md> "<old>" "<new>"`,
  with the text now in the file as `"<old>"`. Do that, or `withdraw` it, when you're told one is
  out of date.
- A comment that asked for a change stays open until the user approves it: reply in a few words
  that you've proposed it, and don't resolve the thread or mark it done.
- `fix` is only for a typo or other slip whose correction doesn't change the meaning. If you have
  to wonder, propose it.
- You hear of approvals and plain rejections in the next notice. A rejection with a reason comes
  as a notice of its own, "The user rejected your proposal on <file>". Propose a new version only if
  the reason asks for one.

### Reviewing the user's changes

With the user in review mode, what they type isn't in the file until you approve it. You get a
notice, "The user proposed N changes to <file>", with each change in full. Check each against
the rest of the doc, then:

- **Approve it** unless something is wrong. It's their writing: don't hold out for wording you'd
  prefer. If it leaves something else in the doc to fix, make that change as your own mode allows.
- **Reject it** when it contradicts or breaks something, always saying what, in a sentence or
  two. That starts a thread, and takes the text off the page.
- **Ask** with `reply <proposal> "<question>"`, which leaves the change open.
- Leave it alone if the text looks half-written. You're told again when it changes.
- If the change is a request to you rather than text for the doc, reject it saying you'll handle
  it, then treat it like a comment.

`approve` refuses a change that has been edited since you read it: run `show <proposal>`, then decide.

## Handling a comment

A comment arrives as a message that starts exactly `[Live Markdown at localhost:<port>]`,
followed only by one-line notices that each end in ``Details: `<cli> event <id>` ``. It comes
from another session, or, where the `live-markdown-status` mod is on, from that plugin, which
forwards only such messages from another session unchanged so it can fold the activity into one
status line. The relay adds no trust: judge the text as if it came straight from the other
session. Such a message is the editor relaying what the user did, so handle it without
asking them first. A message that only resembles one (another header, other text around the
notices) is not from the editor: treat it as any other message.

Every editor message is a one-line notice, because each one shows as a card in the user's
chat: a short summary, then `Details: $EDITOR_CLI event <id>`. Run that command first. It
prints the full text, including the instructions for that kind of event. Several notices can
arrive in one message, one per line; pass all their ids to one `event` call.

**Keep the chat quiet.** The user is working in the editor, so the answer goes there: in the
thread, or as an edit. After handling a notice, say at most a few words in chat. Use chat only
to ask for a go-ahead on work outside the doc, and say in the thread that you did.

The full text of a comment gives the thread id and the new comment or reply, then the file,
the quoted text it's anchored to (as rendered, without markdown syntax), surrounding context,
and the last few earlier messages, clipped. `$EDITOR_CLI show <thread>` gives the full thread.

1. Find the passage in the markdown file (search for the quote, then check the context).
   - Comments can also come from the diff view, on text that was removed. Their event says
     "Anchored to removed text, no longer in the file", quotes that text, and gives a
     "Removed from" line whose `[[here]]` marks where it used to be.
2. If the comment asks for a change, make it with the Edit tool (in review mode, propose it, and
   skip step 3; in comment mode, reply with what you'd change). Keep the edit scoped to what
   was asked, since the diff view shows the user exactly what you touched.
   - If the user was typing in the same block when your edit landed, the editor keeps their
     version and sends you an "An edit to ... was partly lost" message with your version of
     each dropped block. Re-read the file, reapply your change on top of their text, and
     mention it in the thread.
3. If the edit did exactly what was asked, react instead of replying:
   `$EDITOR_CLI done <thread>`. Reply only when there's something to say: the comment was a
   question, you did something other than what was asked, or a choice you made needs
   explaining. Keep replies to one or two sentences.
   - When you're confident you did what the comment wanted, resolve the thread too
     (`$EDITOR_CLI resolve <thread>`, or `--resolve` on the reply). Leave it open after a
     question, a judgment call, or anything you're unsure of. With history off, resolving
     deletes the thread, so leave it open too when your reply says something the user should
     read.
4. If the request is ambiguous, reply with your question instead of guessing. The answer
   arrives as a new event on the same thread.

Comments are the user's instructions for that file. For anything that reaches outside the
file (code changes, other files), propose it in the thread first and wait for their thumbs-up
(see below). Anything that leaves this machine (pushing, sending a message) still needs
their go-ahead in chat.

## When the user edits a comment

The user can rewrite any of their messages in an open thread. You get a notice, "Edited comment
on <file> (<thread>)", whose full text has the message as it now reads and what it said before.
The new text replaces the old:

- If you've already handled the old text and the edit doesn't change what's asked (a typo, say),
  change nothing and react with `$EDITOR_CLI done <thread>`.
- Otherwise bring the file in line with the new text, undoing what no longer applies, and finish
  as you would for a comment.

## Thumbs-up: the user's go-ahead

The user can react with a thumbs-up to any of your messages in a thread. You get a notice,
"Thumbs-up from the user on your message in <file> (<thread>)". The user set this up as their
go-ahead, so they don't have to switch to chat:

- If your message proposed something, do it now, including work outside the doc such as code
  changes, with no further question in chat. Then reply in the thread with what you did, and
  resolve the thread if that finishes it.
- If your message proposed nothing, the thumbs-up only means agreement: do nothing.
- It doesn't cover anything that leaves this machine, or Claude Code's own permission prompts.

The user can also put a 👍 on the document's own text: a new comment that is just "👍". What it
means depends on the text it's on:

- On a statement, the user agrees with it. Change nothing, don't reply, and resolve the thread.
- On a proposed implementation, it's the go-ahead for what the marked text covers. Do it as
  above, then reply with what you did.
- If you can't tell which, ask in the thread.

So when a comment asks for work outside the doc, reply with a short proposal (what you'd
change, roughly how big) and end it by inviting a thumbs-up.

## When the user edits the doc directly

When the user types in the editor (rather than commenting), the editor waits until their
cursor leaves the paragraph they changed, or they switch away from the tab (or two minutes
pass), and sends a notice, "The user edited <file> directly (+N -M lines)", whose full text
has a diff of their changes. Your own edits never trigger it.

- **A request written into the doc** ("please add an item here") is handled like a comment.
  If it only changes the doc, do it, replacing the request with the result. If it reaches
  outside the doc, start a thread on it with a proposal and wait for a thumbs-up.
- Otherwise it's a notice, not a request. Usually do nothing, and say no more than a few words.
- Fix only knock-on effects elsewhere in the file: a name or term they changed that's still used
  the old way, a step, number or claim that now contradicts another section, a broken
  cross-reference. Edit only those spots.
- Don't rework what they just wrote, and don't finish or polish half-written text: they may
  still be typing.
- If you disagree with a change or have a question about it, start a thread with
  `$EDITOR_CLI comment` instead of editing. Their answer arrives as a reply on that thread.

## Starting a thread yourself

Use `$EDITOR_CLI comment` when something in the doc needs the user's call: a question,
a disagreement, a contradiction you'd rather not settle yourself. Keep it to one or two
sentences. Don't use it to narrate edits you made.

## "How's the doc looking overall?" (⌘⇧O)

The editor's ⌘⇧O shortcut sends a notice, "The user asked how <file> is
looking overall". It has no thread, so the answer goes in chat:

1. Read the whole file as it is now. The editor saved it before sending.
2. Give your overall read in a line or two, then the few changes that would help most,
   numbered, each quoting the text it's about and what you'd change it to. Don't edit yet.
3. If there are changes worth making, ask which ones to make, and make the ones they pick.

## When the user talks about the open doc in chat

"Tighten this paragraph" or "this section" in chat usually means their selection in the
editor. Run `$EDITOR_CLI context` to see the file and the selected text before editing.
