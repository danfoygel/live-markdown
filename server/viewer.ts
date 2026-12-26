// The viewer that goes into every companion file, bundled from web/viewer/ when
// the server starts. It shares the log format and the diff engine with the app.

import { join } from "node:path";

/** Raise when the viewer changes, so an older server doesn't put its own back. */
export const VIEWER_VERSION = 1;

const dir = join(import.meta.dir, "..", "web", "viewer");
const built = await Bun.build({
  entrypoints: [join(dir, "viewer.ts")],
  minify: true,
  target: "browser",
});
if (!built.success) throw new AggregateError(built.logs, "the companion file viewer didn't build");

// Neither may close or comment out the element it's in, or span lines
// (companion.ts, page). Lines inside a template literal can be joined with \n.
const oneLine = (js: string) => js.trim().replace(/\n/g, "\\n");
export const VIEWER_JS = oneLine(await built.outputs[0].text())
  .replace(/<\/(script)/gi, "<\\/$1")
  .replace(/<!--/g, "<\\!--");
export const VIEWER_CSS = (await Bun.file(join(dir, "viewer.css")).text())
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\s+/g, " ")
  .trim();
