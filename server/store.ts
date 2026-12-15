// The editor's local state (history, comments, Pangram scores, sync links)
// lives in lab/editor/data/, which is gitignored: it holds full document
// snapshots and comment text, which may be sensitive.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const EDITOR_DIR = join(import.meta.dir, "..");
// Repo-relative paths resolve against the MAIN checkout, even when the editor
// runs from a worktree: a worktree's copy of a doc is usually stale, and the
// doc you mean to edit is the one in the main checkout (Jesse edited a
// third-pass copy in a worktree on 2026-09-26 while the seventh pass lived in
// the main checkout). EDITOR_REPO_ROOT overrides this.
function mainCheckout(dir: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: dir,
  });
  const common = r.success ? r.stdout.toString().trim() : "";
  return basename(common) === ".git" ? dirname(common) : dir;
}
export const REPO_ROOT = process.env.EDITOR_REPO_ROOT ?? mainCheckout(process.cwd());
export const DATA_DIR = process.env.EDITOR_DATA_DIR ?? join(EDITOR_DIR, "data");
export const PORT = Number(process.env.EDITOR_PORT) || 3070;

export function readJSON<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJSON(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

export function sha1(text: string): string {
  return new Bun.CryptoHasher("sha1").update(text).digest("hex");
}

/** A stable, readable per-file key for the data folders. */
export function fileKey(absPath: string): string {
  const name = basename(absPath)
    .replace(/[^\w.-]+/g, "_")
    .slice(0, 40);
  return `${name}-${sha1(absPath).slice(0, 10)}`;
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}
