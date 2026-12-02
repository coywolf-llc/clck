/**
 * Google Safe Browsing v5, the part without a request (docs/plan-phase-4.md, section 3,
 * "Safe Browsing", Q114): the canonical form of a URL, its host and path expressions, their
 * SHA-256 hashes and 4-byte prefixes, and the reader of the answer of `hashes.search`. Only
 * hash prefixes leave the Worker: never a URL, a host, or a path. The request is in
 * src/safety/safe-browsing.ts, through src/outbound/fetch.ts. This file has no `fetch`.
 *
 * Sources (read on 2026-12-02):
 * - "URLs and Hashing": https://developers.google.com/safe-browsing/reference/URLs.and.Hashing
 *   (the v5 page) and https://developers.google.com/safe-browsing/v4/urls-hashing (the same
 *   rules, with the test vectors of test/node/safe-browsing.test.ts).
 * - The method: https://developers.google.com/safe-browsing/reference/rest/v5/hashes/search
 * - The messages and their field numbers: `google/security/safebrowsing/v5/safebrowsing.proto`
 *   in https://github.com/googleapis/googleapis (`SearchHashesResponse`, `FullHash`,
 *   `FullHash.FullHashDetail`, `ThreatType`, `ThreatAttribute`).
 *
 * The app has no Public Suffix List. So the hosts of a URL are those of Google's own clients
 * (the v4 rule, which the v5 examples follow too): the exact host, and up to four hosts made
 * from the last five labels, one label less each time, without the last label alone. For a
 * host under a public suffix such as `co.uk`, that also hashes `co.uk/`: a few more prefixes.
 * The hosts that the v5 rule tries are all there, except a deep host under a public suffix of
 * three or more labels, as for Google's v4 clients.
 *
 * No runtime APIs other than Web Crypto, so the Worker and Node.js load this file.
 */

/**
 * A link that is `pending` (made or changed while a key was set, and not checked yet) for longer
 * than this gets the "not checked yet" page instead of the redirect, while a key is set (Q116).
 * The admin counts such links with the same number.
 */
export const UNCHECKED_AFTER_MS = 24 * 60 * 60_000;

/** Bytes as Latin-1 text: one character for each byte, so a byte is never split. */
function bytesToText(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 4096) {
    out += String.fromCharCode(...bytes.subarray(i, i + 4096));
  }
  return out;
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Percent-unescapes until no `%XX` is left (Google: "repeatedly percent-unescape the URL until
 * it has no more percent-escapes"). One pass with a stack: after each byte, a `%XX` at the end
 * of the output is decoded, again and again, so an escape that a decoding makes is decoded
 * too. The result is that of repeated passes over the whole URL, in linear time, so a long
 * destination such as `%25252525…` costs no more CPU time than its length.
 */
function unescapeAll(input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  let n = 0;
  for (const byte of input) {
    out[n++] = byte;
    while (n >= 3 && out[n - 3] === 0x25) {
      const hi = hexValue(out[n - 2] as number);
      const lo = hexValue(out[n - 1] as number);
      if (hi < 0 || lo < 0) break;
      out[n - 3] = hi * 16 + lo;
      n -= 2;
    }
  }
  return out.slice(0, n);
}

const HEX = "0123456789ABCDEF";

/** Escapes every byte that is <= 32, >= 127, `#`, or `%`, with uppercase hex. */
function escapeBytes(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f || c === 0x23 || c === 0x25) {
      out += `%${HEX[c >> 4]}${HEX[c & 15]}`;
    } else {
      out += text[i];
    }
  }
  return out;
}

/** One part of an IPv4 address in any legal form (decimal, octal, hex), or null. */
function ipv4Part(text: string): number | null {
  if (text.length === 0 || text.length > 16) return null;
  if (/^0[xX][0-9a-fA-F]*$/.test(text)) return text.length === 2 ? 0 : Number.parseInt(text, 16);
  if (/^0[0-7]*$/.test(text)) return Number.parseInt(text, 8);
  if (/^[1-9][0-9]*$/.test(text)) return Number.parseInt(text, 10);
  return null;
}

