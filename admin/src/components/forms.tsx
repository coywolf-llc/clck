import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";

export interface FieldProps {
  id: string;
  label: string;
  hint?: ComponentChildren;
  /**
   * A warning about the value that does not stop the form, below the input. It is part of the
   * field's description while it shows.
   */
  note?: string | null | undefined;
  error?: string | null | undefined;
  children: (aria: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid": "true" | "false";
  }) => ComponentChildren;
}

/**
 * A label above an input, a hint between them, and the error below. The error's ID is
 * in aria-describedby only while it shows.
 */
export function Field(props: FieldProps) {
  const hintId = props.hint ? `${props.id}-hint` : null;
  const noteId = props.note ? `${props.id}-note` : null;
  const errorId = props.error ? `${props.id}-error` : null;
  const described = [hintId, noteId, errorId].filter(Boolean).join(" ");
  return (
    <div class="field">
      <label for={props.id}>{props.label}</label>
      {props.hint ? (
        <div id={hintId ?? undefined} class="hint">
          {props.hint}
        </div>
      ) : null}
      {props.children({
        id: props.id,
        ...(described ? { "aria-describedby": described } : {}),
        "aria-invalid": props.error ? "true" : "false",
      })}
      {props.note ? (
        <p id={noteId ?? undefined} class="hint">
          <strong>Warning: </strong>
          {props.note}
        </p>
      ) : null}
      {props.error ? (
        <p id={errorId ?? undefined} class="error-text">
          <span class="visually-hidden">Error: </span>
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

export interface Problem {
  /** The ID of the field, or null for a problem that is not about one field. */
  field: string | null;
  message: string;
}

/**
 * "There is a problem" with a link to each field. It takes focus when it appears, and
 * the document title starts with "Error: ".
 */
export function ErrorSummary(props: { problems: Problem[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const key = props.problems.map((p) => `${p.field}:${p.message}`).join("|");
  useEffect(() => {
    if (props.problems.length === 0) return;
    ref.current?.focus();
    if (!document.title.startsWith("Error: ")) document.title = `Error: ${document.title}`;
    return () => {
      document.title = document.title.replace(/^Error: /, "");
    };
  }, [key]);
  if (props.problems.length === 0) return null;
  return (
    <div class="error-summary" ref={ref} tabIndex={-1}>
      <h2 id="error-summary-title">There is a problem</h2>
      <ul>
        {props.problems.map((p) => (
          <li key={`${p.field}:${p.message}`}>
            {p.field ? (
              <a
                href={`#${p.field}`}
                onClick={(e) => {
                  e.preventDefault();
                  document.getElementById(p.field as string)?.focus();
                }}
              >
                {p.message}
              </a>
            ) : (
              p.message
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Text inputs for codes and identifiers: no auto-correction or capitals. */
export const codeInputProps = {
  autocapitalize: "off",
  autocorrect: "off",
  spellcheck: false,
  enterkeyhint: "done",
} as const;
