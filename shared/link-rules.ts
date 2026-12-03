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
/** The characters of a tag. */
export const TAG_MAX = 40;
/** The tags of a link. */
export const TAGS_MAX = 20;
/**
 * The tags that one bulk tag change of the admin adds, and that it removes (each list). The
 * rows of a change grow with the links times the tags: 100 links and 5 + 5 tags are at most
 * 3,000 `link_tags` rows.
 */
export const BULK_TAGS_MAX = 5;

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
 * 2,048 characters, with no user name and no password (`https://user:pass@host/`). Throws
 * LinkRuleError (`invalid_destination`) for anything else.
 *
 * A user name in a destination hides its real host from a person who reads it
 * (`https://bank.example@evil.example/`), browsers warn about it or drop it, and the link
 * health check refuses it (shared/check-url.ts). So no link, targeting rule, A/B variant, bio
 * item, or imported link gets one (Phase 4 review, K2). A link that was stored before this rule
 * keeps its destination and still redirects.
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
  if (url.username !== "" || url.password !== "") {
    throw new LinkRuleError(
      "invalid_destination",
      "The destination cannot have a user name or a password before the host (the part that ends with @).",
      "destination",
    );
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
 * The tags of a link as they are stored: trimmed, lowercase, with no empty tag and no tag two
 * times, in the order given. Throws LinkRuleError (`invalid_tag`) for a tag over 40
 * characters or with other characters than letters, digits, spaces, `-`, `_`, and `.`. The
 * links service and the importers use this one rule. The count (at most 20) is checked by the
 * caller, before (the request schemas) or after (`checkTagList`).
 */
export function normalizeTagList(tags: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of tags) {
    const tag = t.trim().toLowerCase();
    if (tag === "") continue;
    if (tag.length > TAG_MAX || !/^[a-z0-9][a-z0-9 _.-]*$/.test(tag)) {
      throw new LinkRuleError(
        "invalid_tag",
        `"${t}" is not a valid tag. Use letters, digits, spaces, "-", "_", and ".".`,
        "tags",
      );
    }
    out.add(tag);
  }
  return [...out];
}

/** `normalizeTagList`, and at most 20 tags after it. For the importers. */
export function checkTagList(tags: readonly string[]): string[] {
  const out = normalizeTagList(tags);
  if (out.length > TAGS_MAX) {
    throw new LinkRuleError("invalid_tag", `A link can have at most ${TAGS_MAX} tags.`, "tags");
  }
  return out;
}

/* The redirect rules of a link (docs/plan-phase-4.md, section 2 and 3). */

/** The most clicks that `max_clicks` can name. */
export const MAX_CLICKS_LIMIT = 1_000_000_000;

/** An expiry must be at least this far after the save. */
export const EXPIRY_MIN_AHEAD_MS = 60_000;

/**
 * An ISO 8601 time with a time zone (`Z` or `+02:00`), as the API takes `expires_at`. A
 * time without a zone would depend on the clock of the client, so it is refused.
 */
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * The time of an ISO text with a time zone in UTC milliseconds, or NaN. Every part must be in
 * its range: the parser of the runtime takes February 31 and 24:00, and moves them to another
 * day.
 */
export function isoTimeMs(text: string): number {
  const m = ISO_TIME.exec(text);
  if (!m) return Number.NaN;
  const [y, mo, d, h, mi, sec, oh, om] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  const days = new Date(Date.UTC(y ?? 0, mo ?? 0, 0)).getUTCDate();
  const fits =
    (y ?? 0) >= 1970 &&
    (mo ?? 0) >= 1 &&
    (mo ?? 0) <= 12 &&
    (d ?? 0) >= 1 &&
    (d ?? 0) <= days &&
    (h ?? 0) <= 23 &&
    (mi ?? 0) <= 59 &&
    (sec ?? 0) <= 59 &&
    (oh ?? 0) <= 23 &&
    (om ?? 0) <= 59;
  return fits ? Date.parse(text) : Number.NaN;
}

/**
 * The expiry of a link as it is stored (UTC milliseconds), or null for none. The value is an
 * ISO time with a time zone, at least 1 minute after `now`. Throws LinkRuleError
 * (`invalid_expiry`).
 */
export function checkExpiresAt(value: string | null | undefined, now: number): number | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  const ms = isoTimeMs(text);
  if (!Number.isSafeInteger(ms)) {
    throw new LinkRuleError(
      "invalid_expiry",
      "The expiry is a date and time with a time zone, for example 2027-01-31T23:59:00Z.",
      "expires_at",
    );
  }
  if (ms < now + EXPIRY_MIN_AHEAD_MS) {
    throw new LinkRuleError(
      "invalid_expiry",
      "The expiry must be at least 1 minute in the future.",
      "expires_at",
    );
  }
  return ms;
}

/**
 * The click limit of a link, or null for none: a whole number from 1 to 1,000,000,000.
 * Throws LinkRuleError (`invalid_max_clicks`).
 */
export function checkMaxClicks(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CLICKS_LIMIT) {
    throw new LinkRuleError(
      "invalid_max_clicks",
      `The click limit is a whole number from 1 to ${MAX_CLICKS_LIMIT.toLocaleString("en-US")}.`,
      "max_clicks",
    );
  }
  return value;
}

/**
 * The length rules of a password: an account password (src/auth/password.ts) and a link
 * password (Q102) have the same rules, and the admin forms check them with this file too.
 */
export const PASSWORD_MIN = 12;

/**
 * The checks of one link password in a UTC day that may end without the right password. Then
 * the password form refuses checks until 00:00 UTC (`PASSWORD_DAY_MAX` in src/db/links.ts has
 * the reasons). It is here so that the admin names the same number as the Worker uses.
 */
export const LINK_PASSWORD_DAY_MAX = 100;
export const PASSWORD_MAX = 256;

/** Why a password cannot be used, or null. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN) {
    return `Use at least ${PASSWORD_MIN} characters.`;
  }
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  return null;
}

/**
 * A new link password, unchanged (it is hashed, never stored), or null to remove the
 * password. Throws LinkRuleError (`invalid_password`). The message never has the password.
 */
export function checkLinkPassword(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const problem = passwordProblem(value);
  if (problem) throw new LinkRuleError("invalid_password", `Link password: ${problem}`, "password");
  return value;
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
