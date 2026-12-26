// Decoration layers (comment highlights, the flash on blocks
// Claude just changed, ⌘F matches). Each layer is a DecorationSet replaced wholesale via
// transaction meta and mapped through edits in between.

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";

export const commentKey = new PluginKey<DecorationSet>("comments");
export const flashKey = new PluginKey<DecorationSet>("flash");
// Proposed changes: Claude's, and the user's own while they wait.
export const claudesKey = new PluginKey<DecorationSet>("claudes");
export const mineKey = new PluginKey<DecorationSet>("mine");
export const findKey = new PluginKey<DecorationSet>("find");

function layer(key: PluginKey<DecorationSet>): Plugin {
  return new Plugin({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        const meta = tr.getMeta(key) as DecorationSet | undefined;
        if (meta) return meta;
        return tr.docChanged ? set.map(tr.mapping, tr.doc) : set;
      },
    },
    props: {
      decorations(state) {
        return key.getState(state);
      },
    },
  });
}

/** In comment mode the text can't be changed, by any route but a change to the file. */
export const lockKey = new PluginKey<boolean>("lock");
const lock = new Plugin<boolean>({
  key: lockKey,
  state: {
    init: () => false,
    apply: (tr, locked) => (tr.getMeta(lockKey) as boolean | undefined) ?? locked,
  },
  filterTransaction: (tr, state) =>
    !tr.docChanged || Boolean(tr.getMeta("external")) || !lockKey.getState(state),
});

export const DecorationLayers = Extension.create({
  name: "decorationLayers",
  addProseMirrorPlugins() {
    return [layer(claudesKey), layer(mineKey), layer(commentKey), layer(flashKey), layer(findKey), lock];
  },
});
