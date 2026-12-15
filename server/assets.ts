// Local images in documents. Markdown can point at an image file next to the
// doc (`![](notes.assets/chart.png)`), which the browser can't load from disk,
// so the server serves it at GET /api/asset. Pasted or dropped images are
// saved into a `<doc name>.assets/` folder beside the doc (Typora's
// convention). That folder gets its own `.gitignore` of `*`, so screenshots
// stay out of git unless someone commits one on purpose with `git add -f`
// (this repo is shared with partner orgs; Jesse, 2026-10-01).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

export const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
};

// SVG is left out on purpose: served from this origin, an SVG opened directly
// in a tab could run script with the editor's access to local files.
const EXT_FOR_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

const GITIGNORE =
  "# Images pasted into the Kairos editor stay out of git by default.\n" +
  "# Commit one on purpose with `git add -f <file>`.\n*\n";

/** True for a src naming a file on disk, false for a URL (https:, data:, //host). */
export function isLocalImageSrc(src: string): boolean {
  return (
    !!src && !/^[a-z][a-z0-9+.-]*:/i.test(src) && !src.startsWith("//") && !src.startsWith("#")
  );
}

/** The image file a document's `src` points at, or null if it isn't a local image. */
export function resolveAsset(docPath: string, src: string): string | null {
  if (!isLocalImageSrc(src)) return null;
  let decoded = src.split(/[?#]/)[0];
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A literal % in the file name: use the src as written.
  }
  const file = resolve(dirname(docPath), decoded);
  return IMAGE_TYPES[extname(file).toLowerCase()] ? file : null;
}

export function assetsDirFor(docPath: string): string {
  return join(dirname(docPath), `${basename(docPath, extname(docPath))}.assets`);
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
}

/** Saves an image beside the doc and returns the src to write into the markdown. */
export function saveAsset(docPath: string, name: string, bytes: Uint8Array, type: string): string {
  const ext = EXT_FOR_TYPE[type];
  if (!ext) throw new Error(`Not a supported image type: ${type || "unknown"}`);
  if (bytes.byteLength === 0) throw new Error("The image is empty");
  if (bytes.byteLength > MAX_ASSET_BYTES) throw new Error("Images over 25 MB aren't supported");
  const dir = assetsDirFor(docPath);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, GITIGNORE);
  const stem = slug(basename(name, extname(name))) || "image";
  let file = join(dir, stem + ext);
  for (let i = 2; existsSync(file); i++) file = join(dir, `${stem}-${i}${ext}`);
  writeFileSync(file, bytes);
  return `${encodeURIComponent(basename(dir))}/${encodeURIComponent(basename(file))}`;
}

/** Local image srcs referenced by a markdown document, in order. */
export function localImageRefs(markdown: string): string[] {
  const out: string[] = [];
  for (const m of markdown.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (isLocalImageSrc(m[1])) out.push(m[1]);
  }
  return out;
}
