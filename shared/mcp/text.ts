/**
 * Text from other people in tool results (docs/plan-phase-5.md, section 3, "Tools", Q146).
 *
 * Titles, notes, tags, destinations, referrer hosts, and campaign names come from users,
 * imports, and visitors. A tool result is JSON only, and:
 * - Every line on the wire has no control character, no bidirectional mark, no zero-width
 *   or other invisible character, no variation selector, and no U+2028 or U+2029: each is
 *   written as a `\u` escape after `JSON.stringify` (`escapeJsonText`). A client that parses
 *   the JSON gets the characters back in `structuredContent`. The text block is a JSON text
 *   inside a JSON string, escaped one time before it is put in, so a client that shows the
 *   text block shows the escapes, not the characters.
 * - A text field of a result is cut at 2,048 characters (the longest destination, so a stored
 *   URL is never cut), a key at 200, and an error message at 500. A result is cut at 256 KB,
 *   measured as it is written: the JSON with its escapes. A cut result has `"truncated": true`
 *   and the places of the cuts in `truncated_fields`. Only this file sets those two fields.
 * - The line of a result holds the result two times (`structuredContent`, and the same JSON
 *   as a text), so it is at most three times the result plus the envelope: under 1 MB.
 *
 * No runtime API.
 */

import { isObject, type JsonSchema } from "./check.ts";

/** The longest text of a result. The same as `DESTINATION_MAX` of shared/link-rules.ts. */
export const TEXT_FIELD_MAX = 2_048;
/** The longest key of an object of a result. */
export const KEY_MAX = 200;
/** The most bytes of a result: its JSON with the escapes, as `structuredContent` has it. */
export const RESULT_MAX_BYTES = 256 * 1024;
/** The most bytes of the line of a result: the limit of the script for a line that it reads. */
export const LINE_MAX_BYTES = 1024 * 1024;
/** The bytes of a line that are kept for what is around the result (the ID, `_meta`). */
export const LINE_ENVELOPE_BYTES = 64 * 1024;
export const MESSAGE_MAX = 500;
/** The most arrays that the cut to 256 KB makes shorter. Past it, the result is too large. */
export const FIT_PASSES = 100;
/** The most places that `truncated_fields` names. */
export const FIELDS_LISTED = 20;
/** Values deeper than this are dropped (null), so no walk of a result can be deep. */
export const DEPTH_MAX = 32;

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
 * - `\p{Default_Ignorable_Code_Point}`: every other character that is shown as nothing, such
 *   as the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the combining grapheme joiner
 *   (U+034F), and the Khmer inherent vowels (U+17B4, U+17B5).
 * - U+2800, the Braille blank: a visible-width character with no dots.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Variation_Selector}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu;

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

/**
 * Sets an own field, also for the key `__proto__` and the other names of `Object.prototype`.
 * Every other key is a plain assignment, which keeps the object fast to build and to stringify.
 */
function put(out: Record<string, unknown>, key: string, value: unknown): void {
  if (Object.hasOwn(Object.prototype, key)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = value;
  }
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
      if (sub && Object.hasOwn(value, key)) put(out, key, project(value[key], sub));
    }
    return out;
  }
  return value;
}

/** A key as a place shows it: short, and only letters, digits, `_`, and `-`. */
function shownKey(key: string): string {
  const clean = key.replace(/[^\w-]/g, "?");
  return clean.length > 40 ? `${clean.slice(0, 40)}...` : clean;
}

const PLACE_MAX = 200;
const child = (path: string, key: string) => (path === "" ? key : `${path}.${key}`);

/** The places of the cuts of one result: at most `FIELDS_LISTED` of them are kept. */
class Cuts {
  readonly places: string[] = [];
  any = false;
  add(place: string): void {
    this.any = true;
    const text = place.length > PLACE_MAX ? `${place.slice(0, PLACE_MAX)}...` : place;
    if (this.places.length < FIELDS_LISTED && !this.places.includes(text)) this.places.push(text);
  }
  /** A cut at the place of a walk: its keys and item numbers, from the outside in. */
  addAt(walk: readonly (string | number)[]): void {
    let path = "";
    for (const part of walk) {
      path = typeof part === "number" ? `${path}[${part}]` : child(path, shownKey(part));
    }
    this.add(path);
  }
}

