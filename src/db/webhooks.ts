import { WEBHOOKS_MAX, type WebhookEvent } from "../../shared/webhook-events";
import { all, first, type Param, stmt } from "./query";
import type { WebhookRow } from "./types";

/*
 * webhooks: the webhooks of a domain (docs/plan-phase-3.md, section 3, "Webhooks"). Only the
 * owner manages them. The URL and the secret are stored encrypted. No statement here reads
 * or writes a clear URL or a clear secret: the service encrypts before and decrypts after.
 *
 * Every change writes its `auth_events` row first, in the same batch, with the host of the
 * URL as the target (never the full URL, never the secret).
 */

/** SQL: the event `?n` (a parameter number) is in the space-separated `events` of `w`. */
export function hasEventSql(alias: string, param: string): string {
  return `instr(' ' || ${alias}.events || ' ', ' ' || ${param} || ' ') > 0`;
}

export function listWebhooks(db: D1Database, domainId: number): Promise<WebhookRow[]> {
  return all<WebhookRow>(
    db,
    "SELECT * FROM webhooks WHERE domain_id = ? ORDER BY created_at, id",
    domainId,
  );
}

export function findWebhook(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<WebhookRow | null> {
  return first<WebhookRow>(
    db,
    "SELECT * FROM webhooks WHERE domain_id = ? AND id = ?",
    domainId,
    id,
  );
}

/** An audit row of a webhook change. No IP address. `target` is the host of the URL. */
export interface WebhookAudit {
  userId: number | null;
  ua: string | null;
  now: number;
}

/** A new webhook, with its encrypted URL and secret. */
export interface NewWebhook {
  id: number;
  name: string;
  urlEncrypted: string;
  host: string;
  events: WebhookEvent[];
  secretEncrypted: string;
  createdBy: number | null;
}

/** SQL: the domain `?1` has room for one more webhook. */
const ROOM = `(SELECT COUNT(*) FROM webhooks r WHERE r.domain_id = ?1) < ${WEBHOOKS_MAX}`;

/**
 * A new webhook: the audit row first, then the webhook row. Both only while the domain has
 * fewer than `WEBHOOKS_MAX` webhooks, so two requests at the same time cannot pass the limit,
 * and a refused request writes no audit row. The caller checks `meta.changes` of the second.
 */
export function insertWebhookStatements(
  db: D1Database,
  domainId: number,
  hook: NewWebhook,
  audit: WebhookAudit,
): D1PreparedStatement[] {
  return [
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'webhook_created', ?3, ?4, ?5 WHERE ${ROOM}`,
      domainId,
      audit.userId,
      audit.now,
      audit.ua,
      hook.host.slice(0, 200),
    ),
    stmt(
      db,
      `INSERT INTO webhooks (id, domain_id, name, url_encrypted, host, events, secret_encrypted,
         active, failures, created_by, created_at, updated_at)
       SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?7, 1, 0, ?8, ?9, ?9 WHERE ${ROOM}`,
      domainId,
      hook.id,
      hook.name,
      hook.urlEncrypted,
      hook.host,
      hook.events.join(" "),
      hook.secretEncrypted,
      hook.createdBy,
      audit.now,
    ),
  ];
}

/** The fields of a webhook that a change can set. */
export interface WebhookChanges {
  name?: string;
  urlEncrypted?: string;
  host?: string;
  events?: WebhookEvent[];
  secretEncrypted?: string;
  /** true: on again (the failure counter starts again). false: off by the owner. */
  active?: boolean;
}

/**
 * A change of a webhook: the audit row first (`type`, with the host of the webhook after the
 * change), then the change. Turning a webhook off ends its open deliveries (`webhook_off`), so
 * turning it on later sends no old event. Every statement runs only while the webhook exists.
 * Returns the statements; the caller checks `meta.changes` of the update (index 1).
 */
export function changeWebhookStatements(
  db: D1Database,
  domainId: number,
  id: number,
  changes: WebhookChanges,
  type: "webhook_changed" | "webhook_secret_made",
  audit: WebhookAudit,
): D1PreparedStatement[] {
  const sets: string[] = [];
  const params: Param[] = [];
  const set = (sql: string, value: Param) => {
    sets.push(sql);
    params.push(value);
  };
  if (changes.name !== undefined) set("name = ?", changes.name);
  if (changes.urlEncrypted !== undefined) set("url_encrypted = ?", changes.urlEncrypted);
  if (changes.host !== undefined) set("host = ?", changes.host);
  if (changes.events !== undefined) set("events = ?", changes.events.join(" "));
  if (changes.secretEncrypted !== undefined) set("secret_encrypted = ?", changes.secretEncrypted);
  if (changes.active === true) {
    // On again: the counter of failed sends starts again.
    sets.push(
      `active = 1, disabled_reason = NULL, failures = CASE WHEN active = 1 THEN failures ELSE 0 END,
       failing_since = CASE WHEN active = 1 THEN failing_since ELSE NULL END`,
    );
  } else if (changes.active === false) {
    sets.push(
      "disabled_reason = CASE WHEN active = 1 THEN 'owner' ELSE disabled_reason END, active = 0",
    );
  }
  set("updated_at = ?", audit.now);
  const statements = [
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, ?4, ?5, ?6, COALESCE(?7, w.host) FROM webhooks w
       WHERE w.domain_id = ?1 AND w.id = ?2`,
      domainId,
      id,
      audit.userId,
      type,
      audit.now,
      audit.ua,
      changes.host === undefined ? null : changes.host.slice(0, 200),
    ),
    stmt(
      db,
      `UPDATE webhooks SET ${sets.join(", ")} WHERE domain_id = ? AND id = ? RETURNING *`,
      ...params,
      domainId,
      id,
    ),
  ];
  if (changes.active === false)
    statements.push(endOpenDeliveriesStatement(db, domainId, id, audit.now));
  return statements;
}

