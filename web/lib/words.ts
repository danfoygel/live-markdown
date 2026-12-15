// How many words differ between two texts (inserted plus deleted), using a
// word-level diff. Used to decide whether a change is big enough to re-run
// Pangram automatically.

import DiffMatchPatch from "diff-match-patch";

const dmp = new DiffMatchPatch();

export function wordsChanged(a: string, b: string): number {
  const codes = new Map<string, string>();
  const enc = (text: string) =>
    (text.match(/\S+/g) ?? [])
      .map((w) => {
        let c = codes.get(w);
        if (!c) {
          c = String.fromCharCode(0xe000 + (codes.size % 0x1800));
          codes.set(w, c);
        }
        return c;
      })
      .join("");
  let changed = 0;
  for (const [op, s] of dmp.diff_main(enc(a), enc(b), false)) if (op !== 0) changed += s.length;
  return changed;
}
