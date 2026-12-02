import { readSearchResponse, type SearchAnswer } from "../../shared/safe-browsing";
import { type OutboundRuntime, sendOutbound } from "../outbound/fetch";

/**
 * The Safe Browsing client (docs/plan-phase-4.md, section 3, "Safe Browsing", Q114): Google Safe
 * Browsing v5 `hashes.search`, with hash prefixes only. The URL of a link never leaves the
 * Worker: the request has the 4-byte prefixes of the SHA-256 hashes of its host and path
 * expressions (shared/safe-browsing.ts), and nothing else of it.
 *
 * - `GET https://safebrowsing.googleapis.com/v5/hashes:search?hashPrefixes=…`, through
 *   `sendOutbound()` (src/outbound/fetch.ts): its fixed headers with the Workers address as the
 *   client, no header of the request that started it, and a time limit.
 * - The key goes in the header `X-Goog-Api-Key`, never in the URL. Google's reference shows the
 *   key in the query (`?key=`) only. Google's APIs take this header in general, but it was not
 *   checked with a real key: when it is refused, the check has the code `auth`, and no link is
 *   marked as checked.
 * - The key is never logged, returned, or put in an error. A failure is a fixed code.
 */

/** The method of Safe Browsing v5 that takes hash prefixes. */
export const SAFE_BROWSING_URL = "https://safebrowsing.googleapis.com/v5/hashes:search";

/**
 * The most prefixes in one request. The API takes up to 1,000, but they travel in the URL of a
 * `GET`, about 20 characters each. 250 keep the URL near 5 KB, well under the length that web
 * servers refuse (`414`). More prefixes are more requests.
 */
export const PREFIXES_PER_REQUEST = 250;

/** The most bytes of an answer that are read. An answer has 32 bytes and a few for each match. */
export const ANSWER_MAX_BYTES = 256 * 1024;

/**
 * Why a search has no answer, as the step code of the checks run:
 * - `auth`: the service refused the key (`400`, `401`, `403`), or the key cannot be sent.
 * - `rate`: the service answered `429`.
 * - `limit`: the invocation has no requests to other hosts left.
 * - `error`: no answer (DNS, connection, the time limit), another status, or a body that
 *   cannot be read, also a cut one.
 */
export type SearchFailure = "auth" | "rate" | "limit" | "error";

/**
 * The answer of a search, with `cacheMs`: how long a match of it may be shown as a warning
 * (Google's `cache_duration`, `SearchResponse` of shared/safe-browsing.ts).
 */
export type SearchResult =
  | { ok: true; answer: SearchAnswer; cacheMs: number }
  | {
      ok: false;
      code: SearchFailure;
      /** True when nothing was sent: the sender refused the request (the key, or the list). */
      refused?: true;
    };

/** The URL of one search: only the prefixes, as URL-safe base64 (no escape needed). */
export function searchUrl(prefixes: readonly string[]): string {
  return `${SAFE_BROWSING_URL}?${prefixes.map((p) => `hashPrefixes=${p}`).join("&")}`;
}

/**
 * One `hashes.search` request for at most `PREFIXES_PER_REQUEST` prefixes. Never throws, never
 * logs. An empty list sends nothing and has no match.
 */
export async function searchHashes(
  prefixes: readonly string[],
  key: string,
  runtime: OutboundRuntime,
  timeoutMs: number,
): Promise<SearchResult> {
  if (prefixes.length === 0) return { ok: true, answer: new Map(), cacheMs: 0 };
  if (prefixes.length > PREFIXES_PER_REQUEST) return { ok: false, code: "error", refused: true };
  const answer = await sendOutbound(
    {
      kind: "safe_browsing",
      url: searchUrl(prefixes),
      timeoutMs,
      maxBodyBytes: ANSWER_MAX_BYTES,
      key,
    },
    runtime,
  );
  if (!answer.ok) {
    if (answer.code === "limit") return { ok: false, code: "limit" };
    // A key that is not visible ASCII is never sent (`blocked`): the key is not valid.
    if (answer.code === "blocked") return { ok: false, code: "auth", refused: true };
    return { ok: false, code: "error" };
  }
  if (answer.status === 400 || answer.status === 401 || answer.status === 403) {
    return { ok: false, code: "auth" };
  }
  if (answer.status === 429) return { ok: false, code: "rate" };
  if (answer.status !== 200) return { ok: false, code: "error" };
  const read = readSearchResponse(answer.body ?? new Uint8Array());
  return read === null
    ? { ok: false, code: "error" }
    : { ok: true, answer: read.answer, cacheMs: read.cacheMs };
}
