import { all, type Param, stmt } from "./query";
import type { WebhookDeliveryRow } from "./types";

/*
 * webhook_deliveries: the outbox (docs/plan-phase-3.md, section 3, "Delivery", Q83, Q84, Q87).
 * One row for each event and webhook. The rows of an event are written by the change itself
 * (src/webhooks/events.ts). This file has the statements of a delivery round: the claim, the
 * reads, the results, and the expiry. src/webhooks/deliver.ts runs them in a request, and the
 * daily job runs them for the whole install.
 */

/** An attempt is due again after attempt 1 to 5 (Q83): 1 minute, 10 minutes, 1, 6, 24 hours. */
export const RETRY_AFTER_MS = [60_000, 600_000, 3_600_000, 21_600_000, 86_400_000] as const;

/** At most this many attempts for one event. */
export const MAX_ATTEMPTS = 6;

/**
 * An event fails as `expired` when its first attempt is more than this old. Never before an
 * attempt. A row that is exactly this old is still sent, so the daily job alone, which runs at
 * the same time each day, gives an event 4 attempts on 4 days in a row.
 */
export const EXPIRE_AFTER_MS = 3 * 86_400_000;

/** A webhook that failed this long, and at least `DISABLE_AFTER_FAILURES` times in a row, is turned off. */
export const DISABLE_AFTER_MS = 3 * 86_400_000;
export const DISABLE_AFTER_FAILURES = 5;

/** The scope of a claim: one domain (a request), or every domain (the daily job). */
export type ClaimScope = { domainId: number } | "install";

export interface ClaimOptions {
  scope: ClaimScope;
  now: number;
  /** The most rows of the claim. */
  limit: number;
  /** The most rows of one webhook in the claim, so the sends of one webhook fit in time. */
  perWebhook: number;
  /**
   * The write budget that the claim checks inside SQL (Q79): `D1_WRITE_BUDGET`, or 0 for no
   * check. With a budget, the claim takes only as many rows as fit: the rows used today plus
   * `rowsEach` for each claimed row stay at most the budget. The rows are added to
   * `api_rows` by the results batch.
   */
  budget: number;
  /** Today's UTC day, for the budget. */
  day: number;
  /** Rows that one delivery costs, for the budget. */
  rowsEach: number;
  /** Only this delivery ("Send test event"). */
  only?: { webhookId: number; id: number };
}

/** A claimed delivery: the row after the claim (`attempts` counts this attempt). */
export type ClaimedDelivery = Pick<
  WebhookDeliveryRow,
  "domain_id" | "webhook_id" | "id" | "event_type" | "subject" | "attempts" | "created_at"
>;

/**
 * SQL: `FROM` and `WHERE` of the due rows `q` (with their webhook `w`) at the time `now`, of
 * the domain `domain` or of every domain when it is 0. `now` and `domain` are parameter names
 * (for example `?2`) or a number that the code made.
 *
 * A row is due when it is not finished, its time has come, it has had fewer than
 * `MAX_ATTEMPTS` attempts, it is not past its expiry (counted from its first attempt; a row
 * that was never sent never expires), and its webhook is on.
 */
export function dueRowsSql(now: string, domain: string): string {
  return `FROM webhook_deliveries q
         JOIN webhooks w ON w.domain_id = q.domain_id AND w.id = q.webhook_id AND w.active = 1
         WHERE q.domain_id IN (SELECT id FROM domains WHERE ${domain} IN (0, id))
           AND q.finished_at IS NULL AND q.next_attempt_at <= ${now}
           AND q.attempts < ${MAX_ATTEMPTS}
           AND (q.first_attempt_at IS NULL OR q.first_attempt_at >= ${now} - ${EXPIRE_AFTER_MS})`;
}

/**
 * The claim (Q83): one statement that takes due rows (`dueRowsSql()`) and moves their next
 * attempt, so two invocations at the same time never take the same row, and a Worker that
 * dies after the claim leaves the row for its next retry. The `LIMIT` is in the sub-select,
 * not on the `UPDATE` (`UPDATE … LIMIT` needs a compile option that production D1 may not
 * have).
 *
 * The oldest rows come first: `next_attempt_at`, then `created_at`, then the ID (the events
 * of one request have IDs in their order). At most `perWebhook` rows of one webhook, its
 * oldest first.
 */
