import { DAY_MS } from "../../shared/day";
import { INVITE_KEEP_MS } from "../auth/invites";
import { deleteExpiredChallenges } from "../db/auth-challenges";
import { deleteOldInvites } from "../db/invites";
import { insertMissingLinkTotals } from "../db/links";
import {
  CODE_CLEAR_ROWS,
  clearUsedCodes,
  deleteEndedGrants,
  ENDED_GRANT_KEEP_MS,
  type EndedGrantCount,
  endedGrantTurn,
  GRANT_DELETE_ROWS,
  JOB_CODES_PER_DOMAIN,
  JOB_CODES_PER_RUN,
  JOB_GRANTS_PER_DOMAIN,
  JOB_GRANTS_PER_RUN,
} from "../db/oauth-grants";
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
 * It also deletes app grants (OAuth) a day after they ended (docs/plan-phase-6.md, Task 14):
 * one statement for each domain of the run's turn, at most `JOB_GRANTS_PER_DOMAIN` grants a
 * domain and `JOB_GRANTS_PER_RUN` a run, oldest first, `GRANT_DELETE_ROWS` planned for each,
 * within what is left of the budget. The domains and their counts come from the first call of
 * the run (`endedGrantsRead()`), so the step makes no call of its own, and the rows it plans
 * are for grants that are there. So the grants are planned first, and the `link_totals` rows
 * (planned for the most links, and nearly always none) get what is left after them. The rest
 * waits for the next run.
 *
 * The same read counts the grants that still hold the hash of a code that was exchanged and
 * expired a day ago or more (Phase 6 review, O3: a refresh keeps the code while it lives, so a
 * second use ends the grant). The step clears them after the deletes, planned in the same way.
 *
 * Then it deletes webhook deliveries `DELIVERY_KEEP_DAYS` days after they finished
 * (docs/plan-phase-3.md, section 3, "Delivery", step 12), with what the budget has left after
 * that, oldest first. Open deliveries stay.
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

/** The grants that ended, as the first call of the run read them. */
export interface EndedGrants {
  /** The line of the run: a grant whose end is before it is deleted. */
  before: number;
  /** The domains of the run's turn that have such grants, in the order of the turn. */
  domains: readonly EndedGrantCount[];
}

/** No grant to delete (the first call of the run failed, or a test). */
export const NO_ENDED_GRANTS: EndedGrants = { before: 0, domains: [] };

/**
 * The read of the grants that ended a day ago or more, for the first call of a run (with the
 * start of `cron_status`). `take()` turns its result into `EndedGrants`.
 */
export function endedGrantsRead(
  job: Job,
  startedAt: number,
): { statement: D1PreparedStatement; take: (result: D1Result | undefined) => EndedGrants } {
  const before = startedAt - ENDED_GRANT_KEEP_MS;
  return {
    statement: endedGrantTurn(job.db, before, job.today),
    take: (result) => ({
      before,
      domains: ((result?.results ?? []) as EndedGrantCount[])
        .map((r) => ({ ...r, codes: Number.isSafeInteger(r.codes) ? r.codes : 0 }))
        .filter(
          (r) =>
            Number.isSafeInteger(r.domain_id) &&
            Number.isSafeInteger(r.n) &&
            (r.n > 0 || r.codes > 0),
        ),
    }),
  };
}

/**
 * The grants to delete on each domain: the domains in the order of the turn, at most
 * `JOB_GRANTS_PER_DOMAIN` on one domain, `JOB_GRANTS_PER_RUN` in all, and only as many as
 * `rows` pays for at `GRANT_DELETE_ROWS` each. `rows` is `Infinity` without a budget.
 */
export function planGrantDeletes(
  domains: readonly Pick<EndedGrantCount, "domain_id" | "n">[],
  rows: number,
): { domainId: number; n: number }[] {
  let left = Math.min(JOB_GRANTS_PER_RUN, Math.floor(Math.max(0, rows) / GRANT_DELETE_ROWS));
  const plan: { domainId: number; n: number }[] = [];
  for (const d of domains) {
    if (left <= 0) break;
    const n = Math.min(d.n, JOB_GRANTS_PER_DOMAIN, left);
    if (n <= 0) continue;
    plan.push({ domainId: d.domain_id, n });
    left -= n;
  }
  return plan;
}

/**
 * The used codes to clear on each domain (Phase 6 review, O3), planned as the grant deletes:
 * at most `JOB_CODES_PER_DOMAIN` on one domain, `JOB_CODES_PER_RUN` in all, and only as many
 * as `rows` pays for at `CODE_CLEAR_ROWS` each.
 */
export function planCodeClears(
  domains: readonly Pick<EndedGrantCount, "domain_id" | "codes">[],
  rows: number,
): { domainId: number; n: number }[] {
  let left = Math.min(JOB_CODES_PER_RUN, Math.floor(Math.max(0, rows) / CODE_CLEAR_ROWS));
  const plan: { domainId: number; n: number }[] = [];
  for (const d of domains) {
    if (left <= 0) break;
    const n = Math.min(d.codes, JOB_CODES_PER_DOMAIN, left);
    if (n <= 0) continue;
    plan.push({ domainId: d.domain_id, n });
    left -= n;
  }
  return plan;
}

export async function housekeeping(
  job: Job,
  now: number,
  grants: EndedGrants = NO_ENDED_GRANTS,
): Promise<StepCode> {
  if (!job.canCall(1, CALLS_AFTER_HOUSEKEEPING)) return "calls";
  const { db } = job;
  const ended = planGrantDeletes(grants.domains, job.rowsLeft());
  const afterEnded = job.rowsLeft() - ended.reduce((sum, d) => sum + d.n * GRANT_DELETE_ROWS, 0);
  const codes = planCodeClears(grants.domains, afterEnded);
  const afterGrants = afterEnded - codes.reduce((sum, d) => sum + d.n * CODE_CLEAR_ROWS, 0);
  const fill = Math.min(TOTALS_FILL_LIMIT, Math.floor(afterGrants / TOTALS_ROWS));
  const deliveries = Math.min(
    DELIVERY_DELETE_LIMIT,
    Math.floor((afterGrants - Math.max(0, fill) * TOTALS_ROWS) / DELIVERY_DELETE_ROWS),
  );
  await job.batch([
    ...ended.map((d) => deleteEndedGrants(db, d.domainId, grants.before, d.n)),
    ...codes.map((d) => clearUsedCodes(db, d.domainId, grants.before, d.n)),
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