/**
 * Ends the open deliveries of a webhook that is off (by the owner or by the app), with the
 * code `webhook_off`. Nothing for a webhook that is on.
 */
export function endOpenDeliveriesStatement(
  db: D1Database,
  domainId: number,
  webhookId: number,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE webhook_deliveries SET status = 'failed', last_code = 'webhook_off', finished_at = ?3
     WHERE domain_id = ?1 AND webhook_id = ?2 AND finished_at IS NULL
       AND EXISTS (SELECT 1 FROM webhooks w WHERE w.domain_id = ?1 AND w.id = ?2 AND w.active = 0)`,
    domainId,
    webhookId,
    now,
  );
}

/**
 * Deletes a webhook and its deliveries (Q95). The `webhook_removed` row is the first
 * statement of the batch, with the host as the target, so it is never missing for a delete.
 * The caller has checked the typed host. Returns the statements; the caller checks
 * `meta.changes` of the last one.
 */
export function deleteWebhookStatements(
  db: D1Database,
  domainId: number,
  id: number,
  audit: WebhookAudit,
): D1PreparedStatement[] {
  return [
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, 'webhook_removed', ?4, ?5, w.host FROM webhooks w
       WHERE w.domain_id = ?1 AND w.id = ?2`,
      domainId,
      id,
      audit.userId,
      audit.now,
      audit.ua,
    ),
    stmt(db, "DELETE FROM webhook_deliveries WHERE domain_id = ? AND webhook_id = ?", domainId, id),
    stmt(db, "DELETE FROM webhooks WHERE domain_id = ? AND id = ?", domainId, id),
  ];
}

/**
 * The number of webhooks of a domain that are on and have the event: each gets one outbox
 * row for each event.
 */
export function activeWithEventStatement(
  db: D1Database,
  domainId: number,
  event: WebhookEvent,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT COUNT(*) AS n FROM webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "?2")}`,
    domainId,
    event,
  );
}

/**
 * SQL: the outbox rows that `rowsEach` rows for each webhook of the domain `?d` with the event
 * cost (Q79). An outbox row writes 3 rows: the row and its two index rows. `rowsEach` is a
 * whole number that the code made, so it is written into the SQL text.
 */
export function outboxRowsSql(d: number, rowsEach: number, event: WebhookEvent): string {
  const n = Math.max(0, Math.trunc(rowsEach));
  if (n === 0) return "0";
  return `(${n} * (SELECT COUNT(*) FROM webhooks o
            WHERE o.domain_id = ?${d} AND o.active = 1
              AND instr(' ' || o.events || ' ', ' ${event} ') > 0))`;
}
