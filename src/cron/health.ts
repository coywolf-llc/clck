import type { CheckResult } from "../../shared/health";
import type { UsageNumbers } from "../budget";
import { type HealthLink, healthListStatement } from "../db/links";
import { readUsage } from "../db/write-usage";
import { checkDestination } from "../health/check";
import { becameBroken, HEALTH_RESULT_ROWS, resultRow, resultStatement } from "../health/service";
import type { ChecksContext } from "./checks";
import type { CheckCode } from "./status";

/**
 * The health step of the checks run (docs/plan-phase-4.md, section 3, "Link health", Q111,
 * Q112, Q128). It runs only with `LINK_HEALTH` on.
 *
 * - The links come from the start batch of the run: not deleted, not expired, never checked or
 *   queued first, then `failing`, then the oldest check (`healthListStatement()`).
 * - Links with the same destination are checked one time in a run, and each gets the result.
 * - The links are checked in chunks: up to `ChecksLimits.chunk` links (10 with the Free plan
 *   values, 25 with the Paid plan values), up to `HEALTH_PARALLEL` destinations at the same time.
 *   Each chunk is written with one D1 call before the next chunk starts, so a run that
 *   Cloudflare ends loses at most one chunk.
 * - Before each chunk: the time of the run (no new chunk after `ChecksLimits.windowMs`, code
 *   `late`), the D1 calls (`calls`), and the write budget: 2 rows for each link of the chunk,
 *   from `Job.rowsLeft()` (`budget`). A link is started only while the health share of the run
 *   has requests left. When the share is used up, the step ends with `ok`.
 * - A request that fails because the invocation has no requests left ends the step with
 *   `limit`. The links that were in the middle keep their old result.
 * - With the Paid plan values (`D1_WRITE_BUDGET=0`), the links are read again, 1,000 at a time,
 *   while time, calls, and requests are left. Each read reads every link of the install. With
 *   the Free plan values, the run reads the links one time.
 *
 * Only the status, the last HTTP status, the hops, a fixed reason, and the time are stored.
 */

/** Destinations checked at the same time. A Worker can wait for 6 connections at a time. */
export const HEALTH_PARALLEL = 5;

/** The calls that the steps after the health step need: Fathom's older days 1, the end 1. */
export const CALLS_AFTER_HEALTH = 2;

function key(link: HealthLink): string {
  return `${link.domain_id}:${link.id}`;
}

/** Runs the health step on the links of the start batch. */
export async function healthStep(ctx: ChecksContext, firstPage: HealthLink[]): Promise<CheckCode> {
  const { job, limits, runtime, counts } = ctx;
  let left = ctx.shares.health;
  const takeRequest = (): boolean => {
    if (left <= 0) return false;
    left -= 1;
    counts.health_requests += 1;
    counts.requests += 1;
    return true;
  };
  const clock = () => runtime.clock();
  const late = () => clock() - ctx.startedAt > limits.windowMs;
  /** Links that this run has taken: a later page does not take them again. */
  const seen = new Set<string>();
  /** The result of each destination that this run checked. */
  const known = new Map<string, CheckResult>();
  const paging = ctx.config.d1WriteBudget === 0;

  let page = firstPage;
  for (;;) {
    // The links of the page that are new to the run, grouped by destination, in order.
    const groups = new Map<string, HealthLink[]>();
    for (const link of page) {
      if (seen.has(key(link))) continue;
      seen.add(key(link));
      const list = groups.get(link.destination);
      if (list) list.push(link);
      else groups.set(link.destination, [link]);
    }
    const queue = [...groups.entries()];
    while (queue.length > 0) {
      const [nextDestination] = queue[0] as [string, HealthLink[]];
      // The share is used up: the links that are left wait for the next run.
      if (left <= 0 && !known.has(nextDestination)) return "ok";
      if (late()) return "late";
      if (!job.canCall(1, CALLS_AFTER_HEALTH)) return "calls";
      // The links of the chunk: whole destinations, within the chunk size and the budget.
      const fit = Math.floor(job.rowsLeft() / HEALTH_RESULT_ROWS);
      const firstLinks = (queue[0] as [string, HealthLink[]])[1].length;
      if (fit < firstLinks) return "budget";
      const max = Math.max(firstLinks, Math.min(limits.chunk, fit));
      const chunk: [string, HealthLink[]][] = [];
      let links = 0;
      while (queue.length > 0) {
        const next = queue[0] as [string, HealthLink[]];
        if (chunk.length > 0 && links + next[1].length > max) break;
        chunk.push(next);
        queue.shift();
        links += next[1].length;
      }

      // The checks of the chunk, up to HEALTH_PARALLEL destinations at a time.
      const todo = chunk.map(([d]) => d).filter((d) => !known.has(d));
      let stopped: "requests" | "limit" | null = null;
      const workers = Array.from({ length: Math.min(HEALTH_PARALLEL, todo.length) }, async () => {
        for (let d = todo.shift(); d !== undefined && stopped !== "limit"; d = todo.shift()) {
          const outcome = await checkDestination(d, {
            hosts: ctx.hosts,
            takeRequest,
            runtime: runtime.outbound,
            clock,
          });
          if ("stopped" in outcome) {
            if (outcome.stopped === "limit" || stopped === null) stopped = outcome.stopped;
          } else {
            known.set(d, outcome.result);
          }
        }
      });
      await Promise.all(workers);

      // One D1 call for the results of the chunk.
      const at = clock();
      const rows = chunk.flatMap(([d, list]) => {
        const result = known.get(d);
        return result ? list.map((link) => ({ link, row: resultRow(link, result, at) })) : [];
      });
      if (rows.length > 0) {
        const written = await job.batch(rows.map((r) => resultStatement(job.db, r.row)));
        rows.forEach((r, i) => {
          if ((written[i]?.meta?.changes ?? 0) === 0) return;
          counts.links_checked += 1;
          if (becameBroken(r.link, r.row.status)) counts.links_broken += 1;
        });
      }
      if (stopped === "limit") return "limit";
      if (stopped === "requests") return "ok";
    }

    // The next page: only without a write budget, while the run has time, calls, and requests.
    if (!paging || page.length < limits.page || left <= 0) return "ok";
    if (late()) return "late";
    if (!job.canCall(1, CALLS_AFTER_HEALTH)) return "calls";
    const [list, usage] = await job.batch([
      healthListStatement(job.db, ctx.startedAt, limits.page),
      readUsage(job.db, job.today),
    ]);
    job.setUsage((usage?.results[0] as UsageNumbers | undefined) ?? null);
    page = (list?.results ?? []) as HealthLink[];
    if (page.every((link) => seen.has(key(link)))) return "ok";
  }
}
