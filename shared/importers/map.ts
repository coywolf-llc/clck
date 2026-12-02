import { buildDestination } from "../build-url.ts";
import {
  checkDestination,
  DESTINATION_MAX,
  fitText,
  LinkRuleError,
  NOTE_MAX,
  TITLE_MAX,
} from "../link-rules.ts";
import { normalizeUtmValue, UTM_FIELDS, UTM_VALUE_MAX, type Utm } from "../utm.ts";

/**
 * The destination and the title of an imported link, for every importer (YOURLS, Bitly, and
 * the generic CSV). Moved out of shared/importers/yourls/map.ts in Phase 5 with no change in
 * behavior. No database and no runtime API: the admin runs it in the browser's Web Worker,
 * and the CLI in Node.js.
 *
 * - `destination`: `http` and `https` only, with a host, at most 2,048 characters (the rules
 *   of every link). `utm_*` values move to the UTM fields when the redirect then sends the
 *   visitor to exactly the same URL.
 * - `title`: trimmed, and cut to 200 characters.
 * - `note` (the generic CSV): trimmed, and cut to 1,000 characters.
 */

export type DestinationReason = "empty" | "too_long" | "not_url" | "not_http" | "no_host";

export type MappedDestination =
  | { ok: true; destination: string; utm: Utm }
  | { ok: false; reason: DestinationReason; message: string };

const NO_UTM: Utm = {
  source: null,
  medium: null,
  campaign: null,
  term: null,
  content: null,
  extra: {},
};

export function emptyUtm(): Utm {
  return { ...NO_UTM, extra: {} };
}

/** The pairs of a query, as written. */
function rawPairs(search: string): { key: string; raw: string; value: string }[] {
  const text = search.startsWith("?") ? search.slice(1) : search;
  if (!text) return [];
  return text
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const eq = raw.indexOf("=");
      return eq === -1
        ? { key: raw, raw, value: "" }
        : { key: raw.slice(0, eq), raw, value: raw.slice(eq + 1) };
    });
}

/**
 * The UTM values of a destination move to the UTM fields only when the redirect then sends
 * the visitor to exactly the same URL: each of the five `utm_*` names once, a value that is
 * already lowercase, trimmed, and at most 200 characters, written the way CLCK writes it,
 * and in the place where CLCK adds it (at the end, in the order source, medium, campaign,
 * term, content). Else every pair stays in the destination, so the link does not change.
 */
function moveUtm(href: string): { destination: string; utm: Utm } {
  const url = new URL(href);
  const pairs = rawPairs(url.search);
  const utm = emptyUtm();
  const moved = new Set<string>();
  for (const field of UTM_FIELDS) {
    const name = `utm_${field}`;
    const found = pairs.filter((p) => p.key === name);
    if (found.length !== 1) continue;
    const raw = (found[0] as { value: string }).value;
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      continue;
    }
    if (normalizeUtmValue(value) !== value || value.length > UTM_VALUE_MAX) continue;
    if (encodeURIComponent(value) !== raw) continue;
    utm[field] = value;
    moved.add(name);
  }
  if (moved.size === 0) return { destination: href, utm };
  const rest = pairs.filter((p) => !moved.has(p.key)).map((p) => p.raw);
  url.search = rest.length > 0 ? `?${rest.join("&")}` : "";
  const destination = url.href;
  if (buildDestination(destination, "drop", utm, "") !== href) {
    return { destination: href, utm: emptyUtm() };
  }
  return { destination, utm };
}

/**
 * The destination of an imported link (a YOURLS `url`, a CSV `destination`, a Bitly
 * destination URL), trimmed, with the checks of shared/link-rules.ts.
 */
export function mapDestination(url: string | null): MappedDestination {
  const text = (url ?? "").trim();
  if (text === "") return { ok: false, reason: "empty", message: "The URL is empty." };
  let href: string;
  try {
    href = checkDestination(text);
  } catch (e) {
    if (!(e instanceof LinkRuleError)) throw e;
    let reason: DestinationReason = "not_url";
    if (text.length > DESTINATION_MAX) reason = "too_long";
    else {
      try {
        const parsed = new URL(text);
        reason =
          parsed.protocol === "http:" || parsed.protocol === "https:" ? "no_host" : "not_http";
      } catch {
        reason = "not_url";
      }
    }
    return { ok: false, reason, message: e.message };
  }
  return { ok: true, ...moveUtm(href) };
}

/** The title, trimmed and cut to 200 characters. `shortened` when it was longer. */
export function mapTitle(title: string | null): { title: string | null; shortened: boolean } {
  const text = (title ?? "").trim();
  if (text === "") return { title: null, shortened: false };
  const fitted = fitText(text, TITLE_MAX).trim();
  return { title: fitted || null, shortened: fitted.length < text.length };
}

/** The note, trimmed and cut to 1,000 characters. `shortened` when it was longer. */
export function mapNote(note: string | null): { note: string | null; shortened: boolean } {
  const text = (note ?? "").trim();
  if (text === "") return { note: null, shortened: false };
  const fitted = fitText(text, NOTE_MAX).trim();
  return { note: fitted || null, shortened: fitted.length < text.length };
}