/**
 * A host that is an IPv4 address in any legal encoding (octal, hex, fewer than four parts),
 * as four decimal parts, or null.
 */
export function normalizeIpv4(host: string): string | null {
  const parts = host.split(".");
  if (parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    const value = ipv4Part(part);
    if (value === null) return null;
    values.push(value);
  }
  const last = values.pop() as number;
  if (values.some((v) => v > 255)) return null;
  if (last >= 256 ** (4 - values.length)) return null;
  let address = last;
  values.forEach((v, i) => {
    address += v * 256 ** (3 - i);
  });
  return [address >>> 24, (address >>> 16) & 255, (address >>> 8) & 255, address & 255].join(".");
}

/** The 8 groups of an IPv6 address (without brackets), or null. */
function ipv6Groups(text: string): number[] | null {
  let body = text;
  const tail: number[] = [];
  // An IPv4 address at the end is two groups.
  const v4 = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(body);
  if (v4) {
    const parts = (v4[1] as string).split(".").map(Number);
    if (parts.some((p) => p > 255)) return null;
    tail.push(
      ((parts[0] as number) << 8) | (parts[1] as number),
      ((parts[2] as number) << 8) | (parts[3] as number),
    );
    body = body.slice(0, v4.index + 1);
    if (!body.endsWith("::")) body = body.slice(0, -1);
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const read = (half: string): number[] | null => {
    if (half === "") return [];
    const out: number[] = [];
    for (const g of half.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = read(halves[0] as string);
  if (head === null) return null;
  if (halves.length === 1) {
    const all = [...head, ...tail];
    return all.length === 8 ? all : null;
  }
  const rest = read(halves[1] as string);
  if (rest === null) return null;
  const known = head.length + rest.length + tail.length;
  if (known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest, ...tail];
}

/**
 * A bracketed IPv6 host, normalized: lowercase groups without leading zeros and the longest
 * run of zero groups as `::` (`[2001:0db8:0000::1]` is `[2001:db8::1]`). An IPv4-mapped address
 * (`[::ffff:1.2.3.4]`) and a NAT64 address of the well-known prefix `64:ff9b::/96` become the
 * IPv4 address. Null when it is not an IPv6 address in brackets.
 */
export function normalizeIpv6(host: string): string | null {
  if (!host.startsWith("[") || !host.endsWith("]")) return null;
  const groups = ipv6Groups(host.slice(1, -1));
  if (!groups) return null;
  const v4 = () =>
    [groups[6] as number, groups[7] as number].flatMap((g) => [g >> 8, g & 255]).join(".");
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return v4();
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return v4();
  }
  // The longest run of two or more zero groups (the first one when two are as long).
  let best = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength && j - i >= 2) {
      best = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  const text =
    best < 0
      ? hex.join(":")
      : `${hex.slice(0, best).join(":")}::${hex.slice(best + bestLength).join(":")}`;
  return `[${text}]`;
}

/** The canonical form of a URL (Google's "Canonicalization"), each part escaped. */
export interface CanonicalUrl {
  /** `http` or another scheme, in lowercase. Not part of an expression. */
  scheme: string;
  /** The host: lowercase, IPv4 as four decimal parts, IPv6 in brackets. Never empty. */
  host: string;
  /** True when the host is an IPv4 or IPv6 address: then no other host is tried. */
  ip: boolean;
  /** The path, from `/`, with `/./`, `/../`, and runs of `/` resolved. */
  path: string;
  /** The query without its `?`, or null when the URL has no `?`. Escaped, not changed. */
  query: string | null;
}

/** The path rules: `/./` and `/../` resolved, then runs of `/` made one. */
function canonicalPath(path: string): string {
  let p = path;
  while (p.includes("/./")) p = p.replace("/./", "/");
  if (p.endsWith("/.")) p = p.slice(0, -1);
  for (let i = p.indexOf("/../"); i >= 0; i = p.indexOf("/../")) {
    const j = i === 0 ? -1 : p.lastIndexOf("/", i - 1);
    p = p.slice(0, Math.max(j, 0)) + p.slice(i + 3);
  }
  if (p.endsWith("/..")) {
    const j = p.length === 3 ? -1 : p.lastIndexOf("/", p.length - 4);
    p = j < 0 ? "/" : p.slice(0, j + 1);
  }
  p = p.replace(/\/{2,}/g, "/");
  return p.startsWith("/") ? p : `/${p}`;
}

/** The host rules: no dots at the ends, no runs of dots, IP addresses normalized, lowercase. */
function canonicalHost(raw: string): { host: string; ip: boolean } {
  const host = raw.replace(/^\.+|\.+$/g, "").replace(/\.{2,}/g, ".");
  const v6 = normalizeIpv6(host);
  if (v6 !== null) return { host: v6, ip: true };
  const v4 = normalizeIpv4(host);
  if (v4 !== null) return { host: v4, ip: true };
  return { host: host.replace(/[A-Z]/g, (c) => c.toLowerCase()), ip: false };
}

/**
 * An internationalized host in ASCII (Punycode), as Google asks before the canonical form.
 * Stored destinations have ASCII hosts already: they are `URL.href` values
 * (shared/link-rules.ts).
 */
function asciiHost(url: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)/.exec(url);
  if (!m || ![...(m[2] as string)].some((c) => c.charCodeAt(0) > 0x7f)) return url;
  const authority = m[2] as string;
  const at = authority.lastIndexOf("@");
  const host = authority.slice(at + 1).replace(/:\d*$/, "");
  try {
    const ascii = new URL(`http://${host}/`).hostname;
    return `${m[1]}${authority.slice(0, at + 1)}${ascii}${url.slice(m[0].length)}`;
  } catch {
    return url;
  }
}

/** The URL without bytes <= 32 at its ends, and without tab, CR, and LF anywhere. */
function trimUrl(url: string): string {
  let start = 0;
  let end = url.length;
  while (start < end && url.charCodeAt(start) <= 0x20) start++;
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end--;
  return url.slice(start, end).replace(/[\t\r\n]/g, "");
}

/** A URL with a scheme whose authority (up to the first `/`, `?`, `#`, or `\`) has no `@` or `:`. */
const PLAIN_AUTHORITY = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\\@:]*(?:[/?#\\]|$)/;

/**
 * The URL without its user name, password, and port, as text, before anything is unescaped
 * (Phase 4 review, K2). An escaped `/` or `?` in the user name (`https://a%2F@host/`) must
 * never become the end of the host: after the unescape step the text would read
 * `https://a/@host/`, and the hashes would be those of the host `a`.
 *
 * - A URL that the URL parser reads (every stored destination is one) is built again from its
 *   parsed parts: scheme, host, path, and query. The parser has no escape in a host name.
 * - Any other text (no scheme, or a host that the parser refuses) loses the same parts by its
 *   text: the authority ends at the first `/`, `?`, or `#`, or `\`, and the user name and
 *   password end at its last `@`.
 */
function withoutUserAndPort(text: string): string {
  // Nothing to drop: the authority has no `@` and no `:`. Most stored destinations are so, and
  // the checks run has little CPU time, so they skip the parser.
  if (PLAIN_AUTHORITY.test(text)) return text;
  if (/^https?:\/\/[^/?#\\]/i.test(text)) {
    try {
      const url = new URL(text);
      // The path starts at the first `/` after the authority: a user name has no raw `/`.
      const path = url.href.indexOf("/", url.protocol.length + 2);
      if (url.hostname !== "" && path > 0) {
        return `${url.protocol}//${url.hostname}${url.href.slice(path)}`;
      }
    } catch {
      // Not a URL for the parser: the text rules below.
    }
  }
  const m = /^((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/|)([^/?#\\]*)/.exec(text);
  if (!m) return text;
  let authority = (m[2] as string).slice((m[2] as string).lastIndexOf("@") + 1);
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end > 0) authority = authority.slice(0, end + 1);
  } else {
    authority = authority.replace(/:\d*$/, "");
  }
  return `${m[1]}${authority}${text.slice(m[0].length)}`;
}

/**
 * The canonical form of a URL, by Google's rules: the URL trimmed, tab, CR, and LF removed, the
 * fragment removed, percent-unescaped until no escape is left, then cut into host, path, and
 * query, with the host and path rules, and each part percent-escaped (bytes <= 32, >= 127,
 * `#`, and `%`, in uppercase hex). A URL without a scheme is `http`. The user name, the
 * password, and the port are dropped first, before the unescape step (`withoutUserAndPort()`).
 * Null when the URL has no host.
 */
export function canonicalize(url: string): CanonicalUrl | null {
  let text = asciiHost(trimUrl(url));
  const hash = text.indexOf("#");
  if (hash >= 0) text = text.slice(0, hash);
  text = withoutUserAndPort(text);
  const raw = bytesToText(unescapeAll(new TextEncoder().encode(text)));
  const schemed = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(raw);
  const scheme = schemed ? (schemed[1] as string).toLowerCase() : "http";
  let rest = schemed ? raw.slice(schemed[0].length) : raw.replace(/^\/\//, "");
  let query: string | null = null;
  const q = rest.indexOf("?");
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  const slash = rest.indexOf("/");
  let authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash) : "/";
  authority = authority.slice(authority.lastIndexOf("@") + 1);
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end > 0) authority = authority.slice(0, end + 1);
  } else {
    authority = authority.replace(/:\d*$/, "");
  }
  const { host, ip } = canonicalHost(authority);
  if (host === "") return null;
  return {
    scheme,
    host: escapeBytes(host),
    ip,
    path: escapeBytes(canonicalPath(path)),
    query: query === null ? null : escapeBytes(query),
  };
}

/** The canonical URL as text: `scheme://host/path?query`. Null when the URL has no host. */
export function canonicalUrlText(url: string): string | null {
  const c = canonicalize(url);
  if (!c) return null;
  return `${c.scheme}://${c.host}${c.path}${c.query === null ? "" : `?${c.query}`}`;
}

/** The most host strings for one URL (Google: at most five). */
export const MAX_HOSTS = 5;

/** The most path strings for one URL (Google: at most six). */
export const MAX_PATHS = 6;

/** The most expressions of one URL: `MAX_HOSTS` times `MAX_PATHS`. */
export const MAX_EXPRESSIONS = MAX_HOSTS * MAX_PATHS;

/**
 * The hosts to try: up to four hosts made from the end of the host, one label more each time,
 * starting with the last two labels (the last label alone is never tried), and the exact
 * host. Only the exact host for an IP address.
 */
function hostVariants(c: CanonicalUrl): string[] {
  if (c.ip) return [c.host];
  const out: string[] = [];
  let skippedLast = false;
  for (let i = c.host.length - 1; i > 0 && out.length < MAX_HOSTS - 1; i--) {
    if (c.host[i] !== ".") continue;
    if (!skippedLast) {
      skippedLast = true;
      continue;
    }
    out.push(c.host.slice(i + 1));
  }
  if (!out.includes(c.host)) out.push(c.host);
  return out;
}

/**
 * The paths to try: the exact path with the query (only when the query is not empty), the
 * exact path, and up to four paths from `/`, one component more each time, with a trailing
 * `/`.
 */
function pathVariants(c: CanonicalUrl): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    if (!out.includes(p)) out.push(p);
  };
  if (c.query) add(`${c.path}?${c.query}`);
  add(c.path);
  let prefixes = 0;
  for (let i = 0; i < c.path.length && prefixes < 4; i++) {
    if (c.path[i] !== "/") continue;
    add(c.path.slice(0, i + 1));
    prefixes++;
  }
  return out;
}

