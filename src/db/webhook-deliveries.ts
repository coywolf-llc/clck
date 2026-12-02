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

/**
 * The failures of a webhook count in a row only while its attempts are at most this far apart:
 * 25 hours, one run of the daily job and an hour. After a longer time without an attempt, the
 * next failure starts `failures` and `failing_since` again, so one failure after a quiet month
 * does not turn a webhook off.
 */
export const FAILURE_GAP_MS = 25 * 3_600_000;

/**
 * The `next_attempt_at` of a new `webhook.test` row: the largest time of a JavaScript date.
 * No round takes the row as due. Only the claim of its own "Send test event" request takes it.
 */
export const TEST_HOLD_AT = 8_640_000_000_000_000;

/** A `webhook.test` row that its request never claimed ends after this long (`not_sent`). */
export const TEST_KEEP_MS = 3_600_000;

/** The scope of a claim: one domain (a request), or every domain (the daily job). */
export type ClaimScope = { domainId: number } | "install";

export interface ClaimOptions {
  scope: ClaimScope;
  /** The time of the due and expiry comparison, and of `first_attempt_at`. */
  now: number;
  /**
   * The real clock at the claim: `next_attempt_at` is this time plus the retry delay. Default
   * `now`. The daily job compares with the fixed start of its run (`now`), which can be
   * minutes old, so a `next_attempt_at` from `now` could be due again while the job still
   * sends the row.
   */
  retryFrom?: number;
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
  /** Only this `webhook.test` delivery ("Send test event"). */
  only?: { webhookId: number; id: number };
}

/** A claimed delivery: the row after the claim (`attempts` counts this attempt). */
export type ClaimedDelivery = Pick<
  WebhookDeliveryRow,
  "domain_id" | "webhook_id" | "id" | "event_type" | "subject" | "attempts" | "created_at"
>;

/**
 * SQL: `FROM` and `WHERE` of the open rows `q` (with their webhook `w`) that a round may send
 * at the time `now`, of the domain `domain` or of every domain when it is 0. `now` and
 * `domain` are parameter names (for example `?2`) or a number that the code made.
 *
 * A row may be sent when it is not finished, it has had fewer than `MAX_ATTEMPTS` attempts, it
 * is not past its expiry (counted from its first attempt; a row that was never sent never
 * expires), its webhook is on, and it is not older than the time the webhook was last turned
 * on (`active_since`): a webhook that was off never gets the events from before.
 */
function openRowsSql(now: string, domain: string): string {
  return `FROM webhook_deliveries q
         JOIN webhooks w ON w.domain_id = q.domain_id AND w.id = q.webhook_id AND w.active = 1
         WHERE q.domain_id IN (SELECT id FROM domains WHERE ${domain} IN (0, id))
           AND q.finished_at IS NULL
           AND q.attempts < ${MAX_ATTEMPTS}
           AND (q.first_attempt_at IS NULL OR q.first_attempt_at >= ${now} - ${EXPIRE_AFTER_MS})
           AND q.created_at >= COALESCE(w.active_since, 0)`;
}

/**
 * SQL: `FROM` and `WHERE` of the due rows: the rows of `openRowsSql()` whose time has come.
 * A new `webhook.test` row is never due (`TEST_HOLD_AT`).
 */
