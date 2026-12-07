import {
  clearStorageWarning,
  cronStatusEnd,
  cronStatusStart,
  setStorageWarning,
} from "../db/stats";
import type { Job, StepCode } from "./job";
import type { StorageWarning } from "./storage";

/**
 * `cron_status` (docs/plan-phase-2.md, Task 4, steps 1 and 9). Observability is off and the
 * job logs nothing, so this setting is how the owner sees a job that fails or falls behind.
 * The value is JSON with only times, numbers, and fixed codes, never an error message,
 * because a message can hold data.
 */

/** The steps that have a code, in the order they run. */
export const STEPS = ["salts", "rollup", "prune", "storage", "webhooks", "housekeeping"] as const;
export type Step = (typeof STEPS)[number];
export type StepCodes = Record<Step, StepCode>;

/** The stored value of `cron_status` (settings, domain_id 0). */
export interface CronStatus {
  /** When the last run started. After `ended_at` while a run is going, or when it died. */
  started_at: number;
  /** When the last run ended. */
  ended_at?: number;
  /** The end of the last run in which every step had the code `ok`. Null before that. */
  last_ok_at?: number | null;
  /** The largest lag over all domains: today minus the oldest day that is not rolled up. */
  lag_days?: number;
  steps?: StepCodes;
  /** Webhook deliveries that are still due after the run (src/cron/webhooks.ts). */
  webhooks_due?: number;
  /** Webhook deliveries that expired or failed for the last time in the run. */
  webhooks_failed?: number;
  /** Domain-days whose click-threshold events were cut at `THRESHOLD_EVENTS_MAX`. */
  thresholds_capped?: number;
}

/** The webhook numbers of a run. Each step adds to them, also when it fails later. */
export interface RunCounts {
  webhooksFailed: number;
  thresholdsCapped: number;
}

/** The storage warning (settings, domain_id 0) for the admin. */
export interface StorageWarningValue {
  /** When the job found the size above the guard. */
  at: number;
  /** `meta.size_after` in bytes. */
  size_bytes: number;
  /** `STORAGE_GUARD_MB` at that time. */
  guard_mb: number;
}

/**
 * The first call of a run: the start time. `reads` go into the same call, so a later step that
 * needs them makes no call of its own (the grants that ended, src/cron/housekeeping.ts). Returns
 * the results of `reads`.
 */
export async function writeStart(
  job: Job,
  startedAt: number,
  reads: D1PreparedStatement[] = [],
): Promise<D1Result[]> {
  const [, ...results] = await job.batch([cronStatusStart(job.db, startedAt), ...reads]);
  return results;
}

/**
 * The last call of a run: the storage warning, the status, and the count of rows written.
 * `webhooksAt` is the time of the run's webhook claims, for `webhooks_due`.
 */
export async function writeEnd(
  job: Job,
  s: {
    startedAt: number;
    endedAt: number;
    steps: StepCodes;
    warning: StorageWarning;
    webhooksAt: number;
    counts: RunCounts;
  },
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (s.warning === "clear") statements.push(clearStorageWarning(job.db));
  else if (s.warning !== "keep") {
    const value: StorageWarningValue = {
      at: s.endedAt,
      size_bytes: s.warning.sizeBytes,
      guard_mb: job.config.storageGuardMb,
    };
    statements.push(setStorageWarning(job.db, JSON.stringify(value)));
  }
  const steps: StepCodes = Object.fromEntries(STEPS.map((k) => [k, s.steps[k]])) as StepCodes;
  statements.push(
    cronStatusEnd(job.db, {
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      allOk: STEPS.every((k) => steps[k] === "ok"),
      today: job.today,
      stepsJson: JSON.stringify(steps),
      webhooksAt: s.webhooksAt,
      webhooksFailed: s.counts.webhooksFailed,
      thresholdsCapped: s.counts.thresholdsCapped,
    }),
  );
  await job.batch(statements, true);
}

/*
 * `checks_status` (docs/plan-phase-4.md, section 3, "The checks run"): the status of the
 * second Cron Trigger. The same rules as `cron_status`: only times, numbers, and fixed codes.
 */