/**
 * Every string cut at `TEXT_FIELD_MAX`, every key at `KEY_MAX`, and both without the secrets.
 * A value deeper than `DEPTH_MAX` becomes null. Each cut is added to `cuts` with its place.
 * `walk` holds the keys and item numbers of the way to the value; the text of a place is made
 * only for a cut, so a walk of a result with no cut makes no text.
 */
function cutStrings(
  value: unknown,
  clean: (text: string) => string,
  cuts: Cuts,
  walk: (string | number)[],
  depth: number,
): unknown {
  if (typeof value === "string") {
    const text = clean(value);
    const out = cutText(text, TEXT_FIELD_MAX);
    if (out.length < text.length) cuts.addAt(walk);
    return out;
  }
  if (!Array.isArray(value) && !isObject(value)) return value;
  if (depth >= DEPTH_MAX) {
    cuts.addAt(walk);
    return null;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      walk.push(i);
      out.push(cutStrings(value[i], clean, cuts, walk, depth + 1));
      walk.pop();
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value)) {
    const whole = clean(k);
    const key = cutText(whole, KEY_MAX);
    walk.push(key);
    if (key.length < whole.length) cuts.addAt(walk);
    put(out, key, cutStrings(value[k], clean, cuts, walk, depth + 1));
    walk.pop();
  }
  return out;
}

const encoder = new TextEncoder();
/** A text in which every character is one byte of JSON, as it is. */
const PLAIN = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;

/** The bytes of a string in the JSON of a result, with its quotes and its escapes. */
function stringBytes(text: string): number {
  if (PLAIN.test(text)) return text.length + 2;
  return encoder.encode(escapeJsonText(JSON.stringify(text))).length;
}

/** The UTF-8 bytes of a text. */
export const byteLength = (text: string) => encoder.encode(text).length;

/**
 * A list of a result that can lose items: one that is not inside another list. A list inside
 * a list is smaller than the outer one, so the cut never comes to it first: it goes with its
 * item, or it stays whole.
 */
interface Rec {
  array: unknown[];
  /** The bytes of each item. */
  items: number[];
  /**
   * The bytes of the whole list, with its brackets and commas. A list is cut one time only,
   * until the result fits or the list is empty, so this is not needed after its cut.
   */
  size: number;
  path: string;
}

/**
 * The bytes of the escaped JSON of a value, in one walk. Each list that is not inside another
 * list gets a `Rec` in `recs` (none when `recs` is null). The values are those of `cutStrings`:
 * no deeper than `DEPTH_MAX`.
 */
function measure(value: unknown, recs: Rec[] | null, path: string): number {
  if (typeof value === "string") return stringBytes(value);
  if (Array.isArray(value)) {
    const items: number[] = [];
    let size = 2;
    for (let i = 0; i < value.length; i++) {
      const n = measure(value[i], null, "");
      items.push(n);
      size += n + (i > 0 ? 1 : 0);
    }
    if (recs) recs.push({ array: value, items, size, path });
    return size;
  }
  if (isObject(value)) {
    let size = 2;
    let first = true;
    for (const [k, v] of Object.entries(value)) {
      // JSON.stringify leaves out a field that is undefined.
      if (v === undefined) continue;
      size += (first ? 0 : 1) + stringBytes(k) + 1;
      size += measure(v, recs, recs ? child(path, shownKey(k)) : "");
      first = false;
    }
    return size;
  }
  return value === undefined ? 4 : JSON.stringify(value).length;
}

/** Drops the last item of a list. Returns the bytes that the result lost. */
function dropLast(rec: Rec): number {
  rec.array.pop();
  const bytes = (rec.items.pop() ?? 0) + (rec.array.length > 0 ? 1 : 0);
  return bytes;
}

/** A result that is ready to send: the value, and its JSON with the escapes. */
export interface Shaped {
  ok: true;
  value: Record<string, unknown>;
  json: string;
}

/**
 * A result that does not fit. `fits` is the number of items of the page that fit, for a
 * tool with pages: asking for that many gives a whole page.
 */
export interface TooLarge {
  ok: false;
  fits?: number;
}

export interface ShapeOptions {
  /** Every text of the result goes through it: it takes the secrets out. */
  clean: (text: string) => string;
  /**
   * The key of the list of a tool with pages. Such a result is never cut to fit: a cursor of
   * a cut page would skip the items that were dropped.
   */
  page?: string;
}

/** The bytes that `truncated` and `truncated_fields` can need in a result. */
const MARK_BYTES = 64 + FIELDS_LISTED * (PLACE_MAX + 8);

