import { hmac, utf8 } from "../auth/crypto";
import { type ClickInput, type ClickRequest, readVisitor } from "./input";

/**
 * The uniques hash (spec sections 8 and 9, plan Q37). Computed in memory only.
 *
 * - The daily key is HMAC-SHA-256 of the day's salt, with a key derived from
 *   `ENCRYPTION_KEY`. So the database alone (with the salt) is not enough to test an
 *   address against a hash.
 * - `visitor_hash` is the first 8 bytes of HMAC-SHA-256 with the daily key over
 *   IP address, 0x00, user agent (512 characters at most), 0x00, link ID.
 *
 * Uniques are counted for one link and one day, so 8 bytes are enough.
 */

export const VISITOR_HASH_BYTES = 8;

/** The daily key from the salt of a day. Made one time for each isolate and day. */
export async function dailyKey(base: CryptoKey, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const raw = (await hmac(base, salt)) as Uint8Array<ArrayBuffer>;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/**
 * The hash of a click, or null (unique visitors off, a bot click, or no address).
 *
 * The IP address is read here, used for the hash, and dropped: it is never stored, logged,
 * returned, or put in an error.
 */
export async function visitorHash(
  key: CryptoKey,
  request: ClickRequest,
  click: Pick<ClickInput, "isBot">,
  uniqueVisitors: boolean,
  linkId: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const visitor = readVisitor(request, click, uniqueVisitors);
  if (!visitor) return null;
  const parts = [utf8(visitor.ip), utf8(visitor.userAgent), utf8(String(linkId))];
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + parts.length - 1);
  let at = 0;
  for (const [i, part] of parts.entries()) {
    if (i > 0) data[at++] = 0;
    data.set(part, at);
    at += part.length;
  }
  const mac = await hmac(key, data);
  return mac.slice(0, VISITOR_HASH_BYTES);
}
