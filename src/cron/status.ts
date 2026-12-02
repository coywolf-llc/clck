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

export async function writeStart(job: Job, startedAt: number): Promise<void> {
  await job.batch([cronStatusStart(job.db, startedAt)]);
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
