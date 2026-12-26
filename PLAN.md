# Plan

What's left to build, and decisions already made. Nothing here is scheduled.

1. [Edit and review modes](#1-edit-and-review-modes)
2. [Decided](#2-decided)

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
   document's companion file (`<name>.history.html`), so they're committed with it.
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
- The companion file (built), where pending proposals are stored. Its log keeps event kinds it
  doesn't know, so an older server won't drop proposals.

---

## 2. Decided

- With history on, resolved threads are kept forever and never pruned. With current only,
  they go away when resolved. (For a doc that already had comments, they're all kept until the
  user has been asked.)
- The companion file stays HTML, for the nicer diffs, though GitHub shows it as source (decided
  2026-12-24). To read one on GitHub, use the Chrome extension
  [GitHub Local HTML Preview](https://chromewebstore.google.com/detail/github-local-html-preview/dbabdphgaamgcibbfjaldmhnikccjnih),
  which Dan confirmed works in a private repo, or download the file.
- Full history starts only when the user confirms it in the editor, even if they told Claude yes.
  Adding versions from before then is a separate question.
- A companion file has no size cap. If one grows too large, the options are to drop the steps
  between commits for old edits, or to start a new file each year.
- Claude's replies in threads are short by default, whatever the length of the comment.
- Edits made in another editor are labeled as Claude's while a session watches. That's fine
  and doesn't need solving.
- The inbox message format isn't checked on a schedule after Claude Code upgrades. The editor
  warns when Claude hasn't read anything sent to it for 10 minutes.
