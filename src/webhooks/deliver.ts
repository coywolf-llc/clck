import { dayOf } from "../../shared/day";
import { WEBHOOK_BODY_MAX } from "../../shared/webhook-events";
import { decrypt } from "../auth/crypto";
import { REQUEST_WEBHOOK_SENDS, requestSendLimit } from "../budget";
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
  releaseStatement,
  tagsForStatement,
  type WebhookRound,
  webhookRoundStatements,
  webhookStatesStatement,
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
 *    Before a send, when the last read of the webhooks is more than `STATE_FRESH_MS` old, one
 *    small statement reads `active` and `updated_at` of the round's webhooks again: a webhook
 *    that was turned off, deleted, or changed since gets no more sends of this round. Sends
 *    start only in the first `SEND_WINDOW_MS` of the round, so every send has ended before
 *    the first retry time (1 minute) lets another round take the same row.
 * 4. One batch writes the results, the webhook rows, and (in a request) the rows of the round
 *    in `write_usage.api_rows` (Q79). It also gives back the claimed rows that were not sent
 *    because the time was up or the webhook changed: their attempt is not counted.
 *
 * A row of a webhook that is off is not sent and not ended here: the daily job ends such rows
 * in limited steps. A `link.click_threshold` row of a link that was deleted since ends without
 * a send (`link_deleted`).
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
  // A click-threshold event of a link that was deleted before the send. Never sent.
  | "link_deleted"
  // A test event that was not sent (the webhook went off, or the budget was used in between).
  | "not_sent";

/** The time limit of one send (Q97). */
export const SEND_TIMEOUT_MS = 5_000;

/**
 * The most sends of one round in a request, without a write budget (`D1_WRITE_BUDGET=0`, the
 * Workers Paid plan values). With a budget it is 4: see `requestSendLimit()` in src/budget.ts.
 */
export const REQUEST_SEND_LIMIT = REQUEST_WEBHOOK_SENDS;

/**
 * The most sends to one webhook in one round of a request. They go one after the other, so 4
 * sends of 5 seconds stay inside the 30 seconds of `waitUntil()`.
 */
export const PER_WEBHOOK_LIMIT = 4;

/**
 * A send starts only this long after the claim of its round. The time limit of a send is 5
 * seconds, so every send has ended 55 seconds after the claim. The first retry time of a
 * claimed row is 60 seconds after the claim: no other round takes a row while it is sent.
 */
export const SEND_WINDOW_MS = 50_000;

/**
 * Before a send, the round reads `active` and `updated_at` of its webhooks again when its last
 * read is older than this. So a webhook that the owner turned off, deleted, or gave a new URL
 * gets at most the send that is on its way and the sends of the next second.
 */
export const STATE_FRESH_MS = 1_000;

/** Webhooks sent to at the same time. Workers allow 6 open connections. */
export const PARALLEL_WEBHOOKS = 5;

/**
 * Rows that one delivery costs in the write budget (Q79): 2 for the claim, 1 for the result,
 * 1 for the webhook row, and 1 spare.
 */
export const DELIVERY_ROWS = 5;

export const USER_AGENT = "CLCK-Webhooks/1";

/**
 * The address that every webhook request names as its client in `X-Real-IP`: the address of
 * Cloudflare's Workers. What Cloudflare's documentation says about the client address of a
 * request that a Worker sends ("CF-Connecting-IP in Worker subrequests"):
 * - A receiver in the same zone as the Worker: `CF-Connecting-IP` reflects `X-Real-IP`, which
 *   would otherwise be the address of the person whose request started the send. This is why
 *   the constant is set.
 * - A receiver in another Cloudflare zone: Cloudflare sets `CF-Connecting-IP` to this address
 *   itself.
 * - A receiver that is not behind Cloudflare: the Worker controls the client address headers.
 *   It gets a person's address only when the Worker forwards the headers of the request that
 *   started the send, and a webhook request never has a header of that request.
 * The code never sets `CF-Connecting-IP`: Cloudflare's error 1000 page names a request with
 * that header as a cause, so it could stop the delivery to a receiver behind Cloudflare.
 * This file never reads a header: the value is a constant.
 * Sources: https://developers.cloudflare.com/fundamentals/reference/http-headers/ and
 * https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1000/
 */
