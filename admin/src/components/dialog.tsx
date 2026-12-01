import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";

export interface ConfirmProps {
  open: boolean;
  title: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ComponentChildren;
}

/**
 * A modal confirm dialog with <dialog> and showModal(). The safe action (Cancel) has
 * focus first. Esc and Cancel close it. No light dismiss for destructive actions.
 */
export function ConfirmDialog(props: ConfirmProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!props.open && d.open) {
      d.close();
    }
  }, [props.open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => props.onClose()}
      onCancel={() => props.onClose()}
    >
      <div class="stack">
        <h2 id={titleId}>{props.title}</h2>
        {props.children}
        <div class="cluster">
          <button type="button" class="button" autofocus onClick={() => props.onClose()}>
            Cancel
          </button>
          <button
            type="button"
            class={props.danger ? "button danger" : "button primary"}
            onClick={() => props.onConfirm()}
          >
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
