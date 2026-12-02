import { jobWebhookRounds, jobWebhookSends } from "../budget";
import { dueCountStatement, expireStatement } from "../db/webhook-deliveries";
import type { AppEnv } from "../env";
import { DELIVERY_ROWS, runRound, type WebhookRuntime, webhookRuntime } from "../webhooks/deliver";
import type { Job, StepCode } from "./job";
import type { RunCounts } from "./status";

/**
 * The webhook step of the daily job (spec section 13, step 6; docs/plan-phase-3.md, section 3,
 * "Delivery", step 9; Q83, Q87). It runs after the storage guard and before the housekeeping.
 *
 * - One claim for the whole install, oldest first over all domains (`runRound()` in
 *   src/webhooks/deliver.ts with the scope `install`), so a domain with many rows cannot use
 *   the calls of the run, and no loop over domains is needed.
 * - A round is 3 D1 calls (claim, read, results) and at most `jobWebhookSends()` sends. With
 *   a write budget (the Free plan values) the run makes one round of
 *   `JOB_WEBHOOK_SENDS_FREE` sends, which keeps the CPU time of the run inside the Free plan
 *   (src/budget.ts). Without one (`D1_WRITE_BUDGET=0`), up to `jobWebhookRounds()` rounds of
 *   `JOB_WEBHOOK_SENDS` while D1 calls are left. A round starts only in the first
 *   `ROUND_START_MS` of the run, so the run ends inside the wall time of a scheduled Worker.
 * - The write budget comes first: `DELIVERY_ROWS` rows for each send, from what is left for
 *   the job after the room for today's clicks (`Job.rowsLeft()`). The rows are counted in
 *   `cron_rows`, not in `api_rows`.
 * - The first claim batch also sets deliveries whose first attempt is more than 3 days old to
 *   `failed` with the code `expired` (within the budget), and reads the number of due rows
 *   before the claim, so the rows that are left after the claim are known.
 * - Every claim of the run uses one time, `at` (the start of the run). The Cron Trigger
 *   starts the run at the same time each day, so the attempts of the job are exactly one day
 *   apart, and an event that only the job sends gets 4 attempts on 4 days before it expires.
 *   The signature has the real time.
 *
 * Codes: `ok` (nothing due is left), `budget`, `calls`, or `late` (the rounds of the run or
 * their time are used up) when due rows are left. `cron_status` gets the number of rows that
 * are still due (`webhooks_due`) and of the rows that failed for the last time in the run
 * (`counts.webhooksFailed`). Only numbers and fixed codes are stored. Nothing is logged.
 */

/** The calls that the steps after the webhooks need: housekeeping 1, status 1. */
export const CALLS_AFTER_WEBHOOKS = 2;

/** The D1 calls of one round: the claim, the read, and the results. */
export const CALLS_PER_ROUND = 3;

/**
 * A round starts only this long after the start of the run. A round takes at most
 * `JOB_WEBHOOK_SENDS` sends of 5 seconds one after the other (all to one webhook), so the run
 * ends well inside the 15 minutes of wall time of a scheduled Worker.
 */
export const ROUND_START_MS = 8 * 60_000;

/** Rows that the expiry of one delivery writes: the row and its row in the index of open rows. */
export const EXPIRE_ROWS = 2;

/** The most deliveries that one run sets to `expired`. The rest wait for the next run. */
export const EXPIRE_LIMIT = 1_000;

/** The runtime of the job: one time for its claims, the real time for the signature. */
export function jobRuntime(at: number, base: WebhookRuntime = webhookRuntime): WebhookRuntime {
  return {
    now: () => at,
    signedAt: () => Date.now(),
    bytes: (n) => base.bytes(n),
    fetch: (url, init) => base.fetch(url, init),
  };
}

function countOf(result: D1Result | undefined): number {
  const n = (result?.results[0] as { due?: unknown } | undefined)?.due;
  return typeof n === "number" ? n : 0;
}

/**
 * Runs the step. `at` is the time of the claims (the start of the run), `clock` the run's
 * clock for the time limit. Adds the rows that failed for the last time to `counts`, also
 * when a later call fails.
 */
export async function sendWebhooks(
  job: Job,
  env: AppEnv,
  at: number,
  clock: () => number,
  counts: RunCounts,
  runtime: WebhookRuntime = jobRuntime(at),
): Promise<StepCode> {
  const { db } = job;
  const rounds = jobWebhookRounds(job.config);
  const sends = jobWebhookSends(job.config);
  /** Due rows after the last round, or null before a round. */
  let left: number | null = null;
  let stop: StepCode = "ok";
  /** True when the budget made the last round smaller than `sends`. */
  let cut = false;
  for (let round = 0; left !== 0; round++) {
    const fit = Math.floor(job.rowsLeft() / DELIVERY_ROWS);
    if (fit < 1) {
      stop = "budget";
      break;
    }
    if (round >= rounds || clock() - at > ROUND_START_MS) {
      stop = cut ? "budget" : "late";
      break;
    }
    if (!job.canCall(CALLS_PER_ROUND, CALLS_AFTER_WEBHOOKS)) {
      stop = cut ? "budget" : "calls";
      break;
    }
    const limit = Math.min(sends, fit);
    cut = fit < sends;
    // The first round also expires old rows, with what the budget has left after the sends.
    const expire =
      round === 0
        ? Math.min(EXPIRE_LIMIT, Math.floor((job.rowsLeft() - limit * DELIVERY_ROWS) / EXPIRE_ROWS))
        : 0;
    const before = [
      ...(expire > 0 ? [expireStatement(db, "install", at, expire)] : []),
      dueCountStatement(db, "install", at),
    ];
    const result = await runRound(env, (s) => job.batch(s), {
      scope: "install",
      limit,
      // The job has minutes, not the 30 seconds of a request: no smaller share for a webhook.
      perWebhook: limit,
      // The budget was checked above, against the rows that are left for the job.
      budget: 0,
      countApiRows: false,
      before,
      runtime,
    });
    const expired = expire > 0 ? (result.before[0]?.results.length ?? 0) : 0;
    counts.webhooksFailed += expired + result.outcomes.filter((o) => o.status === "failed").length;
    left = Math.max(0, countOf(result.before[result.before.length - 1]) - result.claimed);
  }
  if (left === null) {
    // No round ran: whether rows wait decides the code.
    if (!job.canCall(1, CALLS_AFTER_WEBHOOKS)) return "calls";
    const [due] = await job.batch([dueCountStatement(db, "install", at)]);
    left = countOf(due);
  }
  return left > 0 ? stop : "ok";
}
