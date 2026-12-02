import { dayOf } from "../../shared/day";
import {
  parseWebhookEvents,
  WEBHOOK_EVENTS,
  WEBHOOK_NAME_MAX,
  WEBHOOKS_MAX,
  type WebhookEvent,
} from "../../shared/webhook-events";
import { decrypt, encrypt } from "../auth/crypto";
import { readConfig } from "../config";
import type { WebhookDeliveryRow, WebhookRow } from "../db/types";
import { deliveryResultStatement, recentDeliveries } from "../db/webhook-deliveries";
import {
  changeWebhookStatements,
  deleteWebhookStatements,
  findWebhook,
  insertWebhookStatements,
  listWebhooks,
  type WebhookAudit,
  type WebhookChanges,
} from "../db/webhooks";
import { addApiRows, apiBudgetGate } from "../db/write-usage";
import type { AppEnv } from "../env";
import { budgetReached } from "../links/create-many";
import { ServiceError } from "../links/service";
import {
  DELIVERY_ROWS,
  deliverDue,
  newEventId,
  type WebhookRuntime,
  webhookRuntime,
} from "./deliver";
import { testEventStatement } from "./events";
import { makeSecret, messageId, SECRET_BYTES } from "./sign";
import { checkUrlForSave } from "./url";

/**
 * Webhooks of a domain (docs/plan-phase-3.md, section 3, "Admin API", Q86, Q88, Q95). Only the
 * owner manages them; the routes check the role and the fresh session.
 *
 * - The server makes the secret. It is in the answer one time, and stored encrypted with
 *   `ENCRYPTION_KEY` (context `webhook-secret:<id>`). "New secret" replaces it at once.
 * - The URL is stored encrypted too (context `webhook-url:<id>`), because it can hold a token.
 *   `host` is in clear text. The full URL is only in `getWebhookWithUrl()`, for a fresh owner
 *   session. No other answer and no log has the URL or the secret.
 * - Every change writes its `auth_events` row first, in the same batch.
 */

export interface WebhookView {
  id: number;
  name: string;
  host: string;
  events: WebhookEvent[];
  active: boolean;
  disabled_reason: WebhookRow["disabled_reason"];
  failures: number;
  last_code: string | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  created_at: string;
  updated_at: string;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The events of a row, in the order of `WEBHOOK_EVENTS`. */
function eventsOf(row: WebhookRow): WebhookEvent[] {
  const names = row.events.split(" ");
  return WEBHOOK_EVENTS.filter((e) => names.includes(e));
}

/** A webhook for the lists: no URL and no secret. */
export function webhookView(row: WebhookRow): WebhookView {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    events: eventsOf(row),
    active: row.active === 1,
    disabled_reason: row.disabled_reason,
    failures: row.failures,
    last_code: row.last_code,
    last_attempt_at: iso(row.last_attempt_at),
    last_success_at: iso(row.last_success_at),
    created_at: iso(row.created_at) as string,
    updated_at: iso(row.updated_at) as string,
  };
}

export interface DeliveryView {
  /** The `webhook-id` of the request. */
  id: string;
  event: string;
  created_at: string;
  attempts: number;
  status: WebhookDeliveryRow["status"];
  /** An HTTP status or a fixed code. Never a body. */
  code: string | null;
  first_attempt_at: string | null;
  finished_at: string | null;
}

function deliveryView(row: WebhookDeliveryRow): DeliveryView {
  return {
    id: messageId(row.id),
    event: row.event_type,
    created_at: iso(row.created_at) as string,
    attempts: row.attempts,
    status: row.status,
    code: row.last_code,
    first_attempt_at: iso(row.first_attempt_at),
    finished_at: iso(row.finished_at),
  };
}

function notFound(): ServiceError {
  return new ServiceError(404, "not_found", "There is no such webhook on this domain.");
}

function parseName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "" || name.length > WEBHOOK_NAME_MAX) {
    throw new ServiceError(
      400,
      "invalid_name",
      `Type a name of 1 to ${WEBHOOK_NAME_MAX} characters.`,
      "name",
    );
  }
  return name;
}

function parseEvents(value: unknown): WebhookEvent[] {
  const events = parseWebhookEvents(value);
  if (!events) {
    throw new ServiceError(
      400,
      "invalid_events",
      `Choose at least one event: ${WEBHOOK_EVENTS.join(", ")}.`,
      "events",
    );
  }
  return events;
}

