import { normalizeUtmValue, UTM_VALUE_MAX } from "./utm.ts";

/**
 * The rules for a channel of a domain (docs/plan-phase-3.md, Q71). A channel is a place
 * where a link is shared, for example Bluesky. A channel link gets the channel's
 * `utm_source` and `utm_medium`, and its slug is `<main slug>-<suffix>`. The key never
 * changes: it is part of the EmDash external keys (`<key>:<channel key>`).
 *
 * The Worker and the admin form use this one file. No runtime APIs and no parameter
 * properties, so Node.js can load it with type stripping (Q57).
 */

export const CHANNEL_KEY_MAX = 30;
export const CHANNEL_SUFFIX_MAX = 10;
export const CHANNEL_NAME_MAX = 80;
/** The most channels of one domain. The code checks it. */
export const CHANNELS_MAX = 20;
/** The most channels in one request for links (Task 3). */
export const CHANNELS_PER_REQUEST_MAX = 10;
/** The largest `position`. */
export const CHANNEL_POSITION_MAX = 1000;

/** a-z, 0-9, and "-", 1 to 30 characters, no "-" at the start or the end. */
const KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
/** a-z and 0-9, 1 to 10 characters. */
const SUFFIX_PATTERN = /^[a-z0-9]{1,10}$/;

/** A channel as it is stored. */
export interface Channel {
  key: string;
  name: string;
  source: string;
  medium: string | null;
  suffix: string;
  position: number;
}

/** A channel as a form or a request gives it. */
export interface ChannelFields {
  key: string;
  name: string;
  source: string;
  medium?: string | null | undefined;
  suffix: string;
  position?: number | null | undefined;
}

export type ChannelCheck =
  | { ok: true; channel: Channel }
  | { ok: false; code: string; field: string; message: string };

export const CHANNEL_TEXT = {
  key: `A key has 1 to ${CHANNEL_KEY_MAX} lowercase letters, digits, and hyphens (-). It cannot start or end with a hyphen.`,
  suffix: `A slug ending has 1 to ${CHANNEL_SUFFIX_MAX} lowercase letters and digits.`,
  name: `Type a name of at most ${CHANNEL_NAME_MAX} characters.`,
  source: `Type a utm_source of at most ${UTM_VALUE_MAX} characters.`,
  medium: `utm_medium can have at most ${UTM_VALUE_MAX} characters.`,
  position: `The position is a whole number from 0 to ${CHANNEL_POSITION_MAX}.`,
} as const;

/** True when the text is a valid channel key. */
export function isChannelKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/**
 * Every rule for one channel, in a fixed order: key, name, source, medium, suffix,
 * position. The first rule that fails is the answer. The key and the suffix are checked
 * exactly as given (no case change), so a key is never changed without a word. Source
 * and medium follow the UTM rules: trimmed and lowercase.
 */
export function checkChannel(fields: ChannelFields): ChannelCheck {
  const fail = (field: keyof typeof CHANNEL_TEXT, code: string) =>
    ({ ok: false, code, field, message: CHANNEL_TEXT[field] }) as const;
  if (typeof fields.key !== "string" || !isChannelKey(fields.key)) {
    return fail("key", "invalid_channel_key");
  }
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (name === "" || name.length > CHANNEL_NAME_MAX) return fail("name", "invalid_channel_name");
  const source = typeof fields.source === "string" ? normalizeUtmValue(fields.source) : null;
  if (source === null || source.length > UTM_VALUE_MAX) {
    return fail("source", "invalid_channel_source");
  }
  if (fields.medium !== undefined && fields.medium !== null && typeof fields.medium !== "string") {
    return fail("medium", "invalid_channel_medium");
  }
  const medium = normalizeUtmValue(fields.medium);
  if (medium !== null && medium.length > UTM_VALUE_MAX) {
    return fail("medium", "invalid_channel_medium");
  }
  if (typeof fields.suffix !== "string" || !SUFFIX_PATTERN.test(fields.suffix)) {
    return fail("suffix", "invalid_channel_suffix");
  }
  const position = fields.position ?? 0;
  if (!Number.isInteger(position) || position < 0 || position > CHANNEL_POSITION_MAX) {
    return fail("position", "invalid_channel_position");
  }
  return {
    ok: true,
    channel: { key: fields.key, name, source, medium, suffix: fields.suffix, position },
  };
}

/**
 * The six suggested channels of `Create.dc.html`. "Add suggested channels" adds the ones
 * that a domain does not have. A migration never adds them (Q71).
 */
export const SUGGESTED_CHANNELS: readonly Omit<Channel, "position">[] = [
  { key: "bluesky", name: "Bluesky", source: "bluesky", medium: "social", suffix: "bs" },
  { key: "mastodon", name: "Mastodon", source: "mastodon", medium: "social", suffix: "ma" },
  { key: "newsletter", name: "Newsletter", source: "newsletter", medium: "email", suffix: "nl" },
  { key: "linkedin", name: "LinkedIn", source: "linkedin", medium: "social", suffix: "li" },
  { key: "threads", name: "Threads", source: "threads", medium: "social", suffix: "th" },
  { key: "print", name: "Print / QR", source: "print", medium: "qr", suffix: "qr" },
];