/**
 * The host-suffix and path-prefix expressions of a URL, at most 30 (`MAX_EXPRESSIONS`), each
 * `host` + `path`, without the scheme, the user name, the password, and the port. Empty for a
 * URL without a host.
 */
export function urlExpressions(url: string): string[] {
  const c = canonicalize(url);
  if (!c) return [];
  const out: string[] = [];
  for (const host of hostVariants(c)) {
    for (const path of pathVariants(c)) {
      const e = `${host}${path}`;
      if (!out.includes(e)) out.push(e);
    }
  }
  return out.slice(0, MAX_EXPRESSIONS);
}

/** The SHA-256 hash of an expression. Its characters are bytes (ASCII after the escapes). */
export async function sha256(text: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Bytes as lowercase hex, to compare full hashes. */
export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Bytes as URL-safe base64 without padding, the form of Google's own example of
 * `hashes.search` (`hashPrefixes=WwuJdQ`). A 4-byte prefix is 6 characters that need no escape
 * in a URL.
 */
export function base64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64URL[a >> 2];
    out += B64URL[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += B64URL[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += B64URL[c & 63];
  }
  return out;
}

/** The length of a hash prefix that `hashes.search` takes: exactly 4 bytes. */
export const PREFIX_BYTES = 4;

/** The hashes of one URL: the full hashes and their 4-byte prefixes. */
export interface UrlHashes {
  /** Full SHA-256 hashes of the expressions, as hex. Never sent. */
  full: string[];
  /** The first 4 bytes of each full hash, as URL-safe base64. The only values that are sent. */
  prefixes: string[];
}

/** The full hashes and prefixes of a list of expressions: one SHA-256 for each. */
export async function expressionHashes(expressions: readonly string[]): Promise<UrlHashes> {
  const hashes = await Promise.all(expressions.map(sha256));
  return {
    full: hashes.map(toHex),
    prefixes: [...new Set(hashes.map((h) => base64Url(h.subarray(0, PREFIX_BYTES))))],
  };
}

/*
 * The answer of `hashes.search`: `SearchHashesResponse` of safebrowsing.proto (v5):
 *
 *   message SearchHashesResponse {
 *     repeated FullHash full_hashes = 1;
 *     google.protobuf.Duration cache_duration = 2;
 *   }
 *   message FullHash {
 *     message FullHashDetail {
 *       ThreatType threat_type = 1;
 *       repeated ThreatAttribute attributes = 2;
 *     }
 *     bytes full_hash = 1;                              // exactly 32 bytes
 *     repeated FullHashDetail full_hash_details = 2;
 *   }
 *   enum ThreatType { THREAT_TYPE_UNSPECIFIED = 0; MALWARE = 1; SOCIAL_ENGINEERING = 2;
 *                     UNWANTED_SOFTWARE = 3; POTENTIALLY_HARMFUL_APPLICATION = 4; }
 *   enum ThreatAttribute { THREAT_ATTRIBUTE_UNSPECIFIED = 0; CANARY = 1; FRAME_ONLY = 2; }
 *
 * "If any value is considered invalid, the client MUST disregard the entire FullHashDetail."
 * No match is `200` with an empty `full_hashes`: an empty body in protobuf.
 */

/** The threat types that the app knows, by their number in the `.proto` file. */
export const THREAT_TYPES = {
  1: "MALWARE",
  2: "SOCIAL_ENGINEERING",
  3: "UNWANTED_SOFTWARE",
  4: "POTENTIALLY_HARMFUL_APPLICATION",
} as const;
export type ThreatType = (typeof THREAT_TYPES)[keyof typeof THREAT_TYPES];

/** Every threat type, in the order of the `.proto` file. The first one wins for a link. */
export const THREAT_NAMES: readonly ThreatType[] = Object.values(THREAT_TYPES);

/** One `FullHashDetail` as it was read. */
export interface HashDetail {
  threatType: number;
  attributes: number[];
}

/** The answer: each full hash (hex) of the answer with its details. */
export type SearchAnswer = Map<string, HashDetail[]>;

/**
 * The longest time that the app keeps a match valid, whatever the answer says. Google's rule
 * for warnings: a warning may be shown only while the answer that found the match is valid
 * (its `cache_duration` after the check). A shorter time is always within the rule, so a longer
 * duration is cut to one day, the time between two checks runs.
 */
export const CACHE_MAX_MS = 24 * 60 * 60_000;

/** An answer with its cache duration: how long its matches may be shown, in milliseconds. */
export interface SearchResponse {
  answer: SearchAnswer;
  /**
   * `cache_duration` in milliseconds, from 0 to `CACHE_MAX_MS`. 0 when the answer has none, so
   * a match of such an answer is never shown as a warning.
   */
  cacheMs: number;
}

/** Seconds and nanoseconds of a `google.protobuf.Duration` as milliseconds within the limits. */
function durationMs(seconds: number, nanos: number): number {
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(Math.floor(ms), CACHE_MAX_MS);
}

/** A protobuf reader for the three messages of the answer. Throws on broken or cut data. */
class ProtoReader {
  readonly bytes: Uint8Array;
  readonly end: number;
  pos: number;
  constructor(bytes: Uint8Array, start: number, end: number) {
    this.bytes = bytes;
    this.pos = start;
    this.end = end;
  }

  done(): boolean {
    return this.pos >= this.end;
  }

  /** A varint, up to 10 bytes. A value above 2^53 loses precision: no known value is large. */
  varint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("cut");
      const b = this.bytes[this.pos++] as number;
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    throw new Error("varint");
  }

  /** A length-delimited field, as a reader of its bytes. */
  sub(): ProtoReader {
    const length = this.varint();
    const start = this.pos;
    if (start + length > this.end) throw new Error("cut");
    this.pos = start + length;
    return new ProtoReader(this.bytes, start, start + length);
  }

  /** A field number and a wire type. */
  tag(): { field: number; wire: number } {
    const tag = this.varint();
    return { field: Math.floor(tag / 8), wire: tag % 8 };
  }

  /** Skips a field that the app does not read, by its wire type. Groups (3, 4) are refused. */
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 2) this.sub();
    else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (this.pos + n > this.end) throw new Error("cut");
      this.pos += n;
    } else throw new Error("wire");
  }
}

