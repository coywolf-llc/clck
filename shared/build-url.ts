import { type Utm, utmParams } from "./utm.ts";

export type QueryMode = "pass" | "drop";

interface RawPair {
  key: string;
  raw: string;
}

/** Query pairs as written (still encoded), with the decoded key for comparison. */
function rawPairs(search: string): RawPair[] {
  const text = search.startsWith("?") ? search.slice(1) : search;
  if (!text) return [];
  return text
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const eq = raw.indexOf("=");
      const encodedKey = eq === -1 ? raw : raw.slice(0, eq);
      let key = encodedKey;
      try {
        key = decodeURIComponent(encodedKey.replace(/\+/g, " "));
      } catch {
        // keep the encoded key
      }
      return { key, raw };
    });
}

/**
 * The final URL of a redirect (spec section 8, step 5).
 * - Starts with the destination. Its own query pairs stay as written.
 * - With query mode `pass`, adds the incoming query pairs whose names the destination
 *   does not already have.
 * - Adds the link's UTM values. They win over every other pair with the same name.
 *   These names are compared without case, so `UTM_SOURCE` from a visitor is dropped too.
 * The destination is returned unchanged when nothing is added.
 */
export function buildDestination(
  destination: string,
  queryMode: QueryMode,
  utm: Utm,
  incomingSearch: string,
): string {
  const add = utmParams(utm);
  const incoming = queryMode === "pass" ? rawPairs(incomingSearch) : [];
  if (add.length === 0 && incoming.length === 0) return destination;

  const url = new URL(destination);
  const utmKeys = new Set(add.map(([k]) => k.toLowerCase()));
  const isUtm = (p: RawPair) => utmKeys.has(p.key.toLowerCase());
  const own = rawPairs(url.search).filter((p) => !isUtm(p));
  const ownKeys = new Set(own.map((p) => p.key));
  const passed = incoming.filter((p) => !isUtm(p) && !ownKeys.has(p.key));
  const parts = [
    ...own.map((p) => p.raw),
    ...passed.map((p) => p.raw),
    ...add.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`),
  ];
  url.search = parts.length > 0 ? `?${parts.join("&")}` : "";
  return url.href;
}

/* Path passthrough (docs/plan-phase-4.md, section 3, step 5, Q107). */

/** The longest final URL of a redirect. A longer one gets the not-found behavior. */
export const FINAL_URL_MAX = 8192;

/**
 * A control character (the Unicode category Cc): C0 (U+0000 to U+001F), DEL (U+007F), and C1
 * (U+0080 to U+009F).
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** A value that was encoded two times: `%2e`, `%2f`, or `%5c` after one decoding. */
const ENCODED_AGAIN = /%2e|%2f|%5c/i;

/**
 * True when decoded text has a character or a segment that a server can read as a step out
 * of the destination's path:
 *
 * - a control character (`..%00` is `..` for a server that ends a name at a NUL), or a
 *   backslash, or `%2e`, `%2f`, or `%5c`;
 * - a segment that is empty (other than the last one), `.`, `..`, or only dots and spaces
 *   (Windows drops the dots and spaces at the end of a name, so `...` and `.. ` can be `..`).
 *   Each segment is cut at its first `;` before this test: Tomcat and other servlet containers
 *   read the rest of a segment as path parameters, so `..;x` is `..` for them.
 */
function hasStepOut(text: string): boolean {
  if (CONTROL_CHARACTER.test(text) || text.includes("\\") || ENCODED_AGAIN.test(text)) return true;
  const segments = text.split("/");
  for (let i = 0; i < segments.length; i++) {
    const s = (segments[i] as string).split(";", 1)[0] as string;
    if (s === "") {
      if (i < segments.length - 1) return true;
      continue;
    }
    if (/^[\s.]+$/u.test(s)) return true;
  }
  return false;
}

/**
 * Why the rest of a request path cannot be passed on, or null. The rest is the text after
 * the `/` that ends the slug segment, still encoded as it was sent: `clck/issues` for
 * `/gh/clck/issues`. It is decoded one time, for this check only. A rest is refused when:
 *
 * - it has `%2f` or `%5c` (an encoded `/` or `\`), in any case;
 * - the decoding fails;
 * - the decoded text has a step out of the path (`hasStepOut()`): a control character, a
 *   backslash, a segment that is `.`, `..`, only dots and spaces, or empty other than the last
 *   one (`a//b`, and `/evil.example/x` from a request for `/gh//evil.example/x`), each segment
 *   cut at its first `;`, or still has `%2e`, `%2f`, or `%5c` (a value encoded two times);
 * - the NFKC form of the decoded text has one (Phase 4 review, D1). A server that normalizes
 *   Unicode reads `．．` (U+FF0E), `‥` (U+2025), and `／` (U+FF0F) as `..`, `..`, and `/`.
 */
export function restProblem(rest: string): "encoded_slash" | "decode" | "segment" | null {
  if (/%2f|%5c/i.test(rest)) return "encoded_slash";
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return "decode";
  }
  if (hasStepOut(decoded)) return "segment";
  const folded = decoded.normalize("NFKC");
  if (folded !== decoded && hasStepOut(folded)) return "segment";
  return null;
}

/**
 * The destination with the rest of the path at the end of its path, or null when the rest
 * is refused (`restProblem()`). The rest is added as it was sent (still encoded):
 * `https://github.com/coywolf` and `clck/issues` give `https://github.com/coywolf/clck/issues`.
 * The destination's query and fragment stay. Only `url.pathname` is set, so the rest can never
 * change the host, and the origin is compared after the change too. An empty rest gives the
 * destination as it is.
 */
export function joinRest(destination: string, rest: string): string | null {
  if (rest === "") return destination;
  if (restProblem(rest) !== null) return null;
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    return null;
  }
  const origin = url.origin;
  const base = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  url.pathname = `${base}${rest}`;
  if (url.origin !== origin) return null;
  return url.href;
}

/**
 * The final URL of a redirect with path passthrough: the rest joined to the destination
 * (`joinRest()`), then the query mode and the link's UTM values (`buildDestination()`). Null
 * for a rest that is refused and for a final URL of more than `FINAL_URL_MAX` characters:
 * the redirect then has the not-found behavior. Without path passthrough, pass `""` as the
 * rest: a rest is ignored, as before Phase 4.
 */
export function finalUrl(
  destination: string,
  queryMode: QueryMode,
  utm: Utm,
  incomingSearch: string,
  rest: string,
): string | null {
  const joined = joinRest(destination, rest);
  if (joined === null) return null;
  const url = buildDestination(joined, queryMode, utm, incomingSearch);
  return url.length > FINAL_URL_MAX ? null : url;
}
