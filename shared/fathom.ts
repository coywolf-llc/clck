/*
 * The Fathom settings of a domain (docs/plan-phase-4.md, section 3, "Fathom", Q118, Q121). The
 * Worker checks them when they are saved, and again before each call to the Fathom API; the
 * admin form uses the same rules.
 */

/**
 * A Fathom site ID: 1 to 32 ASCII letters and digits (the IDs in Fathom's docs, such as
 * `CDBUGS`, fit). Nothing else is accepted, so an ID can never change the path or the query of
 * a request (review finding 17). The client still encodes it.
 */
export const FATHOM_SITE_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;

/** True when `value` is a Fathom site ID that may be stored and sent. */
export function isFathomSiteId(value: unknown): value is string {
  return typeof value === "string" && FATHOM_SITE_ID_PATTERN.test(value);
}

/** The most characters of a Fathom event name (the conversion event of a domain, Q118). */
export const FATHOM_EVENT_MAX = 100;

/**
 * Why an event name (already trimmed) cannot be stored, or null when it can: 1 to 100
 * characters, and no control character.
 */
export function fathomEventProblem(value: string): string | null {
  if (value === "") return "Type the name of the event.";
  if ([...value].length > FATHOM_EVENT_MAX) {
    return `The event name can have at most ${FATHOM_EVENT_MAX} characters.`;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return "The event name has a control character.";
  return null;
}
