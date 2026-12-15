// The text a diff compares the open file against (GET /api/version): a local
// version (`snap:<id>`), a commit (`git:<hash>|<path>`, `head`), or, for
// comparisons, another markdown file (`file:<path>`), a section of one
// (`file:<path>#<heading>`) or another section of the open file
// (`section:<heading>`). The files `file:` refs name go through the same path
// rules and markdown-only check as every other route.

import { existsSync, readFileSync, statSync } from "node:fs";
import { parseOtherRef, sectionProblem, sliceSection } from "../web/markdown/sections";
import { resolvePath } from "./files";
import { showAt } from "./git";
import * as history from "./history";

export type VersionResult =
  | { text: string; /** the other file, for file: refs */ source?: string }
  | { error: string; status: number };

function readMarkdown(absPath: string): string | null {
  try {
    return existsSync(absPath) && statSync(absPath).isFile() ? readFileSync(absPath, "utf8") : null;
  } catch {
    return null;
  }
}

/** `path` is the open file, already resolved. */
export function versionText(path: string, ref: string): VersionResult {
  const other = parseOtherRef(ref);
  if (other) {
    const source = other.kind === "file" ? resolvePath(other.path) : path;
    if (!source) return { error: "not a markdown path", status: 400 };
    const text = readMarkdown(source);
    if (text === null) return { error: "file not found", status: 404 };
    const heading = other.heading;
    if (heading === null) return { text, source };
    const s = sliceSection(text, heading);
    // 400, not 409, for a name two headings share: the web client treats 409 as a save conflict.
    if (!s.ok)
      return {
        error: sectionProblem(heading, s.reason),
        status: s.reason === "missing" ? 404 : 400,
      };
    return other.kind === "file" ? { text: s.text, source } : { text: s.text };
  }
  let text: string | null = null;
  if (ref.startsWith("snap:")) text = history.snapshotText(path, ref.slice(5));
  else if (ref.startsWith("git:")) {
    const [hash, rel] = ref.slice(4).split("|");
    text = showAt(path, hash, rel || undefined);
  } else if (ref === "head") text = showAt(path, "HEAD");
  return text === null ? { error: "version not found", status: 404 } : { text };
}
