import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";
import type { WebhookEvent } from "../../../shared/webhook-events";
import { handleRequest } from "../../../src/app";
import { createApiToken } from "../../../src/auth/api-tokens";
import type { WebhookDeliveryRow, WebhookRow } from "../../../src/db/types";
import type { AppEnv } from "../../../src/env";
import { type WebhookRuntime, webhookRuntime } from "../../../src/webhooks/deliver";
import { createWebhook } from "../../../src/webhooks/service";

/** A request that a webhook sent, as the fake receiver saw it. */
export interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestInit["redirect"];
  signal: AbortSignal | null;
  /** The answer that the receiver gave, so a test can see that its body was not read. */
  answer: Response | null;
}

/** What the fake receiver answers: a response, or a failure without one. */
export type Answer = Response | "timeout" | "network";

/**
 * A fake `fetch` for webhooks. Records each request and answers with `reply` (default 200).
 * No test sends a request to the network.
 */
export function receiver(
  reply: (sent: Sent, index: number) => Answer | Promise<Answer> = () => new Response("ok"),
): { sent: Sent[]; fetch: WebhookRuntime["fetch"] } {
  const sent: Sent[] = [];
  const fetch: WebhookRuntime["fetch"] = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: Sent = {
      url,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : "",
      redirect: init.redirect,
      signal: init.signal ?? null,
      answer: null,
    };
    sent.push(call);
    const answer = await reply(call, sent.length - 1);
    if (answer === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    if (answer === "network") throw new TypeError("Network connection lost.");
    call.answer = answer;
    return answer;
  };
  return { sent, fetch };
}

/** Replaces the `fetch` of the webhook runtime for the routes. Restore it with `mockRestore()`. */
export function fakeRouteFetch(fake: ReturnType<typeof receiver>) {
  return vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
}

/** A runtime with a clock that the test moves and a fake `fetch`. */
export function testRuntime(
  fake: ReturnType<typeof receiver>,
  start = Date.now(),
): WebhookRuntime & { time: number } {
  const rt = {
    time: start,
    now: () => rt.time,
    bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
    fetch: fake.fetch,
  };
  return rt;
}

/** Makes a webhook through the service (with real encryption). Returns its ID and secret. */
export async function makeWebhook(
  domainId: number,
  o: { url?: string; events?: WebhookEvent[]; name?: string; userId?: number | null } = {},
): Promise<{ id: number; secret: string }> {
  const made = await createWebhook(
    env as AppEnv,
    domainId,
    {
      name: o.name ?? "Receiver",
      url: o.url ?? "https://hooks.example.org/in?token=t0p",
      events: o.events ?? ["links.created", "links.updated", "links.deleted"],
    },
    { userId: o.userId ?? null, ua: null, now: Date.now() },
  );
  return { id: made.webhook.id, secret: made.secret };
}

export async function deliveryRows(): Promise<WebhookDeliveryRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM webhook_deliveries ORDER BY created_at, id, webhook_id",
  ).all<WebhookDeliveryRow>();
  return rows.results;
}

export async function webhookRow(id: number): Promise<WebhookRow | null> {
  return env.DB.prepare("SELECT * FROM webhooks WHERE id = ?").bind(id).first<WebhookRow>();
}

/** The parsed subject of a delivery. */
export function subjectOf(row: Pick<WebhookDeliveryRow, "subject">): {
  ids?: number[];
  changed?: string[];
  previous_destination?: string;
} {
  return JSON.parse(row.subject) as never;
}

/** An API token of a domain with every scope. */
export async function apiToken(domainId: number): Promise<string> {
  const { token } = await createApiToken(env.DB, domainId, {
    name: "Test",
    scopes: ["links:read", "links:write", "stats:read"],
    expiresAt: null,
    createdBy: null,
  });
  return token;
}

/**
 * Calls the router with a test execution context, then waits for every `waitUntil()` promise,
 * so the deliveries of the request are done when this returns.
 */
export async function callAndWait(url: string, init: RequestInit, o: Partial<AppEnv> = {}) {
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(url, { redirect: "manual", ...init }),
    { ...env, ...o } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
