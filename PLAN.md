# Plan

What's left to build, and decisions already made. Nothing is waiting to be built.

## Decided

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
- The user and Claude each have a mode per document: edit, review or comment (built 2026-12-26). The
  README says how they work. Choices made while building it:
  - A proposal covers a whole paragraph, heading or list item, not a single word, though the
    editor marks only the words that changed.
  - Claude can move itself from edit to review or comment, when asked in chat. Only the user can
    loosen its mode, in the editor.
  - Claude can't approve a version of the user's change that it hasn't read.
  - A small fix, which Claude makes directly in review mode, is at most 40 changed characters and
    can't add lines.
  - A direct edit while Claude isn't in edit mode is flagged with Undo and never reverted by itself,
    since it may be the user's, from another app. The hook that refuses such edits ships in the
    status-line mod.