export function claimStatement(db: D1Database, o: ClaimOptions): D1PreparedStatement {
  const delays = RETRY_AFTER_MS.map((ms, i) => `WHEN ${i} THEN ${ms}`).join(" ");
  // D1 binds a number as REAL, so the LIMIT is cast to a whole number (rounded down).
  // ?1 the domain, or 0 for every domain. ?2 now, ?3 limit, ?4 per webhook, ?5 budget, ?6 day, ?7 rows each,
  // ?8 and ?9 one delivery (or NULL).
  const params: Param[] = [
    o.scope === "install" ? 0 : o.scope.domainId,
    o.now,
    Math.max(0, Math.trunc(o.limit)),
    Math.max(1, Math.trunc(o.perWebhook)),
    o.budget,
    o.day,
    o.rowsEach,
    o.only?.webhookId ?? null,
    o.only?.id ?? null,
  ];
  return stmt(
    db,
    `UPDATE webhook_deliveries
     SET attempts = attempts + 1,
         first_attempt_at = COALESCE(first_attempt_at, ?2),
         next_attempt_at = ?2 + CASE attempts ${delays} ELSE ${RETRY_AFTER_MS[RETRY_AFTER_MS.length - 1]} END
     WHERE domain_id IN (SELECT id FROM domains WHERE ?1 IN (0, id))
       AND (domain_id, webhook_id, id) IN (
       SELECT x.domain_id, x.webhook_id, x.id FROM (
         SELECT q.domain_id, q.webhook_id, q.id, q.next_attempt_at, q.created_at,
           ROW_NUMBER() OVER (PARTITION BY q.domain_id, q.webhook_id
                              ORDER BY q.created_at, q.id) AS n
         ${dueRowsSql("?2", "?1")}
           AND (?8 IS NULL OR (q.webhook_id = ?8 AND q.id = ?9))) x
       WHERE x.n <= ?4
       ORDER BY x.next_attempt_at, x.created_at, x.id
       LIMIT CAST(MIN(?3, CASE WHEN ?5 = 0 THEN ?3
         ELSE MAX(0, (?5 - COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                                     FROM write_usage u WHERE u.day = ?6), 0)) / ?7) END) AS INTEGER))
     RETURNING domain_id, webhook_id, id, event_type, subject, attempts, created_at`,
    ...params,
  );
}

/** Webhook rows of claimed deliveries, by (domain, ID) pairs. */
export function webhooksForStatement(
  db: D1Database,
  pairs: [number, number][],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT w.* FROM json_each(?1) j
     CROSS JOIN webhooks w
     WHERE w.domain_id = json_extract(j.value, '$[0]') AND w.id = json_extract(j.value, '$[1]')`,
    JSON.stringify(pairs),
  );
}

/** The hostnames of the install: a webhook URL may not be one of them. */
export function installHostsStatement(db: D1Database): D1PreparedStatement {
  return stmt(db, "SELECT id, hostname FROM domains ORDER BY id");
}

/** Links by (domain, ID) pairs, deleted or not: the links of the bodies. */
export function linksForStatement(db: D1Database, pairs: [number, number][]): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.* FROM json_each(?1) j
     CROSS JOIN links l
     WHERE l.domain_id = json_extract(j.value, '$[0]') AND l.id = json_extract(j.value, '$[1]')`,
    JSON.stringify(pairs),
  );
}

/** The tags of links by (domain, ID) pairs. */
export function tagsForStatement(db: D1Database, pairs: [number, number][]): D1PreparedStatement {
  return stmt(
    db,
    `SELECT t.domain_id, t.link_id, t.tag FROM json_each(?1) j
     CROSS JOIN link_tags t
     WHERE +t.domain_id = json_extract(j.value, '$[0]') AND t.link_id = json_extract(j.value, '$[1]')
     ORDER BY t.tag`,
    JSON.stringify(pairs),
  );
}

