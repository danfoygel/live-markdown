// Decoration layers (Pangram tints, comment highlights, the flash on blocks
// Claude just changed, ⌘F matches). Each layer is a DecorationSet replaced wholesale via
// transaction meta and mapped through edits in between.

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";

export const pangramKey = new PluginKey<DecorationSet>("pangram");
export const commentKey = new PluginKey<DecorationSet>("comments");
export const flashKey = new PluginKey<DecorationSet>("flash");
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

export const DecorationLayers = Extension.create({
  name: "decorationLayers",
  addProseMirrorPlugins() {
    return [layer(pangramKey), layer(commentKey), layer(flashKey), layer(findKey)];
  },
});
