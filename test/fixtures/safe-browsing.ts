import { PREFIX_BYTES, sha256, toHex } from "../../shared/safe-browsing";

/**
 * Made-up answers of Safe Browsing v5 `hashes.search` (docs/plan-phase-4.md, Task 9), with the
 * field numbers of safebrowsing.proto: `SearchHashesResponse.full_hashes = 1`,
 * `cache_duration = 2`, `FullHash.full_hash = 1`, `full_hash_details = 2`,
 * `FullHashDetail.threat_type = 1`, `attributes = 2`. test/node/safe-browsing.test.ts reads them
 * with the reader, and the worker tests answer requests with them. No test sends a request to
 * Google.
 */

/** Threat type numbers of the `.proto` file. */
export const MALWARE = 1;
export const SOCIAL_ENGINEERING = 2;
export const UNWANTED_SOFTWARE = 3;
/** Threat attribute numbers. */
export const CANARY = 1;
export const FRAME_ONLY = 2;

export function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

export const tag = (num: number, wire: number): number[] => varint(num * 8 + wire);

export const bytesField = (num: number, body: number[]): number[] => [
  ...tag(num, 2),
  ...varint(body.length),
  ...body,
];

export const varintField = (num: number, value: number): number[] => [
  ...tag(num, 0),
  ...varint(value),
];

/** A `FullHashDetail`: a threat type and its attributes, packed or one field each. */
export function detail(threat: number, attributes: number[] = [], packed = true): number[] {
  const body = varintField(1, threat);
  if (attributes.length > 0) {
    if (packed)
      body.push(
        ...bytesField(
          2,
          attributes.flatMap((a) => varint(a)),
        ),
      );
    else for (const a of attributes) body.push(...varintField(2, a));
  }
  return body;
}

/** A `full_hashes` entry of the answer: a full hash and its details. */
export function fullHashEntry(hash: Uint8Array, details: number[][]): number[] {
  return bytesField(1, [...bytesField(1, [...hash]), ...details.flatMap((d) => bytesField(2, d))]);
}

/** A `cache_duration` of 300 seconds (google.protobuf.Duration: seconds = 1). */
export const CACHE_300 = bytesField(2, varintField(1, 300));

/** A `cache_duration` of `seconds` and `nanos` (google.protobuf.Duration: 1 and 2). */
export function cacheField(seconds: number, nanos = 0): number[] {
  return bytesField(2, [...varintField(1, seconds), ...(nanos ? varintField(2, nanos) : [])]);
}

/** A listed expression of a made-up Safe Browsing list. */
export interface Listed {
  /** A host and path expression, such as `evil.example/`. */
  expression: string;
  threat: number;
  attributes?: number[];
}

/**
 * The answer that Google would send for the prefixes of a request (URL-safe base64, as the app
 * sends them), with a made-up list: every listed expression whose 4-byte prefix was asked for.
 */
export async function answerFor(
  prefixes: string[],
  listed: Listed[],
  cache: number[] = CACHE_300,
): Promise<Uint8Array> {
  const out: number[] = [];
  for (const item of listed) {
    const hash = await sha256(item.expression);
    const prefix = toBase64Url(hash.subarray(0, PREFIX_BYTES));
    if (prefixes.includes(prefix)) {
      out.push(...fullHashEntry(hash, [detail(item.threat, item.attributes ?? [])]));
    }
  }
  out.push(...cache);
  return Uint8Array.from(out);
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The prefixes of a request URL of `hashes.search`. */
export function prefixesOf(url: string): string[] {
  return new URL(url).searchParams.getAll("hashPrefixes");
}

/** The hex of the full hash of an expression. */
export async function fullHex(expression: string): Promise<string> {
  return toHex(await sha256(expression));
}
