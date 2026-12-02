import { SPLIT_BUCKETS } from "../../shared/targeting";
import { hmac, splitKey, utf8 } from "../auth/crypto";
import type { AppEnv } from "../env";
import { isBotClick } from "./bot";
import { type ClickRequest, readVisitor, type VisitorInput } from "./input";

/**
 * The A/B bucket of a visitor (docs/plan-phase-4.md, section 3, "A/B split", Q109): a whole
 * number from 0 to 9,999. The variants of a split take ranges of it by their weights
 * (`pickVariant()` in shared/targeting.ts).
 *
 * - With `UNIQUE_VISITORS=on`, for a person: the first 4 bytes of HMAC-SHA-256 over the UTC
 *   day number, today's salt (the salt of the uniques hash, `salts`), the IP address, the user
 *   agent, and the link ID, with a key derived from `ENCRYPTION_KEY` for this use only
 *   (`splitKey()`). The address comes from `readVisitor()` of src/clicks/input.ts, the one
 *   reader of the address header, and is used for this one HMAC in memory. It is never stored,
 *   logged, returned, or put in an error. A visitor keeps a variant for one UTC day, while the
 *   address and the browser stay the same.
 * - The salt (Phase 4 review, S6): `ENCRYPTION_KEY` never changes, so without the salt anyone
 *   with the key could compute the variant of any address and user agent for any day, forever,
 *   and compare it with the stored variants. The salt of a day is deleted after that day, as
 *   for the uniques hash (spec section 9), so after that the stored variants of the day cannot
 *   be tested against an address. The redirect lookup reads the salt in its one query
 *   (src/routes/redirect.ts), only for a link with targeting.
 * - With `UNIQUE_VISITORS=off`, for a bot, for a request without an address, and while the day
 *   has no salt yet (the first click of a day makes it, after its response): a random bucket for
 *   each request. No address is read. With `UNIQUE_VISITORS=off`, `readVisitor()` is not called
 *   at all.
 * - No cookie is set, and nothing about the visitor is stored. The click stores only the ID of
 *   the variant that the bucket picked (`s:<id>`).
 *
 * src/app.ts calls `splitBucket()` only when the split of a link decides: the link redirects
 * or shows its preview page, no targeting rule matched, and the request has a grant for a
 * link password. So no other request reads the address for it.
 */

/** What the bucket reads. Tests replace `readVisitor` with a spy. */
export const splitRuntime = { readVisitor };

/** A bucket from 32 bits: `n / 2^32` of the buckets, rounded down. */
export function bucketOf(n: number): number {
  return Math.floor(((n >>> 0) * SPLIT_BUCKETS) / 2 ** 32);
}

/**
 * The bucket of a visitor: HMAC-SHA-256 with `key` over the day, the salt of the day (hex), the
 * address, the user agent, and the link ID, each part after a 0 byte. The first 4 bytes of the
 * MAC pick the bucket.
 */
export async function visitorBucket(
  key: CryptoKey,
  day: number,
  salt: string,
  visitor: VisitorInput,
  linkId: number,
): Promise<number> {
  const data = [String(day), salt, visitor.ip, visitor.userAgent, String(linkId)].join("\u0000");
  const mac = await hmac(key, utf8(data));
  return bucketOf(new DataView(mac.buffer, mac.byteOffset, mac.byteLength).getUint32(0));
}

export interface SplitInput {
  linkId: number;
  /** The UTC day of the request (shared/day.ts). */
  day: number;
  /** Today's salt as hex, from the redirect lookup, or null while the day has none. */
  salt: string | null;
  /** `UNIQUE_VISITORS` is `on`. */
  uniqueVisitors: boolean;
  /** A random bucket, 0 to 9,999: the click source of src/clicks/record.ts, which tests replace. */
  random: () => number;
}

/** The A/B bucket of a request (see the comment at the top of this file). Never throws. */
export async function splitBucket(
  env: AppEnv,
  request: ClickRequest,
  input: SplitInput,
): Promise<number> {
  if (!input.uniqueVisitors || input.salt === null) return input.random();
  const isBot = isBotClick(request.headers.get("User-Agent"), request.headers);
  // Null for a bot, and when the request has no address: then the address is not read.
  const visitor = splitRuntime.readVisitor(request, { isBot }, true);
  if (!visitor) return input.random();
  try {
    return await visitorBucket(await splitKey(env), input.day, input.salt, visitor, input.linkId);
  } catch {
    // No ENCRYPTION_KEY: a random bucket. Never an error that could hold the address.
    return input.random();
  }
}
