// The user's yes to keeping a doc's full history in its companion file. It's
// given here, even when Claude asked in chat: what it starts recording ends up
// in git. Versions from before the yes are a question of their own.

import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Companion } from "../../shared/types";

export function KeepHistoryDialog(props: {
  companion: Companion;
  /** `versions` is whether to add the earlier ones */
  onKeep: (versions: boolean) => void;
  onCancel: () => void;
}) {
  const { versions, file } = props.companion;
  const name = file.split("/").pop();
  const [step, setStep] = useState<"warning" | "versions">("warning");
  const box = useRef<HTMLDivElement>(null);
  // Focus goes to the dialog, not a button, so a stray Enter answers nothing.
  useEffect(() => box.current?.focus(), [step]);
  const count = versions === 1 ? "1 earlier version" : `${versions} earlier versions`;

  const ask = (title: string, text: ReactNode, buttons: ReactNode) => (
    <div className="overlay" onMouseDown={props.onCancel}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={box}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") props.onCancel();
        }}
      >
        <h2>{title}</h2>
        {text}
        <div className="dialog-actions">
          <button className="btn ghost" onClick={props.onCancel}>
            Cancel
          </button>
          {buttons}
        </div>
      </div>
    </div>
  );

  if (step === "versions")
    return ask(
      `Add ${count} too?`,
      <p>
        {versions === 1 ? "It was" : "They were"} saved on this computer before now, and may hold text
        you've since deleted. Added to <b>{name}</b>, {versions === 1 ? "it goes" : "they go"} into git
        with it.
      </p>,
      <>
        <button className="btn" onClick={() => props.onKeep(true)}>
          Add {versions === 1 ? "it" : "them"}
        </button>
        <button className="btn" onClick={() => props.onKeep(false)}>
          Start from now
        </button>
      </>,
    );
  return ask(
    "Keep the full history of this file?",
    <>
      <p>
        <b>{name}</b> will record every comment and edit from now on, to be committed to git with the
        file.
      </p>
      <p>
        <b>
          That includes text you type and then delete, such as a pasted password or a harsh first
          draft. Removing it later means rewriting git history.
        </b>
      </p>
    </>,
    <button className="btn" onClick={() => (versions ? setStep("versions") : props.onKeep(false))}>
      Keep full history
    </button>,
  );
}
