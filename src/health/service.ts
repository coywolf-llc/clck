import { type CheckResult, type HealthStatus, nextHealth } from "../../shared/health";
import {
  type HealthLink,
  type HealthResultRow,
  healthResultStatement,
  queueLinkCheck,
} from "../db/links";

/**
 * Link health results and "Check on the next run" (docs/plan-phase-4.md, section 3, "Link
 * health", Q111, Q113). This file sends no request: the checks run (src/cron/health.ts) checks
 * destinations with src/health/check.ts, and a user can only queue a link here.
 */

/**
 * The stored values of one result for one link: the status after this check (two failed checks
 * in a row make it `broken`), the last HTTP status, the hops, a fixed reason, and the time.
 */
export function resultRow(
  link: HealthLink,
  result: CheckResult,
  checkedAt: number,
): HealthResultRow {
  const next = nextHealth(link.health_fails, result.outcome);
  return {
    domainId: link.domain_id,
    id: link.id,
    destination: link.destination,
    failsBefore: link.health_fails,
    status: next.status,
    code: result.code,
    hops: result.hops,
    reason: result.reason,
    fails: next.fails,
    checkedAt,
  };
}

/** The statement of one result (see `healthResultStatement()`). */
export function resultStatement(db: D1Database, row: HealthResultRow): D1PreparedStatement {
  return healthResultStatement(db, row);
}

/** True when a result makes a link `broken` that was not broken before. */
export function becameBroken(link: HealthLink, status: HealthStatus): boolean {
  return status === "broken" && link.health_status !== "broken";
}

/** Rows that one result can write: the link row, and its row in `links_health_broken`. */
export const HEALTH_RESULT_ROWS = 2;

/**
 * "Check on the next run": the link is first in the next checks run, for each step that is on
 * (link health, Safe Browsing). No request is sent. False when the link is not on the domain,
 * is deleted, or no longer has `destination` (what the person saw): then nothing is written.
 */
export async function queueCheck(
  db: D1Database,
  domainId: number,
  id: number,
  steps: { health: boolean; safety: boolean },
  destination: string,
): Promise<boolean> {
  return (await queueLinkCheck(db, domainId, id, steps, destination)) !== null;
}
