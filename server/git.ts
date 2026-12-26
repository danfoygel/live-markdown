// Git history for one file (following renames).

import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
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
      "--format=%x1e%H%x00%h%x00%s%x00%cr%x00%an%x00%cI",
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
      const [hash, short, subject, when, author, at] = header.split("\0");
      const path = rest.map((l) => l.trim()).find(Boolean) ?? rel;
      return { hash, short, subject, when, author, at: new Date(at).toISOString(), path };
    });
}

const indexFiles = new Map<string, string>();

/**
 * Changes whenever git's index is written, which staging, committing, pulling
 * and switching branches all do: while it's the same, so are git's renames.
 */
export function indexStamp(absPath: string): number {
  const root = repoRootOf(absPath);
  if (!root) return 0;
  let file = indexFiles.get(root);
  if (!file) {
    const r = Bun.spawnSync(["git", "rev-parse", "--git-path", "index"], { cwd: root });
    if (!r.success) return 0;
    file = resolve(root, r.stdout.toString().trim());
    indexFiles.set(root, file);
  }
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The paths a file had in its repo before git saw it renamed, newest first:
 * a rename staged but not committed, then those in its history. A plain move
 * git hasn't been told about isn't one of them.
 */
export function earlierPaths(absPath: string): string[] {
  const root = repoRootOf(absPath);
  if (!root) return [];
  const renames = (args: string[]): { from: string; to: string }[] => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root });
    if (!r.success) return [];
    // -z: a status, the old path and the new one, each ending in NUL.
    const f = r.stdout.toString().split("\0");
    const out = [];
    for (let i = 0; i + 2 < f.length; i += 3) out.push({ from: f[i + 1], to: f[i + 2] });
    return out;
  };
  const only = ["-M", "--diff-filter=R", "--name-status", "-z"];
  const rel = relative(root, absPath);
  const staged = renames(["diff", "--cached", ...only]).find((x) => x.to === rel)?.from;
  const past = renames(["log", "--follow", ...only, "--format=", "--", staged ?? rel]);
  return [...(staged ? [staged] : []), ...past.map((x) => x.from)];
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

/** The commit checked out in the file's repo, or null before the first one. */
export function headCommit(absPath: string): string | null {
  const root = repoRootOf(absPath);
  if (!root) return null;
  const r = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", "HEAD"], { cwd: root });
  return r.success ? r.stdout.toString().trim() : null;
}
