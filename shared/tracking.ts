import { publicHostProblem } from "./public-host.ts";

/**
 * "Share to CLCK" (docs/spec.md section 12): the tracking parameters that the share screen
 * removes from a shared link, how it finds the link in what an app shared, and the sites of
 * the user ("Your sites"). The admin uses these functions, and test/node/tracking.test.ts tests
 * them. No runtime APIs, no lookbehind (Safari before 16.4 cannot parse one), and no parameter
 * properties, so Node.js can load this file with type stripping (Q57).
 */

/**
 * Names of tracking parameters, in lowercase. A parameter is compared without case. Only names
 * that track a click or a visitor and never change what a page shows: never `ref`, `tag`,
 * `source`, `id`, or `trk`, which many sites need.
 */
export const TRACKING_NAMES: readonly string[] = [
  // Ads and social networks.
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "gad_source",
  "gad_campaignid",
  "msclkid",
  "twclid",
  "ttclid",
  "li_fat_id",
  "igshid",
  "igsh",
  "mibextid",
  "yclid",
  "rdt_cid",
  "sccid",
  "epik",
  "ref_src",
  "ref_url",
  // Google Analytics cross-domain linker and Google's search result marker.
  "_ga",
  "_gl",
  "srsltid",
  // Email and marketing tools.
  "mc_cid",
  "mc_eid",
  "_hsenc",
  "_hsmi",
  "__hssc",
  "__hstc",
  "__hsfp",
  "hsctatracking",
  "mkt_tok",
  "ml_subscriber",
  "ml_subscriber_hash",
  "ck_subscriber_id",
  "_bhlid",
  "_kx",
  "vero_conv",
  "vero_id",
  "oly_anon_id",
  "oly_enc_id",
  "rb_clickid",
  "s_cid",
  "wickedid",
  "_openstat",
  // Matomo (Piwik) campaign names of before `mtm_`.
  "pk_campaign",
  "pk_cpn",
  "pk_kwd",
  "pk_keyword",
  "pk_source",
  "pk_medium",
  "pk_content",
];

/** Every name that starts with one of these, in lowercase: UTM, Matomo, and Google Ads. */
export const TRACKING_PREFIXES: readonly string[] = ["utm_", "mtm_", "hsa_"];

/**
 * Names that track only on some sites: a site and its subdomains, and on X only the address of
 * a post. On other sites the same name can be a real parameter.
 */
const SITE_RULES: readonly { hosts: readonly string[]; names: readonly string[]; path?: RegExp }[] =
  [
    { hosts: ["youtube.com", "youtu.be", "spotify.com"], names: ["si"] },
    { hosts: ["x.com", "twitter.com"], names: ["s", "t"], path: /\/status\// },
    { hosts: ["threads.net", "threads.com"], names: ["xmt"] },
  ];

const NAMES = new Set(TRACKING_NAMES);

/** True when `host` is `site` or one of its subdomains. Both are lowercase. */
export function hostIsOrUnder(host: string, site: string): boolean {
  return host === site || host.endsWith(`.${site}`);
}

/** The names that track only on the site of `url`. */
function siteNames(url: URL): Set<string> {
  const host = url.hostname.toLowerCase();
  const names = new Set<string>();
  for (const rule of SITE_RULES) {
    if (!rule.hosts.some((h) => hostIsOrUnder(host, h))) continue;
    if (rule.path && !rule.path.test(url.pathname)) continue;
    for (const n of rule.names) names.add(n);
  }
  return names;
}

/** True when the lowercase name is a tracking parameter on every site. */
export function isTrackingName(name: string): boolean {
  const lower = name.toLowerCase();
  return NAMES.has(lower) || TRACKING_PREFIXES.some((p) => lower.startsWith(p));
}

/** The decoded name of a query pair as written (`a%5Fb=1` gives `a_b`). */
function pairName(raw: string): string {
  const eq = raw.indexOf("=");
  const encoded = eq === -1 ? raw : raw.slice(0, eq);
  try {
    return decodeURIComponent(encoded.replace(/\+/g, " "));
  } catch {
    return encoded;
  }
}

export interface Stripped {
  /** The URL without the tracking parameters. The same string when none was there. */
  url: string;
  /** The names that were removed, each one time, as written, in the order of the URL. */
  removed: string[];
}

/**
 * Removes the tracking parameters from the query of a URL. The rest of the URL stays as it was
 * written, character for character: the scheme, the host, the port, the path, every other pair
 * of the query in its place (also an empty pair, as in `a=1&&b=2`), and the fragment. Only the
 * removed pairs and their `&` go. A URL without a tracking parameter, or that is not a URL,
 * comes back as the same string.
 */
export function stripTracking(input: string): Stripped {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { url: input, removed: [] };
  }
  if (url.search.length <= 1) return { url: input, removed: [] };
  // The query as written: after the first `?`, before the first `#`. The parser finds the same
  // query, because a `?` or a `#` cannot come earlier in a URL with a host.
  const hash = input.indexOf("#");
  const head = hash === -1 ? input : input.slice(0, hash);
  const fragment = hash === -1 ? "" : input.slice(hash);
  const mark = head.indexOf("?");
  if (mark === -1) return { url: input, removed: [] };
  const base = head.slice(0, mark);
  const local = siteNames(url);
  const kept: string[] = [];
  const removed: string[] = [];
  const seen = new Set<string>();
  for (const raw of head.slice(mark + 1).split("&")) {
    const name = pairName(raw);
    const lower = name.toLowerCase();
    if (raw !== "" && (isTrackingName(lower) || local.has(lower))) {
      if (!seen.has(lower)) {
        seen.add(lower);
        removed.push(name);
      }
      continue;
    }
    kept.push(raw);
  }
  if (removed.length === 0) return { url: input, removed };
  const query = kept.every((p) => p === "") ? "" : `?${kept.join("&")}`;
  return { url: `${base}${query}${fragment}`, removed };
}

