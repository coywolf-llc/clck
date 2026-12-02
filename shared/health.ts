/**
 * Link health: the status names, the reasons, and `classify()`, which turns the answer of a
 * check into a status (docs/plan-phase-4.md, section 3, "Link health", Q111). The checks run
 * (src/health/), the APIs, and the admin use this one file. A stored result is always a
 * fixed code or a number: an HTTP status, a count of hops, a status name, a reason from the
 * lists below. Never a response body, a `Location` header, or an error message.
 *
 * No runtime APIs, so the Worker, the admin, and Node.js load this file.
 */

import { CHECK_URL_REASONS, type CheckUrlReason } from "./check-url.ts";

/**
 * `links.health_status`: `ok`, `failing` (one failed check), `broken` (two failed checks in a
 * row), or `unknown` (the answer does not say, or the destination cannot be checked). NULL
 * means never checked. The column has no CHECK list.
 */
export const HEALTH_STATUSES = ["ok", "failing", "broken", "unknown"] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

/** The values of the `health` filter: a status, or `unchecked` for a link with NULL. */
export const HEALTH_FILTERS = [...HEALTH_STATUSES, "unchecked"] as const;
export type HealthFilter = (typeof HEALTH_FILTERS)[number];

/** The most redirects that a check follows. One more is the reason `redirects`. */
export const HEALTH_MAX_HOPS = 5;

/**
 * Reasons of a check without an HTTP status that count as a failed check: no answer (DNS,
 * connection, TLS), the time limit, or more than `HEALTH_MAX_HOPS` hops, or a `3xx` without
 * a usable `Location`.
 */
export const FAILED_REASONS = ["network", "timeout", "redirects"] as const;
export type FailedReason = (typeof FAILED_REASONS)[number];

/**
 * Every value of `links.health_reason`: a failed reason, or a rule of shared/check-url.ts
 * that the destination or a hop broke (the status is then `unknown`).
 */
export const HEALTH_REASONS = [...FAILED_REASONS, ...CHECK_URL_REASONS] as const;
export type HealthReason = FailedReason | CheckUrlReason;

/** What one check found: the HTTP status of the last answer, or a reason without one. */
export type CheckAnswer = { status: number } | { reason: HealthReason };

/** What a check counts as. */
export type CheckOutcome = "ok" | "failed" | "unknown";

/** The result of `classify()`: what it counts as, and the values that are stored. */
export interface Classified {
  outcome: CheckOutcome;
  /** The last HTTP status, or null. */
  code: number | null;
  /** A fixed reason when there is no HTTP status, or null. */
  reason: HealthReason | null;
}

/** The result of the check of one destination: `classify()` and the hops that it followed. */
export interface CheckResult extends Classified {
  hops: number;
}

/**
 * What a check counts as:
 *
 * | Answer | Counts as |
 * |---|---|
 * | `2xx` | `ok` |
 * | `404`, `410`, `5xx` | a failed check |
 * | No answer (`network`), the time limit (`timeout`) | a failed check, with the reason |
 * | More than 5 hops, or a `3xx` without a usable `Location` (`redirects`) | a failed check |
 * | Every other status (`401`, `403`, `405`, `406`, `429`, `451`, …) | `unknown` |
 * | A URL that breaks a rule of shared/check-url.ts | `unknown`, with the reason |
 *
 * Many sites refuse requests that are not from a browser, so a refusal is not a broken page.
 * A value that is not a known status or reason is `unknown`.
 */
export function classify(answer: CheckAnswer): Classified {
  if ("status" in answer) {
    const status = answer.status;
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      return { outcome: "unknown", code: null, reason: null };
    }
    if (status >= 200 && status <= 299) return { outcome: "ok", code: status, reason: null };
    if (status === 404 || status === 410 || status >= 500) {
      return { outcome: "failed", code: status, reason: null };
    }
    return { outcome: "unknown", code: status, reason: null };
  }
  const reason = answer.reason;
  if ((FAILED_REASONS as readonly string[]).includes(reason)) {
    return { outcome: "failed", code: null, reason };
  }
  if ((CHECK_URL_REASONS as readonly string[]).includes(reason)) {
    return { outcome: "unknown", code: null, reason };
  }
  return { outcome: "unknown", code: null, reason: null };
}

/**
 * The status and the count of failed checks in a row after one check. One failed check is
 * `failing`, and a second one in a row is `broken`, so one bad minute of a site does not show
 * a link as broken. `ok` and `unknown` start the count again at 0.
 */
export function nextHealth(
  failsBefore: number,
  outcome: CheckOutcome,
): { status: HealthStatus; fails: number } {
  if (outcome === "ok") return { status: "ok", fails: 0 };
  if (outcome === "unknown") return { status: "unknown", fails: 0 };
  const fails = Math.max(0, Math.trunc(failsBefore) || 0) + 1;
  return { status: fails >= 2 ? "broken" : "failing", fails };
}
