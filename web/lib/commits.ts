// Commit subjects for one doc often share a long prefix ("docs: 'Cool Ways Kairos
// Uses Claude' draft, eighth pass (...)"), which pushes the part that tells them
// apart out of view in the baseline dropdown and the History panel (Jesse,
// 2026-10-03, looking for "changes since the eighth pass"). Titles drop a prefix,
// cut at a word boundary, that the commit shares with at least two others.

import type { Commit } from "../../shared/types";

const MIN_PREFIX = 15;

function sharedLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** Commit hash → subject without its shared prefix (marked with a leading "…"). */
export function commitTitles(commits: Commit[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const c of commits) {
    const shared = commits
      .filter((o) => o.hash !== c.hash)
      .map((o) => sharedLength(c.subject, o.subject))
      .sort((x, y) => y - x);
    // The second-longest overlap is one that at least two other commits share.
    let n = shared[1] ?? 0;
    // Back up to a word boundary, so "eighth" doesn't lose its "e" to "eleventh".
    while (n > 0 && !/[\s,:;(]/.test(c.subject[n - 1])) n--;
    titles.set(
      c.hash,
      n >= MIN_PREFIX && n < c.subject.length ? `…${c.subject.slice(n)}` : c.subject,
    );
  }
  return titles;
}

/** A baseline label such as "fd30cae6c eighth pass (edits in the Kairos editor)". */
export function commitLabel(c: Commit, titles: Map<string, string>): string {
  return `${c.short} ${(titles.get(c.hash) ?? c.subject).replace(/^…/, "")}`;
}
