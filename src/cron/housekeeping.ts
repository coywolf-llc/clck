import { deleteExpiredChallenges } from "../db/auth-challenges";
import { deleteExpiredSessions } from "../db/sessions";
import { deleteExpiredTrustedBrowsers } from "../db/trusted-browsers";
import { deleteOldUsage } from "../db/write-usage";
import type { Job, StepCode } from "./job";

/**
 * Housekeeping (docs/plan-phase-2.md, Task 4, step 7), one batch: expired sessions, trusted
 * browsers, and sign-in challenges, and `write_usage` rows older than `USAGE_KEEP_DAYS`.
 * The sign-in path no longer deletes expired rows. Every read checks `expires_at`, so an
 * expired row works for nothing until it is deleted.
 */

/** Days of `write_usage` rows to keep. */
export const USAGE_KEEP_DAYS = 35;

/** The calls that the step after the housekeeping needs: status 1. */
export const CALLS_AFTER_HOUSEKEEPING = 1;

export async function housekeeping(job: Job, now: number): Promise<StepCode> {
  if (!job.canCall(1, CALLS_AFTER_HOUSEKEEPING)) return "calls";
  const { db } = job;
  await job.batch([
    deleteExpiredSessions(db, now),
    deleteExpiredTrustedBrowsers(db, now),
    deleteExpiredChallenges(db, now),
    deleteOldUsage(db, job.today - USAGE_KEEP_DAYS),
  ]);
  return "ok";
}
