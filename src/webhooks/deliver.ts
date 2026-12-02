import { dayOf } from "../../shared/day";
import { WEBHOOK_BODY_MAX } from "../../shared/webhook-events";
import { decrypt } from "../auth/crypto";
import { readConfig } from "../config";
import type { LinkRow, WebhookRow } from "../db/types";
import {
  type ClaimedDelivery,
  type ClaimScope,
  claimStatement,
  type DeliveryResult,
  deliveryResultStatement,
  installHostsStatement,
  linksForStatement,
  MAX_ATTEMPTS,
  tagsForStatement,
  type WebhookRound,
  webhookRoundStatements,
  webhooksForStatement,
} from "../db/webhook-deliveries";
import { addApiRows } from "../db/write-usage";
import type { AppEnv } from "../env";
import { eventIdFrom, renderBody, subjectLinkIds } from "./events";
import { messageId, signatureHeaders } from "./sign";
import { checkUrlForSend, installHosts } from "./url";

/**
 * Webhook delivery (docs/plan-phase-3.md, section 3, "Delivery", Q83, Q85, Q87, Q97). This is
 * the only file that calls `fetch()` for a webhook (a test checks it).
 *
 * A round:
 *
 * 1. The claim: one statement that takes due rows (src/db/webhook-deliveries.ts).
 * 2. One read: the webhooks, the hostnames of the install, and the links and tags of the
 *    bodies.
 * 3. For each claimed row: decrypt the URL and the secret, run the URL rules again, build the
 *    body from the link rows as they are now, sign it, and send it. The rows of one webhook go
 *    one after the other, oldest first. Up to `PARALLEL_WEBHOOKS` webhooks at the same time.
 * 4. One batch writes the results, the webhook rows, and (in a request) the rows of the round
 *    in `write_usage.api_rows` (Q79).
 *
 * The request has a fixed set of headers. It has no cookie, no `Authorization`, and no header
 * of the request that started it. `redirect: "manual"`: a 3xx answer is a failure (`redirect`)
 * and its `Location` is not read. The time limit is 5 seconds. The answer's body is never
 * read: it is cancelled, and only the status is kept. A failure stores a status or a fixed
 * code (`SendCode`), never an error message or a body. Nothing is logged.
 */

/** The fixed codes of a failed send. A send that got an answer stores its HTTP status. */
export type SendCode =
  | "timeout"
  | "network"
  | "redirect"
  | "blocked_url"
  | "too_large"
  | "secret_error"
  | "expired"
  | "webhook_off"
  // A test event that was not sent (the webhook went off, or the budget was used in between).
  | "not_sent";

/** The time limit of one send (Q97). */
export const SEND_TIMEOUT_MS = 5_000;

/** The most sends of one round in a request. The Free plan allows 50 requests to other hosts. */
export const REQUEST_SEND_LIMIT = 20;

/**
 * The most sends to one webhook in one round. They go one after the other, so 4 sends of 5
 * seconds stay inside the 30 seconds of `waitUntil()`.
 */
export const PER_WEBHOOK_LIMIT = 4;

/** Webhooks sent to at the same time. Workers allow 6 open connections. */
export const PARALLEL_WEBHOOKS = 5;

/**
 * Rows that one delivery costs in the write budget (Q79): 2 for the claim, 1 for the result,
 * 1 for the webhook row, and 1 spare.
 */
export const DELIVERY_ROWS = 5;

export const USER_AGENT = "CLCK-Webhooks/1";

/**
 * The address that every webhook request names as its client, in `X-Real-IP`: the address of
 * Cloudflare's Workers. Cloudflare gives a request to another zone this client address. For
 * a receiver in the same zone as the Worker, Cloudflare takes the client address that the
 * receiver sees from `X-Real-IP`, which would otherwise be the address of the person whose
 * request started the send. Setting it to this fixed value keeps the address of every person
 * out of every webhook request. This file never reads an IP header: the value is a constant.
 * Source: https://developers.cloudflare.com/fundamentals/reference/http-headers/
 */
export const WORKERS_CLIENT_IP = "2a06:98c0:3600::103";

