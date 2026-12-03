import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";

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

export interface TypedConfirmProps {
  open: boolean;
  title: string;
  /** The text that the owner must type, for example a hostname or a rule name. */
  expected: string;
  confirmLabel: string;
  onConfirm: (typed: string) => void;
  onClose: () => void;
  children?: ComponentChildren;
}

/**
 * A confirm dialog for destructive changes: the owner types a name before the change.
 * The server checks the typed text too. Cancel has focus first; no light dismiss. The
 * confirm button is off (`aria-disabled`, so it stays in the Tab order) until the typed text
 * is the name; selected before that, it says what to type, and the focus goes to the field,
 * so a screen reader reads the field with its error (the button alone would say nothing).
 */
export function TypedConfirmDialog(props: TypedConfirmProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Goes up with each refused try, so the focus moves after the error is on the page.
  const [refused, setRefused] = useState(0);
  useEffect(() => {
    if (refused > 0) input.current?.focus();
  }, [refused]);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) {
      setTyped("");
      setError(null);
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!props.open && d.open) {
      d.close();
    }
  }, [props.open]);
  const submit = (e: Event) => {
    e.preventDefault();
    if (typed.trim() !== props.expected) {
      setError(`Type ${props.expected} exactly.`);
      setRefused((n) => n + 1);
      return;
    }
    props.onConfirm(typed.trim());
  };
  const errorId = `${inputId}-error`;
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => props.onClose()}
      onCancel={() => props.onClose()}
    >
      <form class="stack" onSubmit={submit} noValidate>
        <h2 id={titleId}>{props.title}</h2>
        {props.children}
        <div class="field">
          <label for={inputId}>
            To confirm, type <strong>{props.expected}</strong>
          </label>
          <input
            id={inputId}
            ref={input}
            class="input"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            value={typed}
            aria-invalid={error ? "true" : "false"}
            {...(error ? { "aria-describedby": errorId } : {})}
            onInput={(e) => {
              setTyped((e.currentTarget as HTMLInputElement).value);
              setError(null);
            }}
          />
          {error ? (
            <p id={errorId} class="error-text">
              <span class="visually-hidden">Error: </span>
              {error}
            </p>
          ) : null}
        </div>
        <div class="cluster">
          <button type="button" class="button" autofocus onClick={() => props.onClose()}>
            Cancel
          </button>
          <button
            type="submit"
            class="button danger"
            aria-disabled={typed.trim() === props.expected ? undefined : "true"}
          >
            {props.confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export interface FormDialogProps {
  open: boolean;
  title: string;
  submitLabel: string;
  busy?: boolean;
  onSubmit: () => void;
  onClose: () => void;
  children?: ComponentChildren;
}

/**
 * A modal dialog with a form of its own, for a small task next to a page form ("Save as
 * template", "Add channel"). The first field with `autofocus` has focus first. Esc and
 * Cancel close it. No light dismiss, so typed text is not lost by a stray click.
 */
export function FormDialog(props: FormDialogProps) {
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
      <form
        class="stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!props.busy) props.onSubmit();
        }}
      >
        <h2 id={titleId}>{props.title}</h2>
        {props.open ? props.children : null}
        <div class="cluster">
          <button
            type="submit"
            class="button primary"
            aria-disabled={props.busy ? "true" : undefined}
          >
            {props.submitLabel}
          </button>
          <button type="button" class="button" onClick={() => props.onClose()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}
