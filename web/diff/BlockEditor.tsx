// One block of the diff, being edited in place (see editor/blockEdit.ts). It
// holds a copy of the block in its own small TipTap editor. Enter (⌘↵ in a
// code block), Esc, or clicking away finishes, and so does leaving the diff
// view, so typed text is never dropped.

import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { baseExtensions } from "../markdown/schema";

export type BlockEditorHandle = {
  /** The selection as offsets into the block's content; the whole block when nothing is selected */
  range(): { from: number; to: number };
  finish(): void;
};

function nodesOf(ed: Editor): PMNode[] {
  const out: PMNode[] = [];
  ed.state.doc.forEach((n) => out.push(n));
  return out;
}

export const BlockEditor = forwardRef<
  BlockEditorHandle,
  { node: PMNode; caret: number; onDone: (nodes: PMNode[]) => void }
>(function BlockEditor(props, ref) {
  const done = useRef(false);
  const editorRef = useRef<Editor | null>(null);
  const onDone = useRef(props.onDone);
  onDone.current = props.onDone;
  const finish = (ed: Editor | null) => {
    if (!ed || done.current) return;
    done.current = true;
    onDone.current(nodesOf(ed));
  };
  const editor = useEditor({
    extensions: baseExtensions(),
    content: { type: "doc", content: [props.node.toJSON()] },
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: "doc block-edit", spellcheck: "true" },
      handleKeyDown(view, e) {
        const inCode = view.state.selection.$from.parent.type.spec.code === true;
        const mod = e.metaKey || e.ctrlKey;
        if (e.key === "Escape" || (e.key === "Enter" && (mod || (!e.shiftKey && !inCode)))) {
          e.preventDefault();
          finish(editorRef.current);
          return true;
        }
        return false;
      },
    },
    onBlur: ({ editor: ed }) => finish(ed),
  });
  editorRef.current = editor;

  useEffect(() => {
    if (!editor) return;
    const size = editor.state.doc.content.size;
    const at = Math.max(1, Math.min(1 + props.caret, size - 1));
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
    editor.view.focus();
    // Leaving the diff view (or the row going away) finishes the edit.
    return () => finish(editor);
  }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps

  useImperativeHandle(ref, () => ({
    range() {
      const ed = editorRef.current;
      if (!ed) return { from: 0, to: 0 };
      const { from, to } = ed.state.selection;
      if (from === to) return { from: 0, to: ed.state.doc.firstChild?.content.size ?? 0 };
      return { from: from - 1, to: to - 1 };
    },
    finish: () => finish(editorRef.current),
  }));

  return <EditorContent editor={editor} />;
});