function readDetail(r: ProtoReader): HashDetail {
  const detail: HashDetail = { threatType: 0, attributes: [] };
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === 0) {
      detail.threatType = r.varint();
    } else if (field === 2 && wire === 0) {
      detail.attributes.push(r.varint());
    } else if (field === 2 && wire === 2) {
      // A packed list of attributes (proto3 packs a repeated enum).
      const packed = r.sub();
      while (!packed.done()) detail.attributes.push(packed.varint());
    } else {
      r.skip(wire);
    }
  }
  return detail;
}

function readFullHash(r: ProtoReader, answer: SearchAnswer): void {
  let hash: Uint8Array | null = null;
  const details: HashDetail[] = [];
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === 2) {
      const bytes = r.sub();
      hash = bytes.bytes.subarray(bytes.pos, bytes.end);
    } else if (field === 2 && wire === 2) {
      details.push(readDetail(r.sub()));
    } else {
      r.skip(wire);
    }
  }
  // A full hash is exactly 32 bytes. Any other length matches nothing.
  if (hash === null || hash.length !== 32) return;
  const key = toHex(hash);
  answer.set(key, [...(answer.get(key) ?? []), ...details]);
}

/**
 * Reads a `google.protobuf.Duration`: `int64 seconds = 1; int32 nanos = 2;`. A negative value
 * is a varint of 10 bytes, which reads as a number above 2^53: it counts as no duration (0), as
 * does a nanos value that is not valid. A long valid duration is cut to `CACHE_MAX_MS`.
 */
