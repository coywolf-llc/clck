import { WEBHOOKS_MAX, type WebhookEvent } from "../../shared/webhook-events";
import { all, first, type Param, stmt } from "./query";
import type { WebhookRow } from "./types";

/*
 * webhooks: the webhooks of a domain (docs/plan-phase-3.md, section 3, "Webhooks"). Only the
 * owner manages them. The URL and the secret are stored encrypted. No statement here reads
 * or writes a clear URL or a clear secret: the service encrypts before and decrypts after.
 *
 * Every change writes its `auth_events` rows first, in the same batch, with the host of the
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
 * The audit types of a webhook change, one for each kind of change, so the audit log tells a
 * new URL from a new name.
 */
export type WebhookChangeType =
  | "webhook_renamed"
  | "webhook_url_changed"
  | "webhook_events_changed"
  | "webhook_turned_on"
  | "webhook_turned_off"
  | "webhook_secret_made";

/** The audit types of a change, in a fixed order. */
export function changeTypes(changes: WebhookChanges): WebhookChangeType[] {
  const types: WebhookChangeType[] = [];
  if (changes.name !== undefined) types.push("webhook_renamed");
  if (changes.urlEncrypted !== undefined) types.push("webhook_url_changed");
  if (changes.events !== undefined) types.push("webhook_events_changed");
  if (changes.active === true) types.push("webhook_turned_on");
  if (changes.active === false) types.push("webhook_turned_off");
  if (changes.secretEncrypted !== undefined) types.push("webhook_secret_made");
  return types;
}

/**
 * A change of a webhook: the audit rows first, one for each kind of change of the request
 * (`changeTypes()`), with the host of the webhook after the change as the target. Then the
 * change. `webhook_turned_on` and `webhook_turned_off` are written only when the webhook
 * really goes on or off. Every statement runs only while the webhook exists.
 *
 * Turning a webhook off or on writes one row. Off: no round takes a row of a webhook that is
 * off. On: `active_since` is set, and no round takes a row from before that time, so turning
 * it on later sends no old event. The daily job ends those rows in limited steps
 * (`endOffStatement()` in src/db/webhook-deliveries.ts).
 *
 * Returns the statements. The update is the last one: the caller reads its row.
 */
export function changeWebhookStatements(
  db: D1Database,
  domainId: number,
  id: number,
  changes: WebhookChanges,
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
    // On again: the counter of failed sends starts again, and older events are never sent.
    sets.push(
      `disabled_reason = NULL, failures = CASE WHEN active = 1 THEN failures ELSE 0 END,
       failing_since = CASE WHEN active = 1 THEN failing_since ELSE NULL END`,
    );
    set("active_since = CASE WHEN active = 1 THEN active_since ELSE ? END, active = 1", audit.now);
  } else if (changes.active === false) {
    sets.push(
      "disabled_reason = CASE WHEN active = 1 THEN 'owner' ELSE disabled_reason END, active = 0",
    );
  }
  set("updated_at = ?", audit.now);
  const host = changes.host === undefined ? null : changes.host.slice(0, 200);
  const audits = changeTypes(changes).map((type) =>
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, ?4, ?5, ?6, COALESCE(?7, w.host) FROM webhooks w
       WHERE w.domain_id = ?1 AND w.id = ?2${
         type === "webhook_turned_on"
           ? " AND w.active = 0"
           : type === "webhook_turned_off"
             ? " AND w.active = 1"
             : ""
       }`,
      domainId,
      id,
      audit.userId,
      type,
      audit.now,
      audit.ua,
      host,
    ),
  );
  return [
    ...audits,
    stmt(
      db,
      `UPDATE webhooks SET ${sets.join(", ")} WHERE domain_id = ? AND id = ? RETURNING *`,
      ...params,
      domainId,
      id,
    ),
  ];
}

/** The most deliveries that one delete request of a webhook deletes. */
export const WEBHOOK_DELETE_STEP = 2_000;

/**
 * Rows that the delete of one delivery can write: the row and its rows in the two indexes
 * (`webhook_deliveries_recent`, and `webhook_deliveries_due` for an open row).
 */
export const DELIVERY_DELETE_ROWS = 3;

/** Rows of a delete step besides the deliveries: two audit rows and the webhook row twice. */
export const WEBHOOK_DELETE_ROWS = 6;

/**
 * The number of deliveries of a webhook, counted up to `limit`, so the read is small. The
 * delete of a webhook reads it to find how many rows its step writes.
 */
export function deliveryCountStatement(
  db: D1Database,
  domainId: number,
  webhookId: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM webhook_deliveries d
       WHERE d.domain_id = ?1 AND d.webhook_id = ?2 LIMIT CAST(?3 AS INTEGER))`,
    domainId,
    webhookId,
    Math.max(0, Math.trunc(limit)),
  );
}

/**
 * One step of the delete of a webhook and its deliveries (Q95). A step deletes at most `take`
 * deliveries, oldest first, so its rows are known before it runs and fit in the write budget.
 * The caller has checked the typed host and the budget.
 *
 * - The last step (the webhook has at most `take` deliveries): the `webhook_removed` row
 *   first, with the host as the target, so it is never missing for a delete. Then the
 *   deliveries and the webhook.
 * - An earlier step (more deliveries are left): the webhook is turned off, with a
 *   `webhook_turned_off` row first when it was on, so nothing is sent between the steps. Then
 *   `take` deliveries are deleted. The webhook stays until a later request deletes the rest.
 *
 * Every condition is inside SQL, so a delivery that another request wrote in between never
 * makes a step delete more than `take` rows. Returns the statements; the caller checks
 * `meta.changes` of the last one (the webhook row).
 */
export function deleteWebhookStatements(
  db: D1Database,
  domainId: number,
  id: number,
  take: number,
  audit: WebhookAudit,
): D1PreparedStatement[] {
  const n = Math.max(0, Math.trunc(take));
  // SQL: the deliveries of the webhook, counted up to `take` + 1.
  const count = `(SELECT COUNT(*) FROM (SELECT 1 FROM webhook_deliveries c
                   WHERE c.domain_id = ?1 AND c.webhook_id = ?2 LIMIT ${n + 1}))`;
  const auditRow = (type: "webhook_removed" | "webhook_turned_off", where: string) =>
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, '${type}', ?4, ?5, w.host FROM webhooks w
       WHERE w.domain_id = ?1 AND w.id = ?2 AND ${where}`,
      domainId,
      id,
      audit.userId,
      audit.now,
      audit.ua,
    );
  return [
    auditRow("webhook_removed", `${count} <= ${n}`),
    auditRow("webhook_turned_off", `w.active = 1 AND ${count} > ${n}`),
    stmt(
      db,
      `UPDATE webhooks SET active = 0, disabled_reason = 'owner', updated_at = ?3
       WHERE domain_id = ?1 AND id = ?2 AND active = 1 AND ${count} > ${n}`,
      domainId,
      id,
      audit.now,
    ),
    stmt(
      db,
      `DELETE FROM webhook_deliveries
       WHERE domain_id = ?1 AND webhook_id = ?2 AND id IN (
         SELECT d.id FROM webhook_deliveries d
         WHERE d.domain_id = ?1 AND d.webhook_id = ?2
         ORDER BY d.created_at, d.id LIMIT ${n})`,
      domainId,
      id,
    ),
    stmt(
      db,
      `DELETE FROM webhooks WHERE domain_id = ?1 AND id = ?2
         AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d
                         WHERE d.domain_id = ?1 AND d.webhook_id = ?2)`,
      domainId,
      id,
    ),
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
