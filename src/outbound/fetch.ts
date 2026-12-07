import { WORKERS_CLIENT_IP } from "../webhooks/deliver";

/**
 * The one function that sends the requests of Phase 4 to other hosts (docs/plan-phase-4.md,
 * section 1, "Rules for the layout"): the link health checks of the checks run, the Safe
 * Browsing check (before a save, and in the checks run), and the Fathom calls (the pull of the
 * checks run, and the site and event lists of the owner). Phase 6 adds one kind: the read of
 * an app's Client ID Metadata Document (`client_document`, src/oauth/document.ts), which only
 * the owner starts, with a fresh session, from a URL that the owner typed (Q155). No OAuth
 * request and no MCP request sends a request to another host.
 * The update check adds one more kind (`release`, src/cron/release.ts): one request a day from
 * the checks run to one constant address on GitHub, with no value of the install in it.
 * No other file in src/health/, src/safety/, src/fathom/, src/bio/, src/cron/, or src/oauth/
 * calls `fetch()` (a test reads the source).
 * Webhook sends keep their own sender (src/webhooks/deliver.ts).
 *
 * - `GET` only, with no request body.
 * - The headers come from a fixed list for each kind of request, and a key only in the fixed
 *   key header of its kind (`X-Goog-Api-Key` for Safe Browsing, `Authorization: Bearer` for
 *   Fathom), never in the URL. The function never gets the request that started it, so it
 *   cannot copy a header of a visitor or a user: no cookie, no `Authorization` of the request,
 *   no `Referer`, and no IP header of a visitor.
 * - `redirect: "manual"`: a `3xx` answer comes back as it is. Only its `Location` header is
 *   read, and only for a `3xx`. The caller checks the next URL with its own rules before it
 *   asks for it. A `Set-Cookie` of an answer is never read or sent on.
 * - A time limit for each request (`AbortSignal.timeout()`).
 * - The body of the answer is not read: it is cancelled. Only a caller that asks for it
 *   (`maxBodyBytes`) gets the body of a `2xx` answer, cut off at that size.
 * - A failure is a fixed code, never an error message. Nothing is logged.
 *
 * `X-Real-IP` has the constant address of Cloudflare's Workers, as every webhook request does
 * (`WORKERS_CLIENT_IP`, AGENTS.md). The checks run is a scheduled invocation with no client,
 * so a health check has no address of a person that Cloudflare could pass on. The header is
 * set anyway because the same function also serves requests that run inside a user's request
 * (the Safe Browsing check before a save, the Fathom lists of the owner), and a destination
 * can be in the Worker's own zone, where Cloudflare takes the client address of a request
 * from `X-Real-IP`. One fixed set of headers for every kind keeps one rule: a request from
 * this file never names any address but this constant. It is never a value that was read.
 */

/** What a request is for. Each kind has its own fixed headers (`KIND_HEADERS`). */
export type OutboundKind = "health" | "safe_browsing" | "fathom" | "client_document" | "release";

/** The user agent of a link health check (Q111): a clear name, so a site can tell. */
export const HEALTH_USER_AGENT = "CLCK-LinkCheck/1";

/** The user agent of a Safe Browsing request: a clear name. */
export const SAFE_BROWSING_USER_AGENT = "CLCK-SafeBrowsing/1";

/** The user agent of a Fathom API request: a clear name. */
export const FATHOM_USER_AGENT = "CLCK-Fathom/1";

/** The user agent of the read of an app's metadata document (Q155): a clear name. */
export const CLIENT_DOCUMENT_USER_AGENT = "CLCK-ClientDocument/1";

/** The user agent of the update check (src/cron/release.ts): a clear name, and no version. */
export const RELEASE_USER_AGENT = "CLCK-UpdateCheck/1";

/** The headers of each kind, besides `X-Real-IP` and the key header. Nothing else is sent. */
const KIND_HEADERS: Record<OutboundKind, Readonly<Record<string, string>>> = {
  health: {
    "User-Agent": HEALTH_USER_AGENT,
    Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
  },
  // Safe Browsing v5 `hashes.search` (src/safety/safe-browsing.ts): the answer is protobuf.
  safe_browsing: {
    "User-Agent": SAFE_BROWSING_USER_AGENT,
    Accept: "application/x-protobuf, application/json;q=0.5",
  },
  // The Fathom API (src/fathom/client.ts): JSON answers, and errors as JSON too.
  fathom: {
    "User-Agent": FATHOM_USER_AGENT,
    Accept: "application/json",
  },
  // An app's Client ID Metadata Document (src/oauth/document.ts): JSON (the draft: "SHOULD
  // send an Accept header of application/json"). No key.
  client_document: {
    "User-Agent": CLIENT_DOCUMENT_USER_AGENT,
    Accept: "application/json",
  },
  // The update check (src/cron/release.ts): GitHub's page of the latest release answers with a
  // redirect, and only its `Location` is read. No key.
  release: {
    "User-Agent": RELEASE_USER_AGENT,
    Accept: "text/html",
  },
};

