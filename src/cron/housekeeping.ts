import { DAY_MS } from "../../shared/day";
import { INVITE_KEEP_MS } from "../auth/invites";
import { deleteExpiredChallenges } from "../db/auth-challenges";
import { deleteOldInvites } from "../db/invites";
import { insertMissingLinkTotals } from "../db/links";
import { deleteExpiredSessions } from "../db/sessions";
import { deleteExpiredTrustedBrowsers } from "../db/trusted-browsers";
import { deleteFinishedStatement } from "../db/webhook-deliveries";
import { deleteOldUsage } from "../db/write-usage";
import type { Job, StepCode } from "./job";

/**
 * Housekeeping (docs/plan-phase-2.md, Task 4, step 7), one batch: expired sessions, trusted
 * browsers, and sign-in challenges, invites that expired more than 30 days ago (Q45, open or
 * not; their audit events stay), and `write_usage` rows older than `USAGE_KEEP_DAYS`.
 * The sign-in path no longer deletes expired rows. Every read checks `expires_at`, so an
 * expired row works for nothing until it is deleted.
 *
 * The same batch gives a `link_totals` row to links of the last `TOTALS_FILL_DAYS` days
 * that have none (a link that the Worker of an older release made during an update), within
 * what is left of the write budget. So such a link shows in the order "Clicks, all time"
 * after the next run.
 *
 * It also deletes webhook deliveries `DELIVERY_KEEP_DAYS` days after they finished
 * (docs/plan-phase-3.md, section 3, "Delivery", step 12), with what the budget has left after
 * the `link_totals` rows, oldest first. Open deliveries stay.
 */

/** Days back that the job looks for links without a `link_totals` row. */
export const TOTALS_FILL_DAYS = 3;

/** The most links that one run gives a `link_totals` row. */
export const TOTALS_FILL_LIMIT = 2_000;

/** Rows that one new `link_totals` row writes: the row and its index row. */
const TOTALS_ROWS = 2;

/** Days of `write_usage` rows to keep. */
export const USAGE_KEEP_DAYS = 35;

/** Days that a finished webhook delivery is kept, for the list of the last 20 in the admin. */
export const DELIVERY_KEEP_DAYS = 7;

/** The most finished deliveries that one run deletes. The rest wait for the next run. */
export const DELIVERY_DELETE_LIMIT = 5_000;

/**
 * Rows that the delete of one delivery can write: the row and its row in the index
 * `webhook_deliveries_recent`. (The local D1 counts one.)
 */
const DELIVERY_DELETE_ROWS = 2;

/** The calls that the step after the housekeeping needs: status 1. */
export const CALLS_AFTER_HOUSEKEEPING = 1;

export async function housekeeping(job: Job, now: number): Promise<StepCode> {
  if (!job.canCall(1, CALLS_AFTER_HOUSEKEEPING)) return "calls";
  const { db } = job;
  const fill = Math.min(TOTALS_FILL_LIMIT, Math.floor(job.rowsLeft() / TOTALS_ROWS));
  const deliveries = Math.min(
    DELIVERY_DELETE_LIMIT,
    Math.floor((job.rowsLeft() - Math.max(0, fill) * TOTALS_ROWS) / DELIVERY_DELETE_ROWS),
  );
  await job.batch([
    ...(fill > 0 ? [insertMissingLinkTotals(db, now - TOTALS_FILL_DAYS * DAY_MS, fill)] : []),
    ...(deliveries > 0
      ? [deleteFinishedStatement(db, now - DELIVERY_KEEP_DAYS * DAY_MS, deliveries)]
      : []),
    deleteExpiredSessions(db, now),
    deleteExpiredTrustedBrowsers(db, now),
    deleteExpiredChallenges(db, now),
    deleteOldInvites(db, now - INVITE_KEEP_MS),
    deleteOldUsage(db, job.today - USAGE_KEEP_DAYS),
  ]);
  return "ok";
}
