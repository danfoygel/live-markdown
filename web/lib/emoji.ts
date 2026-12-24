// Emoji auto-complete for comment boxes: finds the ":name" being typed at the
// cursor and the emojis it could mean. Names are GitHub's (the gemoji package).

import { gemoji } from "gemoji";

export type EmojiMatch = { emoji: string; name: string };

// What a bare ":" offers, and what wins between equally good matches.
const POPULAR =
  "+1 -1 tada heart eyes white_check_mark thinking fire joy smile pray rocket 100 warning x question".split(
    " ",
  );
const popularity = new Map(POPULAR.map((name, i) => [name, i]));
const byName = new Map(gemoji.flatMap((g) => g.names.map((n) => [n, g.emoji] as const)));

/**
 * The ":name" that ends at the cursor, or null. The colon has to start a word,
 * so "note:", "10:30" and "https://" don't count. Capitals don't either, which
 * leaves ":D" alone.
 */
export function emojiQuery(text: string, caret: number): { from: number; query: string } | null {
  const m = /(?:^|[\s(\[{"'])(:([a-z0-9_+-]*))$/.exec(text.slice(0, caret));
  return m ? { from: caret - m[1]!.length, query: m[2]! } : null;
}

/** The emoji with exactly this name, for a name closed with a second colon (":tada:") */
export const emojiNamed = (name: string): string | undefined => byName.get(name);

// Lower is better: the whole name, its start, a later word in it, then a
// description tag. null is no match.
function score(name: string, query: string): number | null {
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(`_${query}`) || name.includes(`-${query}`)) return 2;
  return null;
}

export function searchEmoji(query: string, limit = 8): EmojiMatch[] {
  if (!query) return POPULAR.slice(0, limit).map((name) => ({ name, emoji: byName.get(name)! }));
  const found: (EmojiMatch & { score: number; popular: number })[] = [];
  for (const g of gemoji) {
    let best: { name: string; score: number } | null = null;
    for (const name of g.names) {
      const s = score(name, query);
      if (s !== null && (!best || s < best.score)) best = { name, score: s };
    }
    if (!best && g.tags.some((t) => t.startsWith(query))) best = { name: g.names[0]!, score: 3 };
    if (!best) continue;
    const popular = Math.min(...g.names.map((n) => popularity.get(n) ?? POPULAR.length));
    found.push({ emoji: g.emoji, ...best, popular });
  }
  // The sort is stable, so ties keep gemoji's order: faces first, flags last.
  return found
    .sort((a, b) => a.score - b.score || a.popular - b.popular)
    .slice(0, limit)
    .map(({ emoji, name }) => ({ emoji, name }));
}
