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
