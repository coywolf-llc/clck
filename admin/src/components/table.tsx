import type { ComponentChildren } from "preact";

/**
 * The box that a wide table scrolls in at phone width. Safari does not put a scroll box in
 * the Tab order by itself, so a keyboard user could not scroll it. The box is a named
 * region (a `section` with a name) with `tabindex="0"`: Tab reaches it, the arrow keys scroll it, and the global
 * `:focus-visible` outline shows where the focus is. `label` is the name of the table.
 */
export function TableWrap(props: {
  label: string;
  id?: string;
  hidden?: boolean;
  /** The table reads again: its rows may still change (`aria-busy`). */
  busy?: boolean;
  children: ComponentChildren;
}) {
  return (
    <section
      class="table-wrap"
      aria-label={props.label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box needs keyboard focus (WCAG 2.1.1).
      tabIndex={0}
      id={props.id}
      hidden={props.hidden}
      aria-busy={props.busy ? "true" : undefined}
    >
      {props.children}
    </section>
  );
}
