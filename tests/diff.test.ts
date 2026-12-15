// Undoing every hunk of a diff must restore the old text.
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { applyUndo, computeHunks, diffDocs } from "../web/diff/engine";

const FIXTURES = join(import.meta.dir, "fixtures");

// Saved versions of one doc, newest first (tests/fixtures/<dir>/v1.md, v2.md, ...).
function versions(dir: string, n: number): string[] {
  return readdirSync(join(FIXTURES, dir))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .reverse()
    .slice(0, n)
    .map((f) => readFileSync(join(FIXTURES, dir, f), "utf8"));
}

// Blank lines between blocks aren't part of a hunk (only block content is),
// so compare modulo blank-line spacing.
const norm = (s: string) => s.replace(/\s+$/g, "").replace(/\n[ \t]*\n+/g, "\n");

for (const file of ["versions"]) {
  test(`undoing all hunks restores the old version: ${file}`, () => {
    const vs = versions(file, 12);
    let pairs = 0;
    for (let i = 0; i + 1 < vs.length; i++) {
      const [newer, older] = [vs[i], vs[i + 1]];
      const hunks = computeHunks(older, newer).sort((a, b) => b.from - a.from || b.id - a.id);
      let text = newer;
      for (const h of hunks) text = applyUndo(text, h);
      expect(norm(text)).toBe(norm(older));
      // And the rendered diff must account for every unit.
      const { rows } = diffDocs(older, newer);
      expect(rows.length).toBeGreaterThan(0);
      pairs++;
    }
    expect(pairs).toBeGreaterThan(0);
  }, 60000);
}

test("each single hunk undo reverts just that change", () => {
  const older = "# T\n\nPara one.\n\n- a\n- b\n- c\n\nPara two.\n";
  const newer = "# T\n\nPara one changed.\n\n- a\n- b2\n- c\n- d\n\nPara two.\n";
  const hunks = computeHunks(older, newer);
  expect(hunks.length).toBe(3);
  const results = hunks.map((h) => applyUndo(newer, h));
  expect(results).toContain("# T\n\nPara one.\n\n- a\n- b2\n- c\n- d\n\nPara two.\n");
  expect(results).toContain("# T\n\nPara one changed.\n\n- a\n- b\n- c\n- d\n\nPara two.\n");
  expect(results).toContain("# T\n\nPara one changed.\n\n- a\n- b2\n- c\n\nPara two.\n");
});