/** The result of one delivery after its attempt. */
export interface DeliveryResult {
  domainId: number;
  webhookId: number;
  id: number;
  /** An HTTP status as text, or a fixed code. */
  code: string;
  /** `delivered`, `failed` (no more attempts), or `pending` (a retry). */
  status: "delivered" | "failed" | "pending";
}

/** Writes the result of one delivery. Nothing for a row that is finished (or gone). */
export function deliveryResultStatement(
  db: D1Database,
  r: DeliveryResult,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE webhook_deliveries SET status = ?4, last_code = ?5, finished_at = ?6
     WHERE domain_id = ?1 AND webhook_id = ?2 AND id = ?3 AND finished_at IS NULL`,
    r.domainId,
    r.webhookId,
    r.id,
    r.status,
    r.code,
    r.status === "pending" ? null : now,
  );
}

/** The sends of one webhook in a round, in the order they were sent. */
export interface WebhookRound {
  domainId: number;
  webhookId: number;
  /** One entry for each attempt: true when it was delivered. */
  outcomes: boolean[];
  /** The code of the last attempt. */
  lastCode: string;
  /** True when the receiver answered 410: the webhook is turned off at once. */
  gone: boolean;
}

/**
 * The webhook row after a round, and the rule that turns it off (Q87). Four statements:
 *
 * 1. The last code and time, the time of the last good send, and the failures in a row: after
 *    a good send in the round, only the failures after it; else the old count plus the round.
 *    `failing_since` is the first failure after the last good send.
 * 2. The `webhook_disabled` audit row (no user), only when the webhook is turned off now: it
 *    answered 410, or it failed for `DISABLE_AFTER_MS` and at least `DISABLE_AFTER_FAILURES`
 *    times in a row.
 * 3. The webhook is turned off with the reason `gone` or `failures`.
 * 4. Its open deliveries end with `webhook_off`.
 */
export function webhookRoundStatements(
  db: D1Database,
  r: WebhookRound,
  now: number,
): D1PreparedStatement[] {
  const lastOk = r.outcomes.lastIndexOf(true);
  const ok = lastOk >= 0 ? 1 : 0;
  const after = ok ? r.outcomes.length - 1 - lastOk : 0;
  const fails = r.outcomes.filter((o) => !o).length;
  // The webhook is turned off now: it answered 410 (?3), or it failed long enough (?4 is now).
  const off = (a: string) =>
    `${a}active = 1 AND (?3 = 1 OR (${a}failures >= ${DISABLE_AFTER_FAILURES}
       AND ${a}failing_since <= ?4 - ${DISABLE_AFTER_MS}))`;
  return [
    stmt(
      db,
      `UPDATE webhooks SET last_code = ?3, last_attempt_at = ?4,
         last_success_at = CASE WHEN ?5 = 1 THEN ?4 ELSE last_success_at END,
         failures = CASE WHEN ?5 = 1 THEN ?6 ELSE failures + ?7 END,
         failing_since = CASE
           WHEN ?5 = 1 THEN (CASE WHEN ?6 > 0 THEN ?4 ELSE NULL END)
           WHEN ?7 > 0 THEN COALESCE(failing_since, ?4)
           ELSE failing_since END
       WHERE domain_id = ?1 AND id = ?2`,
      r.domainId,
      r.webhookId,
      r.lastCode,
      now,
      ok,
      after,
      fails,
    ),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT NULL, 'webhook_disabled', ?4, NULL, w.host FROM webhooks w
       WHERE w.domain_id = ?1 AND w.id = ?2 AND ${off("w.")}`,
      r.domainId,
      r.webhookId,
      r.gone ? 1 : 0,
      now,
    ),
    stmt(
      db,
      `UPDATE webhooks SET disabled_reason = CASE WHEN ?3 = 1 THEN 'gone' ELSE 'failures' END,
         active = 0, updated_at = ?4
       WHERE domain_id = ?1 AND id = ?2 AND ${off("")}`,
      r.domainId,
      r.webhookId,
      r.gone ? 1 : 0,
      now,
    ),
    stmt(
      db,
      `UPDATE webhook_deliveries SET status = 'failed', last_code = 'webhook_off', finished_at = ?3
       WHERE domain_id = ?1 AND webhook_id = ?2 AND finished_at IS NULL
         AND EXISTS (SELECT 1 FROM webhooks w WHERE w.domain_id = ?1 AND w.id = ?2 AND w.active = 0)`,
      r.domainId,
      r.webhookId,
      now,
    ),
  ];
}

