/**
 * YOURLS sequential keywords (Q54). YOURLS makes a keyword from a number (`next_id`) in
 * base 36 or 62 (`YOURLS_URL_CONVERT`). A keyword that YOURLS gave out and that was deleted
 * there must not point to a new place in CLCK. So the import stores `next_id` and the
 * character set for the domain, and a new CLCK slug whose YOURLS number is below `next_id`
 * is refused when it is not a link (Task 12 adds the check to the links service).
 *
 * The rule, read in the YOURLS source (`includes/functions.php`, `yourls_int2string()`,
 * `yourls_string2int()`, `yourls_get_shorturl_charset()`): the digits are
 * `0-9a-z` (36), or `0-9a-zA-Z` (62 and 64), most significant digit first, with no leading
 * zero. Every other value of `YOURLS_URL_CONVERT` means 36.
 */

export type YourlsConvert = 36 | 62;

export const CHARSET_36 = "0123456789abcdefghijklmnopqrstuvwxyz";
export const CHARSET_62 = `${CHARSET_36}ABCDEFGHIJKLMNOPQRSTUVWXYZ`;

/** A keyword longer than this is not a number that YOURLS gave out. */
const MAX_DIGITS = 100;

export function yourlsCharset(convert: YourlsConvert): string {
  return convert === 62 ? CHARSET_62 : CHARSET_36;
}

/** The number of a keyword (`yourls_string2int`), or null when a character is not a digit. */
export function keywordToNumber(keyword: string, convert: YourlsConvert): bigint | null {
  if (keyword === "" || keyword.length > MAX_DIGITS) return null;
  const chars = yourlsCharset(convert);
  const base = BigInt(chars.length);
  let n = 0n;
  for (const ch of keyword) {
    const digit = chars.indexOf(ch);
    if (digit === -1) return null;
    n = n * base + BigInt(digit);
  }
  return n;
}

/** The keyword of a number (`yourls_int2string`). */
export function numberToKeyword(n: bigint, convert: YourlsConvert): string {
  if (n < 0n) throw new RangeError("A YOURLS number is not negative.");
  const chars = yourlsCharset(convert);
  const base = BigInt(chars.length);
  let out = "";
  let rest = n;
  do {
    out = (chars[Number(rest % base)] as string) + out;
    rest /= base;
  } while (rest > 0n);
  return out;
}

/** `next_id` from `yourls_options`, or null when it is not a whole number. */
export function parseNextId(value: string | null | undefined): bigint | null {
  const text = (value ?? "").trim();
  if (!/^\d{1,30}$/.test(text)) return null;
  return BigInt(text);
}

/**
 * True when YOURLS could have given out this slug: its number is below `next_id`, and it is
 * written as YOURLS writes that number. On a domain that is not case-sensitive, a slug is
 * stored in lowercase and stands for every case of it. The lowercase form has the smallest
 * number of them, so it is the one that is checked.
 */
export function isSequentialKeyword(
  slug: string,
  nextId: bigint,
  convert: YourlsConvert,
  caseSensitive: boolean,
): boolean {
  const keyword = caseSensitive ? slug : slug.toLowerCase();
  const n = keywordToNumber(keyword, convert);
  if (n === null || n >= nextId) return false;
  return numberToKeyword(n, convert) === keyword;
}

/**
 * The numbers below `next_id` that are not a keyword of the dump: keywords that YOURLS
 * gave out and that are no longer links. They stay reserved.
 */
export function reservedWithoutLink(
  nextId: bigint,
  keywords: Iterable<string>,
  convert: YourlsConvert,
): bigint {
  const used = new Set<bigint>();
  for (const keyword of keywords) {
    const n = keywordToNumber(keyword, convert);
    if (n !== null && n < nextId && numberToKeyword(n, convert) === keyword) used.add(n);
  }
  return nextId - BigInt(used.size);
}
