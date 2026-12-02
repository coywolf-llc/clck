/**
 * Text from other people in tool results (docs/plan-phase-5.md, section 3, "Tools", Q146).
 *
 * Titles, notes, tags, destinations, referrer hosts, and campaign names come from users,
 * imports, and visitors. A tool result is JSON only, and:
 * - Every line on the wire has no control character, no bidirectional mark, no zero-width
 *   or other invisible format character, no variation selector, and no U+2028 or U+2029: each
 *   is written as a `\u` escape after `JSON.stringify` (`escapeJsonText`). A client that
 *   parses the JSON gets the characters back in `structuredContent`. The text block is a JSON
 *   text inside a JSON string, escaped one time before it is put in, so a client that shows
 *   the text block shows the escapes, not the characters.
 * - A text field of a result is cut at 2,000 characters, a result at 256 KB, and an error
 *   message at 500 characters. A cut result has `"truncated": true`.
 *
 * No runtime API.
 */

import { isObject, type JsonSchema } from "./check.ts";

export const TEXT_FIELD_MAX = 2_000;
export const RESULT_MAX_BYTES = 256 * 1024;
export const MESSAGE_MAX = 500;

/**
 * The characters that are never on the wire as they are:
 * - `\p{Cc}`: control characters (C0, DEL, and C1). `JSON.stringify` escapes C0 only.
 * - `\p{Cf}`: format characters. They include the bidirectional marks (U+061C, U+200E,
 *   U+200F, U+202A to U+202E, U+2066 to U+2069), the zero-width characters (U+200B to U+200D,
 *   U+2060, U+FEFF), the soft hyphen, and the tag characters U+E0000 to U+E007F that can hide
 *   ASCII text.
 * - U+2028 and U+2029, the line and paragraph separators.
 * - The variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF, and the Mongolian ones),
 *   which can hide bytes.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Variation_Selector}\u2028\u2029]/gu;

function escapeUnits(ch: string): string {
  let out = "";
  for (let i = 0; i < ch.length; i++) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
  }
  return out;
}

/**
 * A JSON text with every hidden character as a `\u` escape. Such characters can be only in a
 * string of the JSON (`JSON.stringify` writes ASCII outside strings), where an escape is the
 * same value, so the result is the same JSON.
 */
export function escapeJsonText(json: string): string {
  return json.replace(HIDDEN, escapeUnits);
}

/** True when a text has a character that `escapeJsonText` escapes. */
export function hasHidden(text: string): boolean {
  return new RegExp(HIDDEN.source, "u").test(text);
}

/** A text cut at `max` UTF-16 units, without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/** The fields of the schema only: keys that the schema names, in objects and in arrays. */
export function project(value: unknown, schema: JsonSchema): unknown {
  if (Array.isArray(value)) {
    return isObject(schema.items)
      ? value.map((v) => project(v, schema.items as JsonSchema))
      : value;
  }
  if (isObject(value) && isObject(schema.properties)) {
    const props = schema.properties as Record<string, JsonSchema>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(props)) {
      const sub = props[key];
      if (sub && Object.hasOwn(value, key)) out[key] = project(value[key], sub);
    }
    return out;
  }
  return value;
}

/** Every string cut at `max`, and the secrets replaced. Returns whether something was cut. */
function cutStrings(
  value: unknown,
  max: number,
  clean: (text: string) => string,
): { value: unknown; cut: boolean } {
  if (typeof value === "string") {
    const text = clean(value);
    const out = cutText(text, max);
    return { value: out, cut: out.length < text.length };
  }
  if (Array.isArray(value)) {
    let cut = false;
    const out = value.map((v) => {
      const r = cutStrings(v, max, clean);
      cut ||= r.cut;
      return r.value;
    });
    return { value: out, cut };
  }
  if (isObject(value)) {
    let cut = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = cutStrings(v, max, clean);
      cut ||= r.cut;
      out[k] = r.value;
    }
    return { value: out, cut };
  }
  return { value, cut: false };
}

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/** Every array of a value with its holder, the longest (in bytes of JSON) first. */
function arrays(value: unknown, out: unknown[][] = []): unknown[][] {
  if (Array.isArray(value)) {
    if (value.length > 0) out.push(value);
    for (const v of value) arrays(v, out);
  } else if (isObject(value)) {
    for (const v of Object.values(value)) arrays(v, out);
  }
  return out;
}

/**
 * Drops items from the end of the longest arrays until the value fits in `max` bytes of
 * JSON. Returns null when it cannot fit (no array is left to cut).
 */
function fitBytes(value: Record<string, unknown>, max: number): Record<string, unknown> | null {
  let size = bytes(value);
  while (size > max) {
    const all = arrays(value);
    if (all.length === 0) return null;
    let longest = all[0] as unknown[];
    let longestBytes = bytes(longest);
    for (const a of all.slice(1)) {
      const b = bytes(a);
      if (b > longestBytes) {
        longest = a;
        longestBytes = b;
      }
    }
    // Remove items from its end: each item and its comma.
    while (longest.length > 0 && size > max) {
      size -= bytes(longest.pop()) + (longest.length > 0 ? 1 : 0);
    }
    size = bytes(value);
  }
  return value;
}

/**
 * The structured content of a tool result: the fields of the output schema, each string cut
 * at 2,000 characters and without the secrets, and the whole at 256 KB. `truncated: true`
 * when something was cut. Null when the answer does not fit even without its arrays.
 */
export function shapeResult(
  answer: unknown,
  schema: JsonSchema,
  clean: (text: string) => string,
): Record<string, unknown> | null {
  const projected = project(answer, schema);
  if (!isObject(projected)) return null;
  const { value, cut } = cutStrings(projected, TEXT_FIELD_MAX, clean);
  const shaped = value as Record<string, unknown>;
  const before = bytes(shaped);
  const fitted = fitBytes(shaped, RESULT_MAX_BYTES - 32);
  if (!fitted) return null;
  if (cut || bytes(fitted) < before) fitted.truncated = true;
  return fitted;
}

/** A message of an error (of the API or of the script): without secrets, at most 500 characters. */
export function cleanMessage(text: string, clean: (text: string) => string): string {
  const out = clean(text);
  return out.length > MESSAGE_MAX ? `${cutText(out, MESSAGE_MAX - 3)}...` : out;
}