/**
 * The structured content of a tool result: the fields of the output schema, each string cut
 * at 2,048 characters and without the secrets, and the whole at 256 KB of escaped JSON.
 * `truncated: true` and `truncated_fields` when something was cut.
 *
 * The cut to 256 KB drops items from the end of the largest list, then of the next largest,
 * for at most `FIT_PASSES` lists. It runs only for a result whose JSON does not fit. The bytes
 * of every list and of each of its items are then counted one time, in one walk, and the size
 * of the result is kept current while items are dropped: the work is linear in the size of the
 * answer, plus one look at each list for each pass.
 */
export function shapeResult(
  answer: unknown,
  schema: JsonSchema,
  options: ShapeOptions,
): Shaped | TooLarge {
  return shapeProjected(project(answer, schema), options);
}

/**
 * `shapeResult` for an answer that `project` already gave, so a caller that checks the types
 * of the projected answer first (the tool host) walks the schema one time only.
 *
 * The result is stringified and escaped one time, and the size checks use that one text. The
 * message of the result reuses it (`preEncoded`, `encodeMessage` of lines.ts): neither the
 * structured content nor its text block is stringified or escaped again.
 */
export function shapeProjected(projected: unknown, options: ShapeOptions): Shaped | TooLarge {
  if (!isObject(projected)) return { ok: false };
  // Only this function sets these two fields.
  delete projected.truncated;
  delete projected.truncated_fields;
  const cuts = new Cuts();
  const shaped = cutStrings(projected, options.clean, cuts, [], 0) as Record<string, unknown>;
  const max = RESULT_MAX_BYTES - MARK_BYTES;
  // Nearly every result fits: its one JSON text is the size check, and nothing is measured.
  let json = escapeJsonText(JSON.stringify(shaped));
  let bytes = byteLength(json);
  if (bytes > max) {
    const recs: Rec[] = [];
    let size = measure(shaped, recs, "");
    if (options.page !== undefined) {
      const page = recs.find((r) => r.array === shaped[options.page as string]);
      if (!page) return { ok: false };
      let used = size - page.size + 2;
      let fits = 0;
      for (const n of page.items) {
        used += n + (fits > 0 ? 1 : 0);
        if (used > max) break;
        fits++;
      }
      return { ok: false, fits };
    }
    let live = recs;
    for (let pass = 0; size > max; pass++) {
      if (pass >= FIT_PASSES) return { ok: false };
      live = live.filter((r) => r.array.length > 0);
      let largest: Rec | null = null;
      for (const r of live) if (!largest || r.size > largest.size) largest = r;
      if (!largest) return { ok: false };
      while (largest.array.length > 0 && size > max) size -= dropLast(largest);
      cuts.add(largest.path);
    }
  }
  if (cuts.any || bytes > max) {
    if (cuts.any) {
      shaped.truncated = true;
      shaped.truncated_fields = cuts.places;
    }
    json = escapeJsonText(JSON.stringify(shaped));
    bytes = byteLength(json);
  }
  if (bytes > RESULT_MAX_BYTES) return { ok: false };
  // The line has the JSON two times: as it is, and as a JSON string in the text block. `json`
  // has no control character and no lone surrogate (each is an escape in it), so its string
  // form only adds the two quotes and a backslash before each quote and backslash: one ASCII
  // byte for each character that it adds.
  const text = JSON.stringify(json);
  if (bytes + bytes + (text.length - json.length) > LINE_MAX_BYTES - LINE_ENVELOPE_BYTES) {
    return { ok: false };
  }
  encoded.set(shaped, { json, text });
  return { ok: true, value: shaped, json };
}

/** The two texts of a shaped result in a message: its JSON, and that JSON as a JSON string. */
export interface PreEncoded {
  /** The escaped JSON of the structured content, as `Shaped.json`. */
  json: string;
  /** `json` as a JSON string: the value of the text block on the wire. */
  text: string;
}

/** The texts of each shaped result, by its value. Kept only as long as the value. */
const encoded = new WeakMap<object, PreEncoded>();

/** The texts that `shapeProjected` made for a value it returned, or undefined. */
export function preEncoded(value: unknown): PreEncoded | undefined {
  return typeof value === "object" && value !== null ? encoded.get(value) : undefined;
}

/** A message of an error (of the API or of the script): without secrets, at most 500 characters. */
export function cleanMessage(text: string, clean: (text: string) => string): string {
  const out = clean(text);
  return out.length > MESSAGE_MAX ? `${cutText(out, MESSAGE_MAX - 3)}...` : out;
}