/** The steps of the checks run that have a code, in the order they run. */
export const CHECK_STEPS = ["fathom", "safety", "health", "fathom_old"] as const;
export type CheckStep = (typeof CHECK_STEPS)[number];

/**
 * The code of a step of the checks run:
 * - `ok`: the step did its share.
 * - `off`: the secret of the step is not set, or `LINK_HEALTH` is `off`.
 * - `budget`: the write budget had no room for its rows. The rest waits for the next day.
 * - `calls`: the run had no D1 call left for it.
 * - `late`: the time of the run was up and work was left (the Paid plan values).
 * - `limit`: the invocation had no request to other hosts left.
 * - `auth`: the service refused the key or the token.
 * - `rate`: the service answered `429`.
 * - `error`: another failure of the service.
 * - `d1_error`: D1 refused a query.
 * - `share`: work waits, and the share of the run had no room for it. For `safety`: a link
 *   needs more hashes than the share, and the share is lower after a run that was ended, so the
 *   link waits for a run with the full share. For `fathom_old`: the Fathom answers of the run
 *   left no bytes for older days.
 * - `too_large`: a link has more Safe Browsing hashes than one link may have, so it is never
 *   checked. The other links were checked.
 */
export const CHECK_CODES = [
  "ok",
  "off",
  "budget",
  "calls",
  "late",
  "limit",
  "auth",
  "rate",
  "error",
  "d1_error",
  "share",
  "too_large",
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];
export type CheckCodes = Record<CheckStep, CheckCode>;

/** The numbers of one checks run. */
export interface ChecksCounts {
  /** Requests to other hosts that the run sent, the update check included. */
  requests: number;
  /**
   * Requests that the sender refused to send, so nothing left the Worker: a Safe Browsing key
   * that cannot go in a header. They are not in `requests`.
   */
  refused: number;
  /** Health requests: first requests and hops. */
  health_requests: number;
  /** Links that got a health result. */
  links_checked: number;
  /** Links that became `broken` in the run. */
  links_broken: number;
  /** Safe Browsing hashes of the run. */
  safety_hashes: number;
  /** Links that got a Safe Browsing result in the run. */
  safety_checked: number;
  /** Links that the run flagged (they were not flagged before). */
  links_flagged: number;
  /** Flagged links of the install after the run (Safe Browsing on only). */
  flagged_total: number;
  /**
   * Links of the install that are `pending` for more than 24 hours after the run: they get the
   * "not checked yet" page (Q116). Counted among the links that the run read, so it is a lower
   * bound when `pending_old_more` is 1.
   */
  pending_old: number;
  /** 1 when more links may be `pending` for more than 24 hours than `pending_old` says. */
  pending_old_more: number;
  /** Fathom API calls that the run sent. */
  fathom_calls: number;
  /** Days of Fathom numbers that the run stored (a day of each domain counts one time). */
  fathom_days: number;
}

export function emptyCounts(): ChecksCounts {
  return {
    requests: 0,
    refused: 0,
    health_requests: 0,
    links_checked: 0,
    links_broken: 0,
    safety_hashes: 0,
    safety_checked: 0,
    links_flagged: 0,
    flagged_total: 0,
    pending_old: 0,
    pending_old_more: 0,
    fathom_calls: 0,
    fathom_days: 0,
  };
}

/** The stored value of `checks_status` (settings, domain_id 0). */
export interface ChecksStatus {
  /** When the last run started. After `ended_at` while a run is going, or when it died. */
  started_at: number;
  ended_at?: number;
  /** The end of the last run in which every step had the code `ok` or `off`. */
  last_ok_at?: number | null;
  /** The health share (requests) and the safety share (hashes) of the last run. */
  health_share?: number;
  safety_share?: number;
  steps?: CheckCodes;
  counts?: ChecksCounts;
}

/** True when every step of a checks run ended with `ok` or `off`. */
export function checksAllOk(steps: CheckCodes): boolean {
  return CHECK_STEPS.every((k) => steps[k] === "ok" || steps[k] === "off");
}
