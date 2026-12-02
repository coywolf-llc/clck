/**
 * Reads a value in the PHP `serialize()` format, as YOURLS stores some options (for example
 * `active_plugins`). Only plain values: null, booleans, numbers, strings, and arrays.
 * Objects and references are refused, so nothing in the text can make the reader build an
 * object. Lengths of strings are in bytes (UTF-8), as PHP writes them.
 *
 * Limits: the text, the depth, and the number of elements. Broken input gives null and
 * never throws. No runtime APIs.
 */

export type PhpValue = null | boolean | number | string | PhpArray;
/** A PHP array: its keys and values in order. */
export type PhpArray = { key: string | number; value: PhpValue }[];

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 8;
const MAX_ELEMENTS = 10_000;

const decoder = new TextDecoder("utf-8");

class Reader {
  pos = 0;
  elements = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /** The bytes up to (not including) `stop`, as text. Moves past `stop`. */
  until(stop: number): string | null {
    const end = this.bytes.indexOf(stop, this.pos);
    if (end === -1 || end - this.pos > 32) return null;
    const text = decoder.decode(this.bytes.subarray(this.pos, end));
    this.pos = end + 1;
    return text;
  }

  expect(ch: string): boolean {
    if (this.bytes[this.pos] !== ch.charCodeAt(0)) return false;
    this.pos += 1;
    return true;
  }
}

function readValue(r: Reader, depth: number): PhpValue | undefined {
  if (depth > MAX_DEPTH || ++r.elements > MAX_ELEMENTS) return undefined;
  const type = String.fromCharCode(r.bytes[r.pos] ?? 0);
  r.pos += 1;
  if (type === "N") return r.expect(";") ? null : undefined;
  if (!r.expect(":")) return undefined;
  switch (type) {
    case "b": {
      const v = r.until(59);
      return v === "0" ? false : v === "1" ? true : undefined;
    }
    case "i": {
      const v = r.until(59);
      return v !== null && /^-?\d{1,18}$/.test(v) ? Number(v) : undefined;
    }
    case "d": {
      const v = r.until(59);
      if (v === null || !/^-?(?:\d+\.?\d*(?:E[+-]?\d+)?|INF|NAN)$/i.test(v)) return undefined;
      return Number(v);
    }
    case "s": {
      const len = r.until(58);
      if (len === null || !/^\d{1,9}$/.test(len)) return undefined;
      const n = Number(len);
      if (!r.expect('"') || r.pos + n > r.bytes.length) return undefined;
      const text = decoder.decode(r.bytes.subarray(r.pos, r.pos + n));
      r.pos += n;
      return r.expect('"') && r.expect(";") ? text : undefined;
    }
    case "a": {
      const count = r.until(58);
      if (count === null || !/^\d{1,6}$/.test(count) || !r.expect("{")) return undefined;
      const out: PhpArray = [];
      for (let i = 0; i < Number(count); i++) {
        const key = readValue(r, depth + 1);
        if (typeof key !== "string" && typeof key !== "number") return undefined;
        const value = readValue(r, depth + 1);
        if (value === undefined) return undefined;
        out.push({ key, value });
      }
      return r.expect("}") ? out : undefined;
    }
    default:
      // O (object), C (custom object), r and R (references), and anything else.
      return undefined;
  }
}

/** The value of a PHP-serialized text, or undefined when it is not a plain value. */
export function unserialize(text: string): PhpValue | undefined {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_BYTES) return undefined;
  const r = new Reader(bytes);
  const value = readValue(r, 0);
  return value !== undefined && r.pos === bytes.length ? value : undefined;
}

/** The strings of a serialized PHP list, such as `active_plugins`. Null when it is not one. */
export function unserializeStrings(text: string): string[] | null {
  const value = unserialize(text);
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const { value: item } of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}