export function dueRowsSql(now: string, domain: string): string {
  return `${openRowsSql(now, domain)}
           AND q.next_attempt_at <= ${now}`;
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
 *
 * With `only`, the claim takes that one `webhook.test` row and no other, also before its time:
 * a test row is never due (`TEST_HOLD_AT`), so no other round can take it first.
 */
export function claimStatement(db: D1Database, o: ClaimOptions): D1PreparedStatement {
  const delays = RETRY_AFTER_MS.map((ms, i) => `WHEN ${i} THEN ${ms}`).join(" ");
  // D1 binds a number as REAL, so the LIMIT is cast to a whole number (rounded down).
  // ?1 the domain, or 0 for every domain. ?2 now, ?3 limit, ?4 per webhook, ?5 budget, ?6 day, ?7 rows each,
  // ?8 the real clock for the next attempt. ?9 and ?10 one test delivery (only with `only`).
  const params: Param[] = [
    o.scope === "install" ? 0 : o.scope.domainId,
    o.now,
    Math.max(0, Math.trunc(o.limit)),
    Math.max(1, Math.trunc(o.perWebhook)),
    o.budget,
    o.day,
    o.rowsEach,
    o.retryFrom ?? o.now,
    ...(o.only ? [o.only.webhookId, o.only.id] : []),
  ];
  const rows = o.only
    ? `${openRowsSql("?2", "?1")}
           AND q.webhook_id = ?9 AND q.id = ?10 AND q.event_type = 'webhook.test'`
    : dueRowsSql("?2", "?1");
  return stmt(
    db,
    `UPDATE webhook_deliveries
     SET attempts = attempts + 1,
         first_attempt_at = COALESCE(first_attempt_at, ?2),
         next_attempt_at = ?8 + CASE attempts ${delays} ELSE ${RETRY_AFTER_MS[RETRY_AFTER_MS.length - 1]} END
     WHERE domain_id IN (SELECT id FROM domains WHERE ?1 IN (0, id))
       AND (domain_id, webhook_id, id) IN (
       SELECT x.domain_id, x.webhook_id, x.id FROM (
         SELECT q.domain_id, q.webhook_id, q.id, q.next_attempt_at, q.created_at,
           ROW_NUMBER() OVER (PARTITION BY q.domain_id, q.webhook_id
                              ORDER BY q.created_at, q.id) AS n
         ${rows}) x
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

/** `active` and `updated_at` of webhooks by (domain, ID) pairs: has a webhook changed? */
export function webhookStatesStatement(
  db: D1Database,
  pairs: [number, number][],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT w.domain_id, w.id, w.active, w.updated_at FROM json_each(?1) j
     CROSS JOIN webhooks w
     WHERE w.domain_id = json_extract(j.value, '$[0]') AND w.id = json_extract(j.value, '$[1]')`,
    JSON.stringify(pairs),
  );
}

/**
 * Gives back a claimed row that the round did not send: the attempt is not counted, and the
 * row is due at `dueAt`. Nothing when the row is finished, or when another claim took it since
 * (`attempts` is not the number of this claim any more).
 */
export function releaseStatement(
  db: D1Database,
  d: Pick<ClaimedDelivery, "domain_id" | "webhook_id" | "id" | "attempts">,
  dueAt: number,
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE webhook_deliveries SET attempts = attempts - 1, next_attempt_at = ?4,
       first_attempt_at = CASE WHEN attempts = 1 THEN NULL ELSE first_attempt_at END
     WHERE domain_id = ?1 AND webhook_id = ?2 AND id = ?3 AND finished_at IS NULL
       AND attempts = ?5 AND attempts > 0`,
    d.domain_id,
    d.webhook_id,
    d.id,
    dueAt,
    d.attempts,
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
 * The webhook row after a round, and the rule that turns it off (Q87). Three statements:
 *
 * 1. The last code and time, the time of the last good send, and the failures in a row: after
 *    a good send in the round, only the failures after it; else the old count plus the round.
 *    `failing_since` is the first failure after the last good send. Both start again when the
 *    attempt before this round is more than `FAILURE_GAP_MS` old.
 * 2. The `webhook_disabled` audit row (no user), only when the webhook is turned off now: it
 *    answered 410, or it failed for `DISABLE_AFTER_MS` and at least `DISABLE_AFTER_FAILURES`
 *    times in a row.
 * 3. The webhook is turned off with the reason `gone` or `failures`.
 *
 * Its open deliveries are not ended here: that write has no row limit. No round takes a row
 * of a webhook that is off, and the daily job ends them in limited steps (`endOffStatement()`).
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
  // The attempt before this round is too old for its failures to count with the new ones.
  // (Every right side of the SET reads the row as it was before the statement.)
  const quiet = `(last_attempt_at IS NULL OR last_attempt_at < ?4 - ${FAILURE_GAP_MS})`;
  return [
    stmt(
      db,
      `UPDATE webhooks SET last_code = ?3, last_attempt_at = ?4,
         last_success_at = CASE WHEN ?5 = 1 THEN ?4 ELSE last_success_at END,
         failures = CASE WHEN ?5 = 1 THEN ?6 WHEN ?7 > 0 AND ${quiet} THEN ?7
                         ELSE failures + ?7 END,
         failing_since = CASE
           WHEN ?5 = 1 THEN (CASE WHEN ?6 > 0 THEN ?4 ELSE NULL END)
           WHEN ?7 > 0 AND ${quiet} THEN ?4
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
  ];
}

/**
 * Ends open deliveries that no round will ever send, at most `limit` of them (the write budget
 * of the daily job), without a send:
 *
 * - The rows of a webhook that is off, and the rows from before a webhook was turned on again
 *   (`active_since`), with the code `webhook_off`.
 * - A `webhook.test` row that its request did not claim in `TEST_KEEP_MS`, with `not_sent`.
 *
 * Turning a webhook off (the owner, a `410`, or the failure rule) and on again writes one row.
 * This statement of the daily job does the rest in limited steps.
 */
export function endOffStatement(
  db: D1Database,
  scope: ClaimScope,
  now: number,
  limit: number,
): D1PreparedStatement {
  // ?1 now, ?2 the domain or 0 for every domain, ?3 the limit.
  return stmt(
    db,
    `UPDATE webhook_deliveries SET status = 'failed', finished_at = ?1,
       last_code = CASE WHEN event_type = 'webhook.test' THEN 'not_sent' ELSE 'webhook_off' END
     WHERE domain_id IN (SELECT id FROM domains WHERE ?2 IN (0, id))
       AND (domain_id, webhook_id, id) IN (
         SELECT q.domain_id, q.webhook_id, q.id FROM webhook_deliveries q
         JOIN webhooks w ON w.domain_id = q.domain_id AND w.id = q.webhook_id
         WHERE q.domain_id IN (SELECT id FROM domains WHERE ?2 IN (0, id))
           AND q.finished_at IS NULL
           AND (w.active = 0 OR q.created_at < COALESCE(w.active_since, 0)
                OR (q.event_type = 'webhook.test' AND q.attempts = 0
                    AND q.created_at < ?1 - ${TEST_KEEP_MS}))
         ORDER BY q.created_at, q.domain_id, q.webhook_id, q.id
         LIMIT CAST(?3 AS INTEGER))`,
    now,
    scope === "install" ? 0 : scope.domainId,
    Math.max(0, Math.trunc(limit)),
  );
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
