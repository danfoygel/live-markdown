// Git history for one file (following renames).

import { relative } from "node:path";
import type { Commit } from "../shared/types";
import { repoRootOf } from "./files";

export function fileCommits(absPath: string, limit = 40): Commit[] {
  const root = repoRootOf(absPath);
  if (!root) return [];
  const rel = relative(root, absPath);
  const r = Bun.spawnSync(
    [
      "git",
      "log",
      "--follow",
      `-${limit}`,
      "--name-only",
      "--format=%x1e%H%x00%h%x00%s%x00%cr%x00%an",
      "--",
      rel,
    ],
    { cwd: root },
  );
  if (!r.success) return [];
  return r.stdout
    .toString()
    .split("\x1e")
    .filter((c) => c.trim())
    .map((chunk) => {
      const [header, ...rest] = chunk.split("\n");
      const [hash, short, subject, when, author] = header.split("\0");
      const path = rest.map((l) => l.trim()).find(Boolean) ?? rel;
      return { hash, short, subject, when, author, path };
    });
}

export function showAt(absPath: string, commit: string, relPath?: string): string | null {
  const root = repoRootOf(absPath);
  if (!root || !/^[0-9a-f]{4,40}$|^HEAD(~\d+)?$/.test(commit)) return null;
  const rel = relPath ?? relative(root, absPath);
  const r = Bun.spawnSync(["git", "show", `${commit}:${rel}`], { cwd: root });
  return r.success ? r.stdout.toString() : null;
}

export function isDirty(absPath: string): boolean {
  const root = repoRootOf(absPath);
  if (!root) return false;
  const r = Bun.spawnSync(["git", "status", "--porcelain", "--", relative(root, absPath)], {
    cwd: root,
  });
  return r.success && r.stdout.toString().trim() !== "";
}
