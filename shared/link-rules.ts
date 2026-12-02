import { normalizeSlug, SLUG_MAX_LENGTH, SLUG_PROBLEM_TEXT, slugProblem } from "./slug.ts";
import { normalizeUtm, type Utm, UtmError, type UtmInput } from "./utm.ts";

/**
 * The checks for one link: destination, slug, UTM values, title, and note. The links
 * service (admin, REST, YOURLS API), the importer in the browser, and the importer on the
 * command line use this one file, so a link is checked the same way on every path.
 *
 * Only the checks that need no database are here. The links service keeps the database
 * part: taken slugs, external keys, and the destination history.
 *
 * No runtime APIs and no parameter properties, so Node.js can load it with type stripping
 * (Q57). Imports in shared/ have the `.ts` extension for the same reason.
 */

export const DESTINATION_MAX = 2048;
export const TITLE_MAX = 200;
export const NOTE_MAX = 1000;

/** A link that breaks a rule. `code` and `field` are the same as in the API errors. */
export class LinkRuleError extends Error {
  readonly code: string;
  readonly field: string;
  constructor(code: string, message: string, field: string) {
    super(message);
    this.code = code;
    this.field = field;
  }
}

/**
 * The destination as it is stored: an absolute `http` or `https` URL with a host, at most
 * 2,048 characters. Throws LinkRuleError (`invalid_destination`) for anything else.
 */
export function checkDestination(destination: string): string {
  if (destination.length > DESTINATION_MAX) {
    throw new LinkRuleError(
      "invalid_destination",
      `The destination can have at most ${DESTINATION_MAX.toLocaleString("en-US")} characters.`,
      "destination",
    );
  }
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    throw new LinkRuleError(
      "invalid_destination",
      "The destination is not a valid URL.",
      "destination",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new LinkRuleError(
      "invalid_destination",
      "The destination must start with http:// or https://.",
      "destination",
    );
  }
  if (!url.hostname) {
    throw new LinkRuleError("invalid_destination", "The destination has no host.", "destination");
  }
  return url.href;
}

/** Throws LinkRuleError (`slug_reserved` or `slug_invalid`) unless the slug can be used. */
export function checkSlugRules(slug: string): void {
  const problem = slugProblem(slug);
  if (problem === "reserved") {
    throw new LinkRuleError("slug_reserved", SLUG_PROBLEM_TEXT.reserved, "slug");
  }
  if (problem) throw new LinkRuleError("slug_invalid", SLUG_PROBLEM_TEXT[problem], "slug");
}

/**
 * The slug of a channel link: `<main slug>-<suffix>` (Q74), for example `emdash-review-bs`.
 * It follows the slug rules like any slug: `channelSlugProblem()` checks it.
 */
export function channelSlug(mainSlug: string, suffix: string): string {
  return `${mainSlug}-${suffix}`;
}

/**
 * Why the slug of a channel link cannot be used, or null. The main slug passed the rules,
 * so only the length can fail, but every rule runs. The message names the channel.
 */
export function channelSlugProblem(slug: string, channel: string): LinkRuleError | null {
  const problem = slugProblem(slug);
  if (!problem) return null;
  if (problem === "too_long") {
    return new LinkRuleError(
      "slug_invalid",
      `The slug of the ${channel} channel link, ${slug.slice(0, 40)}…, would have more than ${SLUG_MAX_LENGTH} characters. Choose a shorter slug.`,
      "slug",
    );
  }
  return new LinkRuleError(
    problem === "reserved" ? "slug_reserved" : "slug_invalid",
    `The slug of the ${channel} channel link, ${slug}, cannot be used. ${SLUG_PROBLEM_TEXT[problem]}`,
    "slug",
  );
}

/**
 * The external key of a channel link: the key of the main link, ":", and the channel key
 * (the EmDash contract, spec section 11): `emdash:<siteId>:<postId>:<channel>`.
 */
export function channelExternalKey(mainKey: string, channel: string): string {
  return `${mainKey}:${channel}`;
}

/** The UTM values as they are stored. Throws LinkRuleError (`invalid_utm`). */
export function checkUtm(input: UtmInput | null | undefined): Utm {
  try {
    return normalizeUtm(input);
  } catch (e) {
    if (e instanceof UtmError) throw new LinkRuleError("invalid_utm", e.message, e.field);
    throw e;
  }
}

/** A trimmed text, or null when it is empty. Throws LinkRuleError when it is too long. */
function checkText(
  value: string | null | undefined,
  max: number,
  code: string,
  field: string,
  name: string,
): string | null {
  const text = (value ?? "").trim();
  if (text === "") return null;
  if (text.length > max) {
    throw new LinkRuleError(code, `The ${name} can have at most ${max} characters.`, field);
  }
  return text;
}

export function checkTitle(title: string | null | undefined): string | null {
  return checkText(title, TITLE_MAX, "invalid_title", "title", "title");
}

export function checkNote(note: string | null | undefined): string | null {
  return checkText(note, NOTE_MAX, "invalid_note", "note", "note");
}

/**
 * A text cut to at most `max` UTF-16 units, never in the middle of a pair. For values from
 * another system whose own limit is larger, such as a YOURLS title.
 */
export function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

/** The parts of a link that the rules check. */
export interface LinkFields {
  slug: string;
  destination: string;
  title?: string | null;
  note?: string | null;
  utm?: UtmInput | null;
}

/** A link that passed every rule, with its values as they are stored. */
export interface CheckedLink {
  /** Lowercase on a domain that is not case-sensitive. */
  slug: string;
  destination: string;
  title: string | null;
  note: string | null;
  utm: Utm;
}

export type LinkCheck =
  | { ok: true; link: CheckedLink }
  | { ok: false; code: string; field: string; message: string };

/**
 * Every rule for one link, in a fixed order: slug, destination, title, note, UTM. The first
 * rule that fails is the answer. Reserved paths are refused in any case (spec section 17).
 * The slug is not trimmed. The destination, title, and note are.
 */
export function checkLink(fields: LinkFields, caseSensitive: boolean): LinkCheck {
  try {
    // The slug is checked exactly as given: an imported keyword must not change.
    const slug = fields.slug;
    checkSlugRules(slug);
    const destination = checkDestination(fields.destination.trim());
    const title = checkTitle(fields.title);
    const note = checkNote(fields.note);
    const utm = checkUtm(fields.utm);
    return {
      ok: true,
      link: { slug: normalizeSlug(slug, caseSensitive), destination, title, note, utm },
    };
  } catch (e) {
    if (e instanceof LinkRuleError) {
      return { ok: false, code: e.code, field: e.field, message: e.message };
    }
    throw e;
  }
}