/**
 * Ends the deliveries whose first attempt is more than `EXPIRE_AFTER_MS` old with the code
 * `expired` (Q87), at most `limit` of them, oldest first (the write budget of the daily job).
 * A row that was never sent (`first_attempt_at` NULL) never expires. The claim never takes a
 * row past its expiry, so a row that waits for a later run is not sent either. `RETURNING`
 * gives the rows that failed for the last time.
 */
export function expireStatement(
  db: D1Database,
  scope: ClaimScope,
  now: number,
  limit: number,
): D1PreparedStatement {
  // ?1 now, ?2 the domain or 0 for every domain, ?3 the limit.
  return stmt(
    db,
    `UPDATE webhook_deliveries SET status = 'failed', last_code = 'expired', finished_at = ?1
     WHERE domain_id IN (SELECT id FROM domains WHERE ?2 IN (0, id))
       AND (domain_id, webhook_id, id) IN (
         SELECT e.domain_id, e.webhook_id, e.id FROM webhook_deliveries e
         WHERE e.domain_id IN (SELECT id FROM domains WHERE ?2 IN (0, id))
           AND e.finished_at IS NULL AND e.first_attempt_at IS NOT NULL
           AND e.first_attempt_at < ?1 - ${EXPIRE_AFTER_MS}
         ORDER BY e.first_attempt_at, e.domain_id, e.webhook_id, e.id
         LIMIT CAST(?3 AS INTEGER))
     RETURNING domain_id`,
    now,
    scope === "install" ? 0 : scope.domainId,
    Math.max(0, Math.trunc(limit)),
  );
}

/**
 * The number of due rows (`dueRowsSql()`) at the time `now`, of one domain or of every
 * domain. The daily job reads it in the batch of its claim, before the claim, so the rows
 * that are still due after the claim are this number minus the claimed rows.
 */
export function dueCountStatement(
  db: D1Database,
  scope: ClaimScope,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT COUNT(*) AS due ${dueRowsSql("?1", "?2")}`,
    now,
    scope === "install" ? 0 : scope.domainId,
  );
}

/**
 * Deletes deliveries that finished before `before` (the housekeeping of the daily job: 7 days
 * after they finished), at most `limit` of them, oldest first. Open deliveries stay.
 */
export function deleteFinishedStatement(
  db: D1Database,
  before: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `DELETE FROM webhook_deliveries
     WHERE domain_id IN (SELECT id FROM domains)
       AND (domain_id, webhook_id, id) IN (
         SELECT f.domain_id, f.webhook_id, f.id FROM webhook_deliveries f
         WHERE f.domain_id IN (SELECT id FROM domains)
           AND f.finished_at IS NOT NULL AND f.finished_at < ?1
         ORDER BY f.finished_at, f.domain_id, f.webhook_id, f.id
         LIMIT CAST(?2 AS INTEGER))`,
    before,
    Math.max(0, Math.trunc(limit)),
  );
}

/** The last `limit` deliveries of a webhook, newest first. Reads `webhook_deliveries_recent`. */
export function recentDeliveries(
  db: D1Database,
  domainId: number,
  webhookId: number,
  limit = 20,
): Promise<WebhookDeliveryRow[]> {
  return all<WebhookDeliveryRow>(
    db,
    `SELECT * FROM webhook_deliveries
     WHERE domain_id = ? AND webhook_id = ?
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    domainId,
    webhookId,
    limit,
  );
}
