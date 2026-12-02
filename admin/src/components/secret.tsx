import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { CopyButton } from "./copy";

/**
 * A secret that shows one time: an API token, a webhook signing secret, an invite link.
 *
 * The value is in a plain read-only field with a label, so a screen reader reads it only
 * when the user moves to the field. It is never in a live region (`role="status"`,
 * `aria-live`): a live region is read aloud on its own, to everyone who can hear the
 * computer. The one live region here says only that the secret is shown (`announce`). It is
 * empty when it is added to the page and gets its text after that, so the text is announced.
 */
export function SecretNote(props: {
  /** The ID of the field. */
  id: string;
  /** The label of the field, for example "New API token". It has no secret. */
  label: string;
  value: string;
  /** What a screen reader says when the note shows. It has no secret. */
  announce: string;
  copyLabel: string;
  onDone: () => void;
  /**
   * Moves the focus to the note when it shows, for a note that appears far from the control
   * that made it. The focus goes to the note (a group with `announce` as its name), never to the
   * field: a screen reader reads a focused field aloud, value and all. The field is the next
   * stop of the Tab key.
   */
  focusOnShow?: boolean;
  /** The text of the note, above the field. */
  children: ComponentChildren;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.focusOnShow && props.value) box.current?.focus();
  }, [props.value, props.focusOnShow]);
  const [said, setSaid] = useState("");
  // Each new value empties the live region and fills it again a moment later, so a second
  // secret is announced too. The note is moved into view.
  useEffect(() => {
    // With the focus on the note, its name says it: the live region would say it two times.
    const announce = props.value && !props.focusOnShow ? props.announce : "";
    setSaid("");
    const timer = setTimeout(() => setSaid(announce), 50);
    box.current?.scrollIntoView?.({ block: "nearest" });
    return () => clearTimeout(timer);
  }, [props.value, props.announce]);
  return (
    <div
      class="note ok stack-sm"
      ref={box}
      {...(props.focusOnShow ? { tabIndex: -1, role: "group", "aria-label": props.announce } : {})}
    >
      <p role="status" class="visually-hidden">
        {said}
      </p>
      {props.children}
      <div class="field">
        <label for={props.id}>{props.label}</label>
        <input
          id={props.id}
          class="input secret-field"
          type="text"
          readOnly
          value={props.value}
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
        />
      </div>
      <div class="cluster">
        <CopyButton text={props.value} label={props.copyLabel} />
        <button type="button" class="button" onClick={props.onDone}>
          Done
        </button>
      </div>
    </div>
  );
}