/** What an app shares with the share target (the manifest's `share_target.params`). */
export interface SharedFields {
  title?: string | null | undefined;
  text?: string | null | undefined;
  url?: string | null | undefined;
}

/** An `http` or `https` URL in a text. A space, a quote, and `<` or `>` end it. */
const URL_IN_TEXT = /https?:\/\/[^\s<>"]+/i;
/** Punctuation that ends a sentence after a link, not part of the link. */
const TRAILING = ".,;:!?'*";
const CLOSING: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const count = (text: string, ch: string) => text.split(ch).length - 1;

/** The link without the punctuation after it. A `)` stays when the link has its `(`. */
function trimLinkEnd(candidate: string): string {
  let s = candidate;
  for (;;) {
    const last = s.charAt(s.length - 1);
    if (last === "") return s;
    if (TRAILING.includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    const open = CLOSING[last];
    if (open !== undefined && count(s, last) > count(s, open)) {
      s = s.slice(0, -1);
      continue;
    }
    return s;
  }
}

/** The text as an `http` or `https` URL with a host, or null. */
function asWebUrl(text: string): string | null {
  try {
    const url = new URL(text);
    if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "") {
      return text;
    }
  } catch {
    // not a URL
  }
  return null;
}

/**
 * The link in what an app shared: the `url` field when it is a link, else the first link in
 * `text`, else the first link in `title`. Android apps put the link in `text` most of the time,
 * with words around it. Null when there is no link.
 */
export function sharedUrl(fields: SharedFields): string | null {
  const whole = fields.url?.trim();
  if (whole) {
    const url = asWebUrl(whole);
    if (url) return url;
  }
  for (const text of [fields.url, fields.text, fields.title]) {
    if (!text) continue;
    const match = URL_IN_TEXT.exec(text);
    if (!match) continue;
    const url = asWebUrl(trimLinkEnd(match[0]));
    if (url) return url;
  }
  return null;
}

/** A site of the user as the share screen reads it. */
export interface SiteLike {
  host: string;
}

/**
 * The site of `hostname`: the site that is the host or a parent of it, the longest one first
 * (`news.coywolf.com` before `coywolf.com`). Null when no site matches.
 */
export function siteFor<T extends SiteLike>(hostname: string, sites: readonly T[]): T | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  let best: T | null = null;
  for (const site of sites) {
    if (!hostIsOrUnder(host, site.host)) continue;
    if (!best || site.host.length > best.host.length) best = site;
  }
  return best;
}

/** The most sites of one domain. The code checks it. */
export const SITES_MAX = 50;

export const SITE_HOST_TEXT =
  "Type a site name such as example.com, with no path and no port. It covers its subdomains too.";

/**
 * The hostname of a site as it is stored: lowercase, in its ASCII form, without a dot at the
 * end. Takes `example.com`, `Example.com.`, or `https://example.com/page`. Null when it is not
 * a public DNS name (an IP address, a name without a dot, a local name), or has a port, a user
 * name, or a path other than `/` without a scheme.
 */
export function normalizeSiteHost(input: string): string | null {
  const text = input.trim();
  if (text === "" || text.length > 300) return null;
  const withScheme = /^https?:\/\//i.test(text);
  if (!withScheme && /[/?#@\s]/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(withScheme ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (publicHostProblem(host) !== null) return null;
  return host;
}