/** The clock, the random source, and `fetch` of the webhook code. Tests replace them. */
export interface WebhookRuntime {
  now(): number;
  /**
   * The time in `webhook-timestamp`, which a receiver compares with its own clock. Default
   * `now()`. The daily job keeps one time for its claims (the start of its run) and signs
   * with the real clock.
   */
  signedAt?(): number;
  bytes(n: number): Uint8Array<ArrayBuffer>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export const webhookRuntime: WebhookRuntime = {
  now: () => Date.now(),
  bytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  fetch: (url, init) => fetch(url, init),
};

/** A random event ID (a 53-bit number). The events of one request count up from it. */
export function newEventId(runtime: WebhookRuntime = webhookRuntime): number {
  return eventIdFrom(runtime.bytes(8));
}

/** The result of one claimed delivery after its attempt. */
export interface DeliveryOutcome extends DeliveryResult {
  /** The HTTP status of the answer, or null when there was none. */
  httpStatus: number | null;
}

export interface RoundResult {
  /** Rows that the claim took. */
  claimed: number;
  outcomes: DeliveryOutcome[];
  /** The results of `RoundOptions.before`. */
  before: D1Result[];
}

export interface RoundOptions {
  scope: ClaimScope;
  limit: number;
  perWebhook: number;
  /** `D1_WRITE_BUDGET` for the claim's check, or 0 for none (Q79). */
  budget: number;
  /** In a request: add the rows of the round to `write_usage.api_rows`. */
  countApiRows: boolean;
  /** Only this delivery ("Send test event"). */
  only?: { webhookId: number; id: number };
  /**
   * Statements that run in the batch of the claim, before it (the daily job's expiry and its
   * count of due rows). Their results are in `RoundResult.before`.
   */
  before?: D1PreparedStatement[];
  runtime: WebhookRuntime;
}

/** One D1 call. The daily job passes its own, which counts the call and its rows. */
export type Batch = (statements: D1PreparedStatement[]) => Promise<D1Result[]>;

interface Prepared {
  delivery: ClaimedDelivery;
  hook: WebhookRow;
  /** The URL, headers, and body, or the code that ends the attempt before a send. */
  send: { url: string; secret: string; body: string } | { code: SendCode };
}

function rows<T>(result: D1Result | undefined): T[] {
  return (result?.results ?? []) as T[];
}

const key = (domainId: number, id: number) => `${domainId}:${id}`;

/**
 * One delivery round. Throws only on a D1 error. `deliverDue()` is the version for a request,
 * which never throws.
 */
export async function runRound(env: AppEnv, batch: Batch, o: RoundOptions): Promise<RoundResult> {
  const db = env.DB;
  const claimedAt = o.runtime.now();
  const before = o.before ?? [];
  const first = await batch([
    ...before,
    claimStatement(db, {
      scope: o.scope,
      now: claimedAt,
      limit: o.limit,
      perWebhook: o.perWebhook,
      budget: o.budget,
      day: dayOf(claimedAt),
      rowsEach: DELIVERY_ROWS,
      ...(o.only ? { only: o.only } : {}),
    }),
  ]);
  const head = first.slice(0, before.length);
  const claimed = rows<ClaimedDelivery>(first[before.length]);
  if (claimed.length === 0) return { claimed: 0, outcomes: [], before: head };

  // The read: webhooks, hostnames, links, tags.
  const hookPairs = new Map<string, [number, number]>();
  const linkPairs = new Map<string, [number, number]>();
  for (const d of claimed) {
    hookPairs.set(key(d.domain_id, d.webhook_id), [d.domain_id, d.webhook_id]);
    for (const id of subjectLinkIds(d)) linkPairs.set(key(d.domain_id, id), [d.domain_id, id]);
  }
  const [hooks, domains, links, tags] = await batch([
    webhooksForStatement(db, [...hookPairs.values()]),
    installHostsStatement(db),
    linksForStatement(db, [...linkPairs.values()]),
    tagsForStatement(db, [...linkPairs.values()]),
  ]);
  const hookOf = new Map(rows<WebhookRow>(hooks).map((h) => [key(h.domain_id, h.id), h]));
  const domainRows = rows<{ id: number; hostname: string }>(domains);
  const hostnameOf = new Map(domainRows.map((d) => [d.id, d.hostname]));
  const hosts = installHosts(env, domainRows);
  const linkOf = new Map(rows<LinkRow>(links).map((l) => [key(l.domain_id, l.id), l]));
  const tagsOf = new Map<string, string[]>();
  for (const t of rows<{ domain_id: number; link_id: number; tag: string }>(tags)) {
    const k = key(t.domain_id, t.link_id);
    tagsOf.set(k, [...(tagsOf.get(k) ?? []), t.tag]);
  }

  // Each claimed row with its webhook. A row whose webhook was deleted since is gone too.
  // The URL and the secret of each webhook are decrypted one time.
  const targets = new Map<string, Target>();
  // The rows of one event for each webhook have the same body: it is made one time.
  const bodies = new Map<string, string | null>();
  const prepared: Prepared[] = [];
  for (const delivery of claimed) {
    const k = key(delivery.domain_id, delivery.webhook_id);
    const hook = hookOf.get(k);
    if (!hook) continue;
    if (!targets.has(k)) targets.set(k, await targetOf(env, hook));
    prepared.push({
      delivery,
      hook,
      send: prepare(delivery, targets.get(k) ?? null, hosts, bodies, {
        hostname: hostnameOf.get(delivery.domain_id) ?? "",
        link: (id) => linkOf.get(key(delivery.domain_id, id)),
        tags: (id) => tagsOf.get(key(delivery.domain_id, id)) ?? [],
      }),
    });
  }

  // The rows of one webhook in order, oldest first. Up to PARALLEL_WEBHOOKS webhooks at a time.
  const queues = new Map<string, Prepared[]>();
  for (const p of prepared) {
    const k = key(p.hook.domain_id, p.hook.id);
    queues.set(k, [...(queues.get(k) ?? []), p]);
  }
  for (const queue of queues.values()) {
    queue.sort(
      (a, b) => a.delivery.created_at - b.delivery.created_at || a.delivery.id - b.delivery.id,
    );
  }
  const outcomes = new Map<Prepared, DeliveryOutcome>();
  const lists = [...queues.values()];
  const workers = Array.from({ length: Math.min(PARALLEL_WEBHOOKS, lists.length) }, async () => {
    for (let list = lists.shift(); list; list = lists.shift()) {
      for (const p of list) {
        const outcome = await attempt(p, o.runtime);
        outcomes.set(p, outcome);
        // 410: the receiver is gone. The webhook is turned off, and its other rows end
        // without a send (`webhook_off`).
        if (outcome.httpStatus === 410) break;
      }
    }
  });
  await Promise.all(workers);

  // The results, in one batch.
  const now = o.runtime.now();
  const statements: D1PreparedStatement[] = [];
  const done: DeliveryOutcome[] = [];
  const rounds = new Map<string, WebhookRound>();
  for (const p of prepared) {
    const outcome = outcomes.get(p);
    if (!outcome) continue;
    done.push(outcome);
    statements.push(deliveryResultStatement(db, outcome, now));
    const k = key(p.hook.domain_id, p.hook.id);
    const round = rounds.get(k) ?? {
      domainId: p.hook.domain_id,
      webhookId: p.hook.id,
      outcomes: [],
      lastCode: outcome.code,
      gone: false,
    };
    round.outcomes.push(outcome.status === "delivered");
    round.lastCode = outcome.code;
    round.gone ||= outcome.httpStatus === 410;
    rounds.set(k, round);
  }
  for (const round of rounds.values()) statements.push(...webhookRoundStatements(db, round, now));
  if (o.countApiRows) {
    statements.push(
      addApiRows(db, dayOf(now), {
        rows: claimed.length * DELIVERY_ROWS,
        copies: [],
        domainId: 0,
      }),
    );
  }
  if (statements.length > 0) await batch(statements);
  return { claimed: claimed.length, outcomes: done, before: head };
}

/** Decrypts, checks, builds, and signs one attempt, or returns the code that ends it. */
function prepare(
  delivery: ClaimedDelivery,
  target: Target,
  hosts: readonly string[],
  bodies: Map<string, string | null>,
  ctx: Parameters<typeof renderBody>[1],
): Prepared["send"] {
  if (!target) return { code: "secret_error" };
  const check = checkUrlForSend(target.url, hosts);
  if (!check.ok) return { code: "blocked_url" };
  // Every input of the body is in the key, so a body is used again only for the same event.
  const k = JSON.stringify([
    delivery.domain_id,
    delivery.id,
    delivery.event_type,
    delivery.created_at,
    delivery.subject,
  ]);
  let body = bodies.get(k);
  if (body === undefined) {
    const made = renderBody(delivery, ctx);
    body = new TextEncoder().encode(made).length > WEBHOOK_BODY_MAX ? null : made;
    bodies.set(k, body);
  }
  if (body === null) return { code: "too_large" };
  return { url: check.url, secret: target.secret, body };
}

/** The URL and the secret of a webhook, or null when one cannot be decrypted. */
type Target = { url: string; secret: string } | null;

async function targetOf(env: AppEnv, hook: WebhookRow): Promise<Target> {
  try {
    return {
      url: await decrypt(env, hook.url_encrypted, `webhook-url:${hook.id}`),
      secret: await decrypt(env, hook.secret_encrypted, `webhook-secret:${hook.id}`),
    };
  } catch {
    return null;
  }
}

/** Codes that end a delivery at once: another attempt cannot go better. */
const FINAL_CODES: readonly string[] = ["blocked_url", "too_large"];

/** Sends one attempt and returns its outcome. Never throws. */
async function attempt(p: Prepared, runtime: WebhookRuntime): Promise<DeliveryOutcome> {
  const d = p.delivery;
  let code: string;
  let httpStatus: number | null = null;
  if ("code" in p.send) {
    code = p.send.code;
  } else {
    try {
      const id = messageId(d.id);
      const timestamp = Math.floor((runtime.signedAt?.() ?? runtime.now()) / 1000);
      const headers = {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-Real-IP": WORKERS_CLIENT_IP,
        ...(await signatureHeaders(p.send.secret, id, timestamp, p.send.body)),
      };
      const res = await runtime.fetch(p.send.url, {
        method: "POST",
        headers,
        body: p.send.body,
        redirect: "manual",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      httpStatus = res.status;
      try {
        await res.body?.cancel();
      } catch {
        // The body is not needed.
      }
      code = res.status >= 300 && res.status < 400 ? "redirect" : String(res.status);
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      code = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
    }
  }
  const delivered = httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
  const final =
    FINAL_CODES.includes(code) ||
    httpStatus === 410 ||
    d.attempts >= MAX_ATTEMPTS ||
    // "Send test event" is tried one time.
    d.event_type === "webhook.test";
  return {
    domainId: d.domain_id,
    webhookId: d.webhook_id,
    id: d.id,
    code,
    httpStatus,
    status: delivered ? "delivered" : final ? "failed" : "pending",
  };
}

/**
 * One round for a domain, in a request: at most `REQUEST_SEND_LIMIT` sends, counted in
 * `api_rows`, and nothing when the full `D1_WRITE_BUDGET` would be passed (the rows then wait
 * for the daily job). Never throws, never logs: null on any error.
 */
export async function deliverDue(
  env: AppEnv,
  domainId: number,
  runtime: WebhookRuntime = webhookRuntime,
  only?: { webhookId: number; id: number },
): Promise<RoundResult | null> {
  try {
    return await runRound(env, (s) => env.DB.batch(s), {
      scope: { domainId },
      limit: REQUEST_SEND_LIMIT,
      perWebhook: PER_WEBHOOK_LIMIT,
      budget: readConfig(env).d1WriteBudget,
      countApiRows: true,
      runtime,
      ...(only ? { only } : {}),
    });
  } catch {
    return null;
  }
}

/**
 * Starts the first attempt of new events after the response (Q83): in `ctx.waitUntil()`, in a
 * later microtask, so the response never waits for a send. Nothing when the change wrote no
 * outbox row.
 */
export function deliverAfterResponse(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  env: AppEnv,
  domainId: number,
  outbox: number,
): void {
  if (outbox <= 0) return;
  ctx.waitUntil(
    Promise.resolve()
      .then(() => deliverDue(env, domainId))
      .catch(() => {}),
  );
}