/**
 * The header that carries the key of a kind, when the kind has one. The value is never in a
 * URL, never logged, and never in an error. A kind without an entry never sends a key.
 */
const KEY_HEADERS: Partial<Record<OutboundKind, string>> = {
  safe_browsing: "X-Goog-Api-Key",
  // The Fathom API token, as `Authorization: Bearer <token>` (`KEY_PREFIXES`).
  fathom: "Authorization",
};

/** The fixed text before the key in its header, for a kind that has one. */
const KEY_PREFIXES: Partial<Record<OutboundKind, string>> = {
  fathom: "Bearer ",
};

export interface OutboundRequest {
  kind: OutboundKind;
  /** An absolute `http:` or `https:` URL that the caller has checked with its own rules. */
  url: string;
  /** The time limit of the request in milliseconds, the body read included. */
  timeoutMs: number;
  /**
   * Read the body of a `2xx` answer, at most this many bytes. Default: the body is never read.
   * A longer body is the failure `too_large`.
   */
  maxBodyBytes?: number;
  /**
   * The key of a kind that has a key header (`KEY_HEADERS`), sent in that header only. A key
   * for a kind without one, or a key that is not visible ASCII, sends nothing (`blocked`).
   */
  key?: string;
}

/**
 * Why a request has no answer:
 * - `timeout`: the time limit ended it.
 * - `network`: no answer (DNS, connection, TLS), or another error of `fetch()`.
 * - `limit`: the invocation has no requests to other hosts left ("Too many subrequests").
 * - `too_large`: the body was longer than `maxBodyBytes`.
 * - `blocked`: the URL is not an absolute `http:` or `https:` URL. Nothing was sent.
 */
export type OutboundFailure = "timeout" | "network" | "limit" | "too_large" | "blocked";

export type OutboundAnswer =
  | {
      ok: true;
      /** The HTTP status of the answer. */
      status: number;
      /** The `Location` header of a `3xx` answer, as sent, or null. Never stored. */
      location: string | null;
      /** The body, only when it was asked for and the answer is `2xx`. Else null. */
      body: Uint8Array | null;
    }
  | { ok: false; code: OutboundFailure };

/** `fetch` of the outbound requests. Tests replace it (no test sends a request to the network). */
export interface OutboundRuntime {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export const outboundRuntime: OutboundRuntime = {
  fetch: (url, init) => fetch(url, init),
};

/** The fixed code of an error of `fetch()` or of the body read. The message is not kept. */
function failureOf(error: unknown): OutboundFailure {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const text = error instanceof Error ? error.message : "";
  if (/too many subrequests/i.test(text)) return "limit";
  return "network";
}

function isWebUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Reads at most `max` bytes of a body. Null when it is longer: the rest is cancelled. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** Sends one `GET` request. Never throws, never logs. */
export async function sendOutbound(
  request: OutboundRequest,
  runtime: OutboundRuntime = outboundRuntime,
): Promise<OutboundAnswer> {
  if (!isWebUrl(request.url)) return { ok: false, code: "blocked" };
  // A key goes only in the fixed key header of its kind, and only when it is visible ASCII.
  const keyName = request.key === undefined ? null : (KEY_HEADERS[request.kind] ?? null);
  if (
    request.key !== undefined &&
    (keyName === null || !/^[\x21-\x7e]{1,512}$/.test(request.key))
  ) {
    return { ok: false, code: "blocked" };
  }
  const keyHeader: Record<string, string> =
    keyName === null || request.key === undefined
      ? {}
      : { [keyName]: `${KEY_PREFIXES[request.kind] ?? ""}${request.key}` };
  const headers = {
    ...KIND_HEADERS[request.kind],
    ...keyHeader,
    "X-Real-IP": WORKERS_CLIENT_IP,
  };
  try {
    const res = await runtime.fetch(request.url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    const status = res.status;
    const redirect = status >= 300 && status <= 399;
    const location = redirect ? res.headers.get("Location") : null;
    const max = request.maxBodyBytes;
    if (max === undefined || status < 200 || status > 299 || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { ok: true, status, location, body: null };
    }
    const body = await readCapped(res.body, max);
    if (body === null) return { ok: false, code: "too_large" };
    return { ok: true, status, location, body };
  } catch (error) {
    return { ok: false, code: failureOf(error) };
  }
}
