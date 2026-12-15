// Images in the editor. Markdown keeps the path as written (usually relative
// to the doc, e.g. `notes.assets/chart.png`); the browser loads local paths
// through the server's /api/asset route. Pasted or dropped image files are
// uploaded there and saved beside the doc (server/assets.ts).

import type { EditorView } from "@tiptap/pm/view";
import { TextSelection } from "@tiptap/pm/state";

/** True for a src naming a file on disk, false for a URL (https:, data:, //host). */
export function isLocalImageSrc(src: string): boolean {
  return (
    !!src && !/^[a-z][a-z0-9+.-]*:/i.test(src) && !src.startsWith("//") && !src.startsWith("#")
  );
}

export function imageSrcResolver(docPath: string): (src: string) => string {
  return (src) =>
    isLocalImageSrc(src)
      ? `/api/asset?doc=${encodeURIComponent(docPath)}&src=${encodeURIComponent(src)}`
      : src;
}

export function imageFiles(data: DataTransfer | null): File[] {
  return [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));
}

async function upload(docPath: string, file: File): Promise<string> {
  // A screenshot pasted from the clipboard is always called "image.png".
  const name = file.name && file.name !== "image.png" ? file.name : `pasted-${Date.now()}.png`;
  const res = await fetch(
    `/api/asset?doc=${encodeURIComponent(docPath)}&name=${encodeURIComponent(name)}`,
    { method: "POST", headers: { "content-type": file.type }, body: file },
  );
  const data = (await res.json().catch(() => ({}))) as { src?: string; error?: string };
  if (!res.ok || !data.src) throw new Error(data.error ?? `Upload failed (${res.status})`);
  return data.src;
}

/**
 * Uploads the images and inserts each as its own paragraph at `pos` (or the
 * selection): in place of an empty paragraph, otherwise after the current one.
 */
export async function insertImages(
  view: EditorView,
  docPath: string,
  files: File[],
  pos?: number,
): Promise<void> {
  const srcs: string[] = [];
  for (const f of files) srcs.push(await upload(docPath, f));
  const { schema } = view.state;
  let tr = view.state.tr;
  if (pos !== undefined) tr = tr.setSelection(TextSelection.near(tr.doc.resolve(pos)));
  for (const src of srcs) {
    const para = schema.nodes.paragraph.create(null, schema.nodes.image.create({ src, alt: "" }));
    const { $from } = tr.selection;
    if (!$from.parent.isTextblock) {
      tr = tr.replaceSelectionWith(para, false);
      continue;
    }
    const empty = $from.parent.content.size === 0;
    const at = empty ? $from.before() : $from.after();
    tr = empty ? tr.replaceWith(at, $from.after(), para) : tr.insert(at, para);
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(at + para.nodeSize)));
  }
  view.dispatch(tr.scrollIntoView());
}