export const WORKERS_CLIENT_IP = "2a06:98c0:3600::103";

/**
 * The headers of every webhook request besides the signature. No cookie, no `Authorization`,
 * and nothing from the request that started the send.
 */
const FIXED_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": USER_AGENT,
  "X-Real-IP": WORKERS_CLIENT_IP,
} as const;

/** The clock, the random source, and `fetch` of the webhook code. Tests replace them. */
export interface WebhookRuntime {
  /** The time of the claim: a row is due, or past its expiry, at this time. */
  now(): number;
  /**
   * The clock that moves during a round. Default `now()`. The next attempt of a claimed row
   * counts from it, and so do the time limits of a round. The daily job keeps one `now()` for
   * its claims (the start of its run), and this is the clock of its run.
   */
  clock?(): number;
  /**
   * The time in `webhook-timestamp`, which a receiver compares with its own clock. Default
   * `clock()`. The daily job signs with the real clock.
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
  /** The attempts whose result was written. A row that was finished or gone has none. */
  outcomes: DeliveryOutcome[];
  /** Claimed rows that were not sent and are due again (the time was up, or the webhook changed). */
  released: number;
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
  /** Only this `webhook.test` delivery ("Send test event"). */
  only?: { webhookId: number; id: number };
  /**
   * True when the round may make one more D1 call to read its webhooks again (the daily job
   * has a limit of calls). Default: always. When it is false and the last read is too old,
   * the sends that are left wait for a later round.
   */
  canRead?: () => boolean;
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

/** `active` and `updated_at` of a webhook, as the round last read them. */
type HookState = Pick<WebhookRow, "active" | "updated_at">;

/**
 * One delivery round. Throws only on a D1 error. `deliverDue()` is the version for a request,
 * which never throws.
 */
export async function runRound(env: AppEnv, batch: Batch, o: RoundOptions): Promise<RoundResult> {
  const db = env.DB;
  const clock = () => o.runtime.clock?.() ?? o.runtime.now();
  const claimedAt = o.runtime.now();
  const startedAt = clock();
  const before = o.before ?? [];
  const first = await batch([
    ...before,
    claimStatement(db, {
      scope: o.scope,
      now: claimedAt,
      retryFrom: startedAt,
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
  if (claimed.length === 0) return { claimed: 0, outcomes: [], released: 0, before: head };

  // The read: webhooks, hostnames, links, tags.
  const hookPairs = new Map<string, [number, number]>();
  const linkPairs = new Map<string, [number, number]>();
  for (const d of claimed) {
    hookPairs.set(key(d.domain_id, d.webhook_id), [d.domain_id, d.webhook_id]);
    for (const id of subjectLinkIds(d)) linkPairs.set(key(d.domain_id, id), [d.domain_id, id]);
  }
  let statesAt = clock();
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

  // Each claimed row with its webhook. A row whose webhook was deleted since is gone too. A
  // row whose webhook is off now is not sent: it waits for the daily job to end it.
  // The URL and the secret of each webhook are decrypted one time.
  const targets = new Map<string, Target>();
  // The rows of one event for each webhook have the same body: it is made one time.
  const bodies = new Map<string, string | null>();
  const prepared: Prepared[] = [];
  for (const delivery of claimed) {
    const k = key(delivery.domain_id, delivery.webhook_id);
    const hook = hookOf.get(k);
    if (hook?.active !== 1) continue;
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

  // The state of the round's webhooks, read again when it is older than STATE_FRESH_MS. One
  // read serves every queue that waits for it. A read that fails, or that the caller has no
  // call for, answers false: nothing more is sent on a state that may be old.
  let states = new Map<string, HookState>(hookOf);
  let reading: Promise<boolean> | null = null;
  const freshStates = (): Promise<boolean> => {
    if (clock() - statesAt <= STATE_FRESH_MS) return Promise.resolve(true);
    if (reading) return reading;
    if (o.canRead && !o.canRead()) return Promise.resolve(false);
    const at = clock();
    reading = batch([webhookStatesStatement(db, [...hookPairs.values()])])
      .then(([read]) => {
        states = new Map(
          rows<HookState & { domain_id: number; id: number }>(read).map((h) => [
            key(h.domain_id, h.id),
            h,
          ]),
        );
        statesAt = at;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        reading = null;
      });
    return reading;
  };

  const outcomes = new Map<Prepared, DeliveryOutcome>();
  /** Claimed rows that were not sent and go back: their attempt is not counted. */
  const released: Prepared[] = [];
  const lists = [...queues.values()];
  const workers = Array.from({ length: Math.min(PARALLEL_WEBHOOKS, lists.length) }, async () => {
    for (let list = lists.shift(); list; list = lists.shift()) {
      for (let i = 0; i < list.length; i++) {
        const p = list[i] as Prepared;
        // The time of the round is up, or the state of the webhook cannot be read again.
        if (clock() - startedAt > SEND_WINDOW_MS || !(await freshStates())) {
          released.push(...list.slice(i));
          break;
        }
        const state = states.get(key(p.hook.domain_id, p.hook.id));
        // Deleted (its rows are gone), or off (its rows wait for the daily job to end them).
        if (state?.active !== 1) break;
        // Changed (a new URL, secret, or event list): the rows go with the next round.
        if (state.updated_at !== p.hook.updated_at) {
          released.push(...list.slice(i));
          break;
        }
        const outcome = await attempt(p, o.runtime);
        outcomes.set(p, outcome);
        // 410: the receiver is gone. The webhook is turned off, and its other rows are not sent.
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
    // An event that was never sent says nothing about the receiver.
    if (NO_SEND_CODES.includes(outcome.code)) continue;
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
  for (const p of released) statements.push(releaseStatement(db, p.delivery, claimedAt));
  if (o.countApiRows) {
    statements.push(
      addApiRows(db, dayOf(now), {
        rows: claimed.length * DELIVERY_ROWS,
        copies: [],
        domainId: 0,
      }),
    );
  }
  if (statements.length === 0) {
    return { claimed: claimed.length, outcomes: [], released: 0, before: head };
  }
  const written = await batch(statements);
  return {
    claimed: claimed.length,
    // A row that was finished or deleted during its send has no result: it is not reported.
    outcomes: done.filter((_, i) => (written[i]?.meta?.changes ?? 0) > 0),
    released: released.length,
    before: head,
  };
}

/** Decrypts, checks, builds, and signs one attempt, or returns the code that ends it. */
function prepare(
  delivery: ClaimedDelivery,
  target: Target,
  hosts: readonly string[],
  bodies: Map<string, string | null>,
  ctx: Parameters<typeof renderBody>[1],
): Prepared["send"] {
  // A click threshold of a link that was deleted after the rollup made the event: no send.
  if (delivery.event_type === "link.click_threshold") {
    const [id] = subjectLinkIds(delivery);
    const link = id === undefined ? undefined : ctx.link(id);
    if (!link || link.deleted_at !== null) return { code: "link_deleted" };
  }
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
const FINAL_CODES: readonly string[] = ["blocked_url", "too_large", "link_deleted"];

/** Codes of an event that ends without a send and without a fault of the webhook. */
const NO_SEND_CODES: readonly string[] = ["link_deleted"];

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
      const signedAt = runtime.signedAt?.() ?? runtime.clock?.() ?? runtime.now();
      const headers = {
        ...FIXED_HEADERS,
        ...(await signatureHeaders(p.send.secret, id, Math.floor(signedAt / 1000), p.send.body)),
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
 * One round for a domain, in a request: at most `requestSendLimit()` sends (src/budget.ts),
 * counted in `api_rows`, and nothing when the full `D1_WRITE_BUDGET` would be passed (the rows
 * then wait for the daily job). Never throws, never logs: null on any error.
 */
export async function deliverDue(
  env: AppEnv,
  domainId: number,
  runtime: WebhookRuntime = webhookRuntime,
  only?: { webhookId: number; id: number },
): Promise<RoundResult | null> {
  try {
    const config = readConfig(env);
    return await runRound(env, (s) => env.DB.batch(s), {
      scope: { domainId },
      // A test event is one send.
      limit: only ? 1 : requestSendLimit(config),
      perWebhook: PER_WEBHOOK_LIMIT,
      budget: config.d1WriteBudget,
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
