// Local images: which srcs count as local files, where they resolve, and how
// pasted images are saved beside the doc (in a folder that ignores itself).
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetsDirFor,
  isLocalImageSrc,
  resolveAsset,
  saveAsset,
} from "../server/assets";
import { parseDocument, serializeDocument } from "../web/markdown/model";
import { editorSchema } from "../web/markdown/schema";

test("only paths on disk count as local images", () => {
  expect(isLocalImageSrc("notes.assets/chart.png")).toBe(true);
  expect(isLocalImageSrc("../img/a.png")).toBe(true);
  expect(isLocalImageSrc("/Users/me/a.png")).toBe(true);
  expect(isLocalImageSrc("https://example.org/a.png")).toBe(false);
  expect(isLocalImageSrc("data:image/png;base64,AAAA")).toBe(false);
  expect(isLocalImageSrc("//cdn.example.org/a.png")).toBe(false);
  expect(isLocalImageSrc("")).toBe(false);
});

test("srcs resolve relative to the doc, decoded, images only", () => {
  const doc = "/tmp/docs/post.md";
  expect(resolveAsset(doc, "post.assets/my%20shot.png")).toBe("/tmp/docs/post.assets/my shot.png");
  expect(resolveAsset(doc, "../a.JPG?v=2")).toBe("/tmp/a.JPG");
  expect(resolveAsset(doc, "notes.md")).toBeNull();
  expect(resolveAsset(doc, "drawing.svg")).toBeNull();
  expect(resolveAsset(doc, "https://example.org/a.png")).toBeNull();
});

test("saved images land in an ignored folder with unique names", () => {
  const dir = mkdtempSync(join(tmpdir(), "editor-assets-"));
  const doc = join(dir, "My Post.md");
  const png = new Uint8Array([137, 80, 78, 71]);
  const a = saveAsset(doc, "Screen Shot 1.png", png, "image/png");
  const b = saveAsset(doc, "Screen Shot 1.png", png, "image/png");
  expect(a).toBe("My%20Post.assets/screen-shot-1.png");
  expect(b).toBe("My%20Post.assets/screen-shot-1-2.png");
  expect(resolveAsset(doc, a)).toBe(join(assetsDirFor(doc), "screen-shot-1.png"));
  expect(readFileSync(join(assetsDirFor(doc), ".gitignore"), "utf8")).toContain("\n*\n");
  expect(readdirSync(assetsDirFor(doc)).sort()).toEqual([
    ".gitignore",
    "screen-shot-1-2.png",
    "screen-shot-1.png",
  ]);
  expect(() => saveAsset(doc, "x.svg", png, "image/svg+xml")).toThrow();
  expect(() => saveAsset(doc, "x.png", new Uint8Array(), "image/png")).toThrow();
});

test("an image paragraph round-trips byte for byte", () => {
  const md = "Intro.\n\n![How often mentors shortlisted](post.assets/chart.png)\n";
  const { doc, model } = parseDocument(md, editorSchema());
  expect(serializeDocument(doc, model)).toBe(md);
});