function readDuration(r: ProtoReader): number {
  let seconds = 0;
  let nanos = 0;
  while (!r.done()) {
    const { field, wire } = r.tag();
    if (field === 1 && wire === 0) seconds = r.varint();
    else if (field === 2 && wire === 0) nanos = r.varint();
    else r.skip(wire);
  }
  if (seconds > Number.MAX_SAFE_INTEGER || nanos >= 1_000_000_000) return 0;
  return durationMs(seconds, nanos);
}

/**
 * Reads a protobuf `SearchHashesResponse` with its `cache_duration` (field 2). Null when the
 * data is broken or cut off.
 */
export function readProtoResponse(bytes: Uint8Array): SearchResponse | null {
  const answer: SearchAnswer = new Map();
  let cacheMs = 0;
  try {
    const r = new ProtoReader(bytes, 0, bytes.length);
    while (!r.done()) {
      const { field, wire } = r.tag();
      if (field === 1 && wire === 2) readFullHash(r.sub(), answer);
      else if (field === 2 && wire === 2) cacheMs = readDuration(r.sub());
      // Any field of a later version.
      else r.skip(wire);
    }
  } catch {
    return null;
  }
  return { answer, cacheMs };
}

/** Reads a protobuf `SearchHashesResponse` without its cache duration. */
export function readProtoAnswer(bytes: Uint8Array): SearchAnswer | null {
  return readProtoResponse(bytes)?.answer ?? null;
}

