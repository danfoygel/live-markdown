# Plan

Features proposed for later. Nothing here is scheduled.

1. [Edit and review modes](#1-edit-and-review-modes)
2. [One HTML history file per document](#2-one-html-history-file-per-document)

---

## 1. Edit and review modes

Status: proposed. From item 10 in `TEST.md`, 2026-12-22.

### Summary

Each document gets two modes:

- **Edit mode** works as the editor does now. Changes from the user and from Claude land in
  the file directly.
- **Review mode** shows changes as proposed insertions and deletions. Each change needs
  approval from the other party before it becomes part of the document. If the user makes
  a change, Claude reviews it. If Claude makes one, the user reviews it.

### How review mode could work

1. **Proposals, not edits.** In review mode, a change is stored as a proposal: the original
   text, the new text, who proposed it, and an anchor like a comment's. The file on disk
   keeps the last approved text, so the repo never holds text nobody approved.
2. **Showing proposals.** The editor shows each proposal inline, with deletions struck
   through and insertions underlined in the author's color, much like the existing diff
   view.
3. **Approving.** The user approves or rejects with buttons on the proposal. Claude approves
   or rejects with new CLI commands, giving a reason for each rejection in a thread.
4. **Claude reviewing the user's changes.** A user proposal reaches Claude like a comment.
   Claude checks it against the rest of the doc, then approves it, rejects it with a reason,
   or replies with a question.
5. **Claude's own changes.** In review mode, Claude stops using the Edit tool on the file and
   proposes through the CLI instead, so its changes wait for the user.

### Open questions

- Is the mode per document, per session, or per person (for example, the user in edit mode
  while Claude is always in review mode)?
- Where are pending proposals stored? In the document's history file (feature 2), so
  they're committed, or kept local until approved?
- What happens to a proposal when the text under it changes before it's approved?
- Can the user approve their own changes, or skip review for small fixes such as typos?

### Depends on

- Detached comments staying pinned near where their text was (built), since proposals need
  the same anchoring.
- Feature 2, if pending proposals are stored in the history file.

---

## 2. One HTML history file per document

Status: proposed. Requested 2026-12-22.

### Summary

Each document gets one companion file, an HTML page that is both the record and the way
to read it:

- **It holds all the data:** comment threads with every message, plus every edit to the
  document, by whom and when. It replaces both `.comments/<doc>.json` and the editor's
  local snapshots in `data/history/`, so there's one file per document.
- **It's a full history across versions.** It's committed with the document, and edits and
  comments from different branches and clones are combined, not overwritten.
- **Opened in a browser, it's a viewer.** It shows a timeline of edits and comments, the
  document as it was at any point, the diff for each edit, and each thread's full
  conversation, including resolved threads. It needs no server and no network.

### How it could work

1. **Data inside the page.** The data sits in the HTML as a
   `<script type="application/json">` block. The viewer is a small script and stylesheet in
   the same file, so the page works on its own when opened from disk. The server and CLI
   read and write only the data block.
2. **An append-only log, one event per line.** Every change is an event with a unique id, a
   time and an author: a thread started, a message, a resolve, a thumbs-up, an edit. Nothing
   is rewritten in place. Current state, such as a thread being resolved, comes from
   replaying the log.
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

- **Everything is committed, including deleted text.** Every intermediate version goes into
  git, including text typed and then deleted (a pasted password, a harsh first draft).
  Removing it later means rewriting git history. This needs a way to leave out or prune
  events before committing, or a clear warning.
- **Size.** Even as diffs, long-lived documents will grow. Options: cap the detail kept for
  old edits (keep the versions at each commit, drop the steps in between), or start a new
  file per year.
- **Viewer updates.** Each file carries its own copy of the viewer. The server should rewrite
  that part to the current version whenever it writes the file, and the data format needs
  a version number.
- **Reading it on GitHub.** GitHub shows an `.html` file as source, not as a page. Reading
  it there needs GitHub Pages or a download. Locally it opens in any browser.
- **Escaping.** Comment and document text is user content inside a `<script>` block, so it
  must be escaped (`<` as `<`) to stop a comment containing `</script>` from breaking
  out of the block.
- **Where it lives (decided 2026-12-22):** next to the document, as `<name>.history.html`
  (for example `PLAN.history.html` beside `PLAN.md`), so it's easy to find and open.

### Migration

The first time the editor opens a document that has `.comments/<doc>.json` (and local
snapshots), it converts them into the new file: threads become events, and snapshots become
edit events. Then it deletes the old JSON file.

### Depends on

- Nothing new. It replaces the storage built for comment retention (`server/comments.ts`)
  and the local history (`server/history.ts`).
