import { checkRequestUrl } from "../../shared/check-url";
import {
  type CheckResult,
  classify,
  HEALTH_MAX_HOPS,
  type HealthReason,
} from "../../shared/health";
import { type OutboundRuntime, sendOutbound } from "../outbound/fetch";

/**
 * The health check of one destination (docs/plan-phase-4.md, section 3, "Link health", Q111,
 * Q112). Only the checks run uses it: a test reads the source and fails when a file outside
 * src/cron/ imports this file, so no request to a link destination ever runs inside a request
 * of a user or an API client.
 *
 * - The destination is checked with the URL rules of shared/check-url.ts before the first
 *   request, and every URL of a redirect (a hop) again before it is asked for: `http:` or
 *   `https:`, the default port, a public DNS name (never an IP address or a local name), and
 *   not a hostname of this install. A URL that breaks a rule is not requested, and the link
 *   gets `unknown` with the reason.
 * - `GET` through `sendOutbound()` (src/outbound/fetch.ts): fixed headers, no cookie, no
 *   `Authorization`, no `Referer`, `redirect: "manual"`, and the body never read. Only the
 *   status, and the `Location` of a `3xx`, are read. A `Location` is used for the next hop
 *   and never stored. A relative `Location` is resolved against the URL that answered.
 * - 5 seconds for each request, 15 seconds for a link in all, at most 5 hops.
 * - Each request (the first one and each hop) is one of the requests of the run's share. A
 *   link that runs out of requests in the middle gets no result: it keeps its old status and
 *   is checked first on the next day.
 *
 * The result is `classify()` of shared/health.ts, with the count of hops: a status, an HTTP
 * status, and a fixed reason. Nothing else of an answer is kept.
 */

/** The time limit of one request (Q111). */
export const HEALTH_REQUEST_MS = 5_000;

/** The time limit of one link, its hops included. */
export const HEALTH_LINK_MS = 15_000;

/** The statuses of a redirect that a check follows. Other `3xx` statuses are `unknown`. */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * A check that has a result, or one that stopped without a result: the share of requests of the
 * run was used up (`requests`), or the invocation had no request left (`limit`).
 */
export type CheckDone = { result: CheckResult } | { stopped: "requests" | "limit" };

export interface CheckOptions {
  /** The hostnames of this install: no check goes there (a check would record a click). */
  hosts: readonly string[];
  /** Takes one request of the run's share. False when none is left. */
  takeRequest(): boolean;
  runtime: OutboundRuntime;
  /** The clock of the run, for the time limit of a link. */
  clock(): number;
}

function done(answer: Parameters<typeof classify>[0], hops: number): CheckDone {
  return { result: { ...classify(answer), hops } };
}

/** The URL of a `Location` header, resolved against the URL that answered, or null. */
function nextUrl(location: string | null, base: string): string | null {
  if (location === null || location.trim() === "") return null;
  try {
    return new URL(location, base).href;
  } catch {
    return null;
  }
}

/** Checks one destination. Never throws. */
export async function checkDestination(destination: string, o: CheckOptions): Promise<CheckDone> {
  const first = checkRequestUrl(destination, o.hosts);
  if (!first.ok) return done({ reason: first.reason }, 0);
  let url = first.url;
  let hops = 0;
  const started = o.clock();
  for (;;) {
    const left = HEALTH_LINK_MS - (o.clock() - started);
    if (left <= 0) return done({ reason: "timeout" }, hops);
    if (!o.takeRequest()) return { stopped: "requests" };
    const answer = await sendOutbound(
      { kind: "health", url, timeoutMs: Math.min(HEALTH_REQUEST_MS, left) },
      o.runtime,
    );
    if (!answer.ok) {
      if (answer.code === "limit") return { stopped: "limit" };
      const reason: HealthReason = answer.code === "timeout" ? "timeout" : "network";
      return done({ reason }, hops);
    }
    if (!REDIRECTS.has(answer.status)) return done({ status: answer.status }, hops);
    // A redirect: more than HEALTH_MAX_HOPS, or one without a usable Location, is a failed check.
    if (hops >= HEALTH_MAX_HOPS) return done({ reason: "redirects" }, hops);
    const next = nextUrl(answer.location, url);
    if (next === null) return done({ reason: "redirects" }, hops);
    const checked = checkRequestUrl(next, o.hosts);
    if (!checked.ok) return done({ reason: checked.reason }, hops);
    url = checked.url;
    hops += 1;
  }
}