/** The URL after the rules, or a 400 with the rule's text. */
async function parseUrl(env: AppEnv, value: unknown): Promise<{ url: string; host: string }> {
  const check = await checkUrlForSave(env, env.DB, value);
  if (!check.ok) throw new ServiceError(400, `url_${check.code}`, check.message, "url");
  return { url: check.url, host: check.host };
}

/** An ID for a new webhook: a random 53-bit number. */
function webhookId(runtime: WebhookRuntime): number {
  return newEventId(runtime);
}

export async function listWebhookViews(db: D1Database, domainId: number): Promise<WebhookView[]> {
  return (await listWebhooks(db, domainId)).map(webhookView);
}

/**
 * One webhook with its full URL, for a fresh owner session. Never the secret. `url` is null
 * when it cannot be decrypted (`ENCRYPTION_KEY` changed): the owner types it again.
 */
export async function getWebhookWithUrl(
  env: AppEnv,
  domainId: number,
  id: number,
): Promise<WebhookView & { url: string | null }> {
  const row = await findWebhook(env.DB, domainId, id);
  if (!row) throw notFound();
  let url: string | null = null;
  try {
    url = await decrypt(env, row.url_encrypted, `webhook-url:${row.id}`);
  } catch {
    url = null;
  }
  return { ...webhookView(row), url };
}

export async function listDeliveryViews(
  db: D1Database,
  domainId: number,
  webhookId: number,
): Promise<DeliveryView[]> {
  if (!(await findWebhook(db, domainId, webhookId))) throw notFound();
  return (await recentDeliveries(db, domainId, webhookId)).map(deliveryView);
}

/**
 * A new webhook: `{ name, url, events }`. The server makes the secret, and it is in the
 * answer this one time. 409 when the domain has `WEBHOOKS_MAX` webhooks.
 */
export async function createWebhook(
  env: AppEnv,
  domainId: number,
  body: Record<string, unknown>,
  audit: WebhookAudit,
  runtime: WebhookRuntime = webhookRuntime,
): Promise<{ webhook: WebhookView; secret: string }> {
  const name = parseName(body.name);
  const events = parseEvents(body.events);
  const { url, host } = await parseUrl(env, body.url);
  const id = webhookId(runtime);
  const secret = makeSecret(runtime.bytes(SECRET_BYTES));
  const statements = insertWebhookStatements(
    env.DB,
    domainId,
    {
      id,
      name,
      urlEncrypted: await encrypt(env, url, `webhook-url:${id}`),
      host,
      events,
      secretEncrypted: await encrypt(env, secret, `webhook-secret:${id}`),
      createdBy: audit.userId,
    },
    audit,
  );
  const results = await env.DB.batch(statements);
  if ((results[1]?.meta.changes ?? 0) === 0) {
    throw new ServiceError(
      409,
      "too_many_webhooks",
      `A domain can have at most ${WEBHOOKS_MAX} webhooks. Delete one first.`,
    );
  }
  const row = await findWebhook(env.DB, domainId, id);
  if (!row) throw new Error("The webhook was not saved.");
  return { webhook: webhookView(row), secret };
}

/** The keys of a change that need a fresh session: a new URL, new events, or turning it on. */
export function changeNeedsFresh(body: Record<string, unknown>): boolean {
  return body.url !== undefined || body.events !== undefined || body.active === true;
}

const CHANGE_KEYS = ["name", "url", "events", "active"] as const;

/**
 * A change of a webhook: `name`, `url`, `events`, `active` (on or off). Turning it off ends
 * its open deliveries. Turning it on starts the failure count again. The route checks the
 * fresh session for the keys of `changeNeedsFresh()`.
 */
export async function changeWebhook(
  env: AppEnv,
  domainId: number,
  id: number,
  body: Record<string, unknown>,
  audit: WebhookAudit,
): Promise<WebhookView> {
  const before = await findWebhook(env.DB, domainId, id);
  if (!before) throw notFound();
  for (const k of Object.keys(body)) {
    if (!(CHANGE_KEYS as readonly string[]).includes(k)) {
      throw new ServiceError(400, "invalid_request", `${k} cannot be changed here.`, k);
    }
  }
  const changes: WebhookChanges = {};
  if (body.name !== undefined) changes.name = parseName(body.name);
  if (body.events !== undefined) changes.events = parseEvents(body.events);
  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") {
      throw new ServiceError(400, "invalid_request", "active is true or false.", "active");
    }
    changes.active = body.active;
  }
  if (body.url !== undefined) {
    const { url, host } = await parseUrl(env, body.url);
    changes.urlEncrypted = await encrypt(env, url, `webhook-url:${id}`);
    changes.host = host;
  }
  if (Object.keys(changes).length === 0) {
    throw new ServiceError(400, "invalid_request", "Name a change: name, url, events, or active.");
  }
  const results = await env.DB.batch<WebhookRow>(
    changeWebhookStatements(env.DB, domainId, id, changes, "webhook_changed", audit),
  );
  const row = results[1]?.results[0];
  if (!row) throw notFound();
  return webhookView(row);
}