/** Standard or URL-safe base64, with or without padding, as bytes. Null when not valid. */
function fromBase64(text: string): Uint8Array | null {
  const clean = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) return null;
  try {
    const raw = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** An enum value of the JSON form (a name or a number) as its number, or 0 (unknown). */
function enumNumber(value: unknown, names: readonly string[]): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value !== "string") return 0;
  return Math.max(names.indexOf(value), 0);
}

const THREAT_ENUM = ["THREAT_TYPE_UNSPECIFIED", ...THREAT_NAMES];
const ATTRIBUTE_ENUM = ["THREAT_ATTRIBUTE_UNSPECIFIED", "CANARY", "FRAME_ONLY"];

/**
 * Reads the JSON form of the same message (the proto3 JSON mapping). Google's page says that
 * the answers are protobuf. This reader is a guard in case the service answers JSON, so that
 * such an answer is read, not a failure of every check.
 */
export function readJsonAnswer(text: string): SearchAnswer | null {
  return readJsonResponse(text)?.answer ?? null;
}

/**
 * A `Duration` in the proto3 JSON mapping: seconds with up to 9 decimals and the letter `s`,
 * such as `"300s"` or `"1.5s"`. 0 when it is missing or not in that form.
 */
function jsonDurationMs(value: unknown): number {
  if (typeof value !== "string") return 0;
  const m = /^(\d{1,12})(?:\.(\d{1,9}))?s$/.exec(value);
  if (!m) return 0;
  return durationMs(Number(m[1]), Number((m[2] ?? "").padEnd(9, "0")));
}

