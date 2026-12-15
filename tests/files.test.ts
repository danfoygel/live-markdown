// The ?path= that `cli.ts open` prints has to open the same file again, wherever
// the file lives (2026-10-28: a file in a worktree printed `<worktree>/lab/...`,
// which the editor resolved against the main checkout).
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePath, urlPath } from "../server/files";

test("an opened file's URL path resolves back to the file", () => {
  const here = join(import.meta.dir, "..", "CLAUDE.md");
  expect(resolvePath(urlPath(here))).toBe(here);

  const repo = realpathSync(mkdtempSync(join(tmpdir(), "editor-urlpath-")));
  try {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).success).toBe(true);
    const other = join(repo, "notes.md");
    writeFileSync(other, "# Notes\n");
    expect(urlPath(other)).toBe(other);
    expect(resolvePath(urlPath(other))).toBe(other);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