/** A new secret. It is in the answer this one time. The old one stops at once. */
export async function newWebhookSecret(
  env: AppEnv,
  domainId: number,
  id: number,
  audit: WebhookAudit,
  runtime: WebhookRuntime = webhookRuntime,
): Promise<{ webhook: WebhookView; secret: string }> {
  if (!(await findWebhook(env.DB, domainId, id))) throw notFound();
  const secret = makeSecret(runtime.bytes(SECRET_BYTES));
  const results = await env.DB.batch<WebhookRow>(
    changeWebhookStatements(
      env.DB,
      domainId,
      id,
      { secretEncrypted: await encrypt(env, secret, `webhook-secret:${id}`) },
      "webhook_secret_made",
      audit,
    ),
  );
  const row = results[1]?.results[0];
  if (!row) throw notFound();
  return { webhook: webhookView(row), secret };
}

/**
 * Deletes a webhook and its deliveries (Q95). The owner types the host of the webhook, and it
 * must be the host exactly. An empty text never passes. The `webhook_removed` row is the first
 * statement of the batch.
 */
export async function removeWebhook(
  db: D1Database,
  domainId: number,
  id: number,
  confirm: unknown,
  audit: WebhookAudit,
): Promise<void> {
  const row = await findWebhook(db, domainId, id);
  if (!row) throw notFound();
  const typed = typeof confirm === "string" ? confirm.trim() : "";
  if (typed === "" || row.host === "" || typed !== row.host) {
    throw new ServiceError(
      400,
      "confirm_mismatch",
      `To confirm, type ${row.host} exactly.`,
      "confirm",
    );
  }
  const results = await db.batch(deleteWebhookStatements(db, domainId, id, audit));
  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) throw notFound();
}

export interface TestResult {
  /** The HTTP status of the answer, or null when there was none. */
  status: number | null;
  /** The status as text, or a fixed code (for example `timeout` or `blocked_url`). */
  code: string;
  delivered: boolean;
}

/**
 * "Send test event": one `webhook.test` row for this webhook, sent now, through the same
 * claim, URL rules, signature, and codes as every delivery. It is tried one time. Its rows
 * count in `api_rows` (Q79): the outbox row (3) and the delivery (`DELIVERY_ROWS`). 409 for a
 * webhook that is off, 429 when the full `D1_WRITE_BUDGET` would be passed.
 */
export async function sendTestEvent(
  env: AppEnv,
  domainId: number,
  id: number,
  runtime: WebhookRuntime = webhookRuntime,
): Promise<TestResult> {
  const row = await findWebhook(env.DB, domainId, id);
  if (!row) throw notFound();
  if (row.active !== 1) {
    throw new ServiceError(409, "webhook_off", "This webhook is off. Turn it on first.");
  }
  const now = runtime.now();
  const day = dayOf(now);
  const eventId = newEventId(runtime);
  const config = readConfig(env);
  const budget = { kind: "full", budget: config.d1WriteBudget } as const;
  const outboxRows = 3;
  try {
    await env.DB.batch([
      apiBudgetGate(env.DB, day, budget, {
        rows: outboxRows + DELIVERY_ROWS,
        copies: [],
        domainId,
      }),
      addApiRows(env.DB, day, { rows: outboxRows, copies: [], domainId }),
      testEventStatement(env.DB, domainId, id, eventId, now),
    ]);
  } catch (e) {
    if (e instanceof Error && /constraint failed/i.test(e.message)) throw budgetReached(now);
    throw e;
  }
  const round = await deliverDue(env, domainId, runtime, { webhookId: id, id: eventId });
  const outcome = round?.outcomes.find((o) => o.webhookId === id && o.id === eventId);
  if (!outcome) {
    // Not sent: the webhook went off, or the budget was used in between. The row is not sent
    // later: a test is tried one time.
    await deliveryResultStatement(
      env.DB,
      { domainId, webhookId: id, id: eventId, code: "not_sent", status: "failed" },
      runtime.now(),
    ).run();
    throw new ServiceError(503, "not_sent", "The test event was not sent. Try again in a minute.");
  }
  return {
    status: outcome.httpStatus,
    code: outcome.code,
    delivered: outcome.status === "delivered",
  };
}