/** Reads the JSON form with its `cacheDuration`. Null when it cannot be read. */
export function readJsonResponse(text: string): SearchResponse | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const cacheMs = jsonDurationMs((data as { cacheDuration?: unknown }).cacheDuration);
  const list = (data as { fullHashes?: unknown }).fullHashes ?? [];
  if (!Array.isArray(list)) return null;
  const answer: SearchAnswer = new Map();
  for (const item of list) {
    if (typeof item !== "object" || item === null) return null;
    const { fullHash, fullHashDetails } = item as { fullHash?: unknown; fullHashDetails?: unknown };
    const hash = typeof fullHash === "string" ? fromBase64(fullHash) : null;
    if (hash?.length !== 32) continue;
    const details: HashDetail[] = [];
    for (const d of Array.isArray(fullHashDetails) ? fullHashDetails : []) {
      if (typeof d !== "object" || d === null) continue;
      const { threatType, attributes } = d as { threatType?: unknown; attributes?: unknown };
      details.push({
        threatType: enumNumber(threatType, THREAT_ENUM),
        attributes: (Array.isArray(attributes) ? attributes : []).map((a) =>
          enumNumber(a, ATTRIBUTE_ENUM),
        ),
      });
    }
    const key = toHex(hash);
    answer.set(key, [...(answer.get(key) ?? []), ...details]);
  }
  return { answer, cacheMs };
}

