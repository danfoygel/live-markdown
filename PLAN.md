# Plan

What's left to build, and decisions already made. Nothing here is scheduled.

1. [Edit and review modes](#1-edit-and-review-modes)
2. [One HTML companion file per document](#2-one-html-companion-file-per-document)
3. [Decided](#3-decided)

---

## 1. Edit and review modes

Status: proposed. Requested 2026-12-22.

### Summary

The user and Claude each have their own mode, set separately. It controls what that party's
changes do to the document:

- **Edit:** their changes land in the file directly, as they do now.
- **Review:** their changes show as proposed insertions and deletions. The other party has to
  approve each one before it becomes part of the document.
- **Comment:** they can't change the text, only start threads and reply.

Any combination works. For example, with the user in edit and Claude in review, the user
writes freely and approves whatever Claude proposes. With Claude in comment, it gives feedback
and leaves the writing to the user. Today's behavior is both in edit.

Both modes are remembered per document. A new document starts with both in edit.

### How review mode could work

1. **Proposals, not edits.** A change by a party in review mode is stored as a proposal: the
   original text, the new text, who proposed it, and an anchor like a comment's. The file on
   disk doesn't change until the proposal is approved. Pending proposals are stored in the
   document's companion file (feature 2), so they're committed with it.
2. **Showing proposals.** The editor shows each proposal inline, with deletions struck
   through and insertions underlined in the author's color, much like the existing diff
   view.
3. **Approving.** The user approves or rejects with buttons on the proposal. Claude approves
   or rejects with new CLI commands, giving a reason for each rejection in a thread.
4. **Claude reviewing the user's changes.** With the user in review mode, everything they
   type shows as an addition or deletion automatically, however small. Each proposal reaches
   Claude like a comment. Claude checks it against the rest of the doc, then approves it,
   rejects it with a reason, or replies with a question.
5. **Claude's own changes.** With Claude in review mode, it stops using the Edit tool on
   the file and proposes through the CLI instead, so its changes wait for the user. The
   exception is small fixes that don't change the meaning, such as typos, which it can make
   directly.
6. **When the text under a proposal changes.** If only text elsewhere changed, the proposal
   moves with its passage. If the passage itself changed or was deleted, the proposal is
   marked out of date, pinned near where the text was, and shows the text it was written
   against beside the text now. It can't be approved until its author updates it.

### Keeping Claude to its mode

Claude edits the file with its own tools, so the editor can't stop a direct edit by itself.
Three layers cover it:

1. **Tell it.** Each notice states Claude's current mode, and the skill says what it allows.
2. **Block it.** A Claude Code hook refuses Edit and Write on a doc while Claude is in review
   or comment, and points to the propose command. Typo fixes go through a separate small-fix
   command, allowed in review only. The hook ships in the status-line mod, so this layer
   needs the mod installed.
3. **Catch the rest.** An edit made through the shell gets past the hook. If the file changes
   on disk while Claude isn't in edit, the editor flags the change and offers Undo. It
   doesn't revert it, since the change could be the user's, from another app.

### Depends on

- Detached comments staying pinned near where their text was (built), since proposals need
  the same anchoring.
- Feature 2, since pending proposals are stored in the companion file.

---

## 2. One HTML companion file per document

Status: proposed. Requested 2026-12-22.

### Summary

Each document always gets one companion file, an HTML page that is both the record and the
way to read it. The user chooses, per document, how much it holds:

- **Current only:** what's open now, meaning open comment threads and pending additions and
  deletions. A resolved thread or decided proposal is removed, and isn't kept anywhere else.
- **Current and history:** that, plus resolved threads, decided proposals and every edit to
  the document.

With history on:

- **It holds all the data:** comment threads with every message, plus every edit to the
  document, by whom and when. It replaces both `.comments/<doc>.json` and the editor's
  local snapshots in `data/history/`, so there's one file per document.
- **It's a full history across versions.** It's committed with the document, and edits and
  comments from different branches and clones are combined, not overwritten.
- **Opened in a browser, it's a viewer.** It shows a timeline of edits and comments, the
  document as it was at any point, the diff for each edit, and each thread's full
  conversation, including resolved threads. It needs no server and no network.

With current only, the viewer shows just the open threads and pending proposals, and the
editor's edit snapshots stay local, as they are now.

### How it could work

These steps describe a file with history on.

1. **Data inside the page.** The data sits in the HTML as a
   `<script type="application/json">` block. The viewer is a small script and stylesheet in
   the same file, so the page works on its own when opened from disk. The server and CLI
   read and write only the data block.
2. **An append-only log, one event per line.** Every change is an event with a unique id, a
   time and an author: a thread started, a message, a resolve, a thumbs-up, an edit, a
   proposal, an approval or rejection. Nothing is rewritten in place. Current state, such as
   a thread being resolved, comes from replaying the log.
3. **Merging across branches.** Because events only append and each sits on its own line, two
   branches' histories combine by taking the union of their events. A `.gitattributes`
   line (`merge=union`) lets git do that on merge without conflicts. The server also removes
   duplicate ids and sorts by time when it reads the file, as a safeguard.
4. **Edits stored as diffs.** Each edit event holds a diff against the previous version,
   with a full copy of the document every so often (say every 50 edits, and at each
   commit) so any version can be rebuilt quickly. That keeps the file far smaller than a
   copy per save.
5. **Recording only what's worth keeping.** One event per save would bloat the file. Edits
   are grouped the way Claude is told about them now: one event per paragraph the user
   moved on from, and one per Claude edit.
6. **Tying in git.** Events record the commit that was current when they happened, so the
   viewer can mark where each commit falls on the timeline. Commits made outside the editor
   show up as the document jumping from one version to another.

### Concerns to settle before building

- **With history on, everything is committed, including deleted text.** Every intermediate version goes into
  git, including text typed and then deleted (a pasted password, a harsh first draft).
  Removing it later means rewriting git history. So history is opt-in, and the
  question that offers it states this warning (see "Asking first" below).
- **Merging a current-only file.** Closed items are removed from it, so taking the union of
  two branches could bring back a thread one of them had resolved. The file could keep just
  the ids of closed items to prevent that.
- **Size.** Even as diffs, long-lived documents will grow. Options: cap the detail kept for
  old edits (keep the versions at each commit, drop the steps in between), or start a new
  file per year.
- **Viewer updates.** Each file carries its own copy of the viewer. The server should rewrite
  that part to the current version whenever it writes the file, and the data format needs
  a version number.
- **Reading it on GitHub.** GitHub shows an `.html` file as source, not as a page. It stays
  HTML anyway, for the nicer diffs (decided 2026-12-24). Locally it opens in any browser.
  Private GitHub Pages sites need GitHub Enterprise Cloud and a repo owned by an
  organization; otherwise a Pages site is public. To read one on
  GitHub, including in a private repo, use the Chrome extension
  [GitHub Local HTML Preview](https://chromewebstore.google.com/detail/github-local-html-preview/dbabdphgaamgcibbfjaldmhnikccjnih)
  (Dan confirmed it works, 2026-12-24). Without it, download the file and open it.
- **Escaping.** Comment and document text is user content inside a `<script>` block, so it
  must be escaped (`<` as `<`) to stop a comment containing `</script>` from breaking
  out of the block.
- **Where it lives (decided 2026-12-22):** next to the document, as `<name>.history.html`
  (for example `PLAN.history.html` beside `PLAN.md`), so it's easy to find and open.

### Asking first

The first time the editor is used on a file, the `editor-watch` skill has Claude ask whether
the companion file should include history. The question states the warning plainly, for
example:

> Keep the full history of `PLAN.md` in its companion file? It would record every comment and
> edit, committed to git with the document. **That includes text you type and then delete,
> such as a pasted password or a harsh first draft. Removing it later means rewriting git
> history.** If not, the file holds only open comments and pending changes.

The answer is remembered for that file, so the question comes up only once. Until it's
answered, a new document's file is current only, and a document that already has comments
isn't migrated (see below).

### Migration

If the document already has `.comments/<doc>.json`, migration waits until the user answers the
question above. Until then the editor keeps using the JSON file, with every thread in it.

- **With history on,** all threads are converted, and local snapshots become edit events.
- **With current only,** open threads are converted and resolved ones are dropped. The question
  says so first, with how many there are.

The JSON file is deleted only after the new file is written and read back with every thread it
should hold.

Comments already follow a renamed doc (`followRename` in `server/comments.ts`). The companion
file needs the same.

### Depends on

- Nothing new. It replaces the storage built for comment retention (`server/comments.ts`)
  and the local history (`server/history.ts`).

---

## 3. Decided

- With history on, resolved threads are kept forever and never pruned. With current only,
  they go away when resolved. (Until feature 2 is built, they're all kept.)
- Claude's replies in threads are short by default, whatever the length of the comment.
- Edits made in another editor are labeled as Claude's while a session watches. That's fine
  and doesn't need solving.
- The inbox message format isn't checked on a schedule after Claude Code upgrades. The editor
  warns when Claude hasn't read anything sent to it for 10 minutes.