/**
 * Reads the body of a `200` answer of `hashes.search`: protobuf, or JSON when the body starts
 * with `{` (a protobuf answer of this message never does: `{` would be field 15 as a group).
 * Null when the body cannot be read, also when it is cut off: never a crash.
 */
export function readSearchAnswer(body: Uint8Array): SearchAnswer | null {
  return readSearchResponse(body)?.answer ?? null;
}

/** `readSearchAnswer()` with the cache duration of the answer (`SearchResponse`). */
export function readSearchResponse(body: Uint8Array): SearchResponse | null {
  let first = 0;
  while (first < body.length && [0x20, 0x09, 0x0a, 0x0d].includes(body[first] as number)) first++;
  if (body[first] === 0x7b) return readJsonResponse(new TextDecoder().decode(body));
  return readProtoResponse(body);
}

/**
 * The threat type of a detail that counts, or null. It counts only with a known threat type
 * and no attribute: `CANARY` says "not for enforcement", `FRAME_ONLY` says "only on frames"
 * (a redirect is not a frame), and a detail with an unknown value is disregarded as a whole,
 * as the `.proto` file asks.
 */
export function enforceableThreat(detail: HashDetail): ThreatType | null {
  const name = THREAT_TYPES[detail.threatType as keyof typeof THREAT_TYPES];
  if (!name || detail.attributes.length > 0) return null;
  return name;
}

/**
 * The threat of a URL in an answer: a full hash of the URL that the answer has, with a detail
 * that counts (`enforceableThreat()`). The first threat type of `THREAT_NAMES` wins when there
 * are more. Null when none matches.
 */
export function urlThreat(full: readonly string[], answer: SearchAnswer): ThreatType | null {
  const found = new Set<ThreatType>();
  for (const hash of full) {
    for (const detail of answer.get(hash) ?? []) {
      const threat = enforceableThreat(detail);
      if (threat) found.add(threat);
    }
  }
  return THREAT_NAMES.find((t) => found.has(t)) ?? null;
}

/** The words of a threat type in a sentence: "suspected <words>". */
export const THREAT_TEXT: Record<ThreatType, string> = {
  MALWARE: "malware",
  SOCIAL_ENGINEERING: "phishing (social engineering)",
  UNWANTED_SOFTWARE: "unwanted software",
  POTENTIALLY_HARMFUL_APPLICATION: "a harmful application",
};

/**
 * Google's pages to learn more about each threat type, as Google's rules for warnings ask
 * (https://developers.google.com/safe-browsing/v4/usage-limits, "User warnings").
 */
export const THREAT_LEARN_MORE: Record<ThreatType, string> = {
  MALWARE: "https://developers.google.com/search/docs/monitor-debug/security/malware",
  SOCIAL_ENGINEERING: "https://support.google.com/webmasters/answer/6350487",
  UNWANTED_SOFTWARE: "https://www.google.com/about/company/unwanted-software-policy.html",
  POTENTIALLY_HARMFUL_APPLICATION:
    "https://developers.google.com/android/play-protect/potentially-harmful-applications",
};

/** The Safe Browsing Advisory, the link of the line "Advisory provided by Google". */
export const ADVISORY_URL = "https://developers.google.com/safe-browsing/v4/advisory";

/** A stored threat name, or null when it is not a known name. */
export function threatName(value: unknown): ThreatType | null {
  return (THREAT_NAMES as readonly unknown[]).includes(value) ? (value as ThreatType) : null;
}
