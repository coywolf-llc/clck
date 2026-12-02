import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import { encrypt } from "../../src/auth/crypto";
import { REQUEST_WEBHOOK_SENDS_FREE, requestSendLimit } from "../../src/budget";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow, WebhookRow } from "../../src/db/types";
import { RETRY_AFTER_MS } from "../../src/db/webhook-deliveries";
import type { AppEnv } from "../../src/env";
import { createBulk } from "../../src/links/create-many";
import { changeLink, createLink } from "../../src/links/service";
import {
  DELIVERY_ROWS,
  deliverDue,
  REQUEST_SEND_LIMIT,
  USER_AGENT,
  WORKERS_CLIENT_IP,
  webhookRuntime,
} from "../../src/webhooks/deliver";
import { sendTestEvent } from "../../src/webhooks/service";
import { sign } from "../../src/webhooks/sign";
import { visitor } from "../fixtures/visitors";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain } from "./helpers/db";
import {
  type Answer,
  apiToken,
  callAndWait,
  deliveryRows,
  makeWebhook,
  receiver,
  subjectOf,
  testRuntime,
  webhookRow,
} from "./helpers/webhooks";

/**
 * Webhook delivery (docs/plan-phase-3.md, Task 9, "Delivery", Q83, Q85, Q87, Q97) with a
 * replaced `fetch`. No test sends a request to the network.
 */

const api = { userId: null, source: "api" as const };
/** The Workers Paid plan values: no write budget, so a request round sends up to 20. */
const paid = { ...env, D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" } as AppEnv;
const HOST = "https://links.example.com";
const MINUTE = 60_000;
const DAY = 86_400_000;
let a: DomainRow;

/** The names of the headers of every webhook request, in lowercase. Nothing else is sent. */
const SENT_HEADERS = [
  "content-type",
  "user-agent",
  "webhook-id",
  "webhook-signature",
  "webhook-timestamp",
  "x-real-ip",
];

async function domainRow(id: number): Promise<DomainRow> {
  return (await findDomainById(env.DB, id)) as DomainRow;
}

async function usageRows(): Promise<number> {
  return (
    (await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
      .bind(dayOf(Date.now()))
      .first<number>("api_rows")) ?? 0
  );
}

/** A link and its `links.created` event on domain `a`. */
async function event(destination = "https://example.com/e"): Promise<number> {
  return (await createLink(env.DB, a, { destination }, api)).link.id;
}

beforeEach(async () => {
  await resetDb();
  a = await domainRow(await seedDomain({ hostname: "links.example.com", is_primary: 1 }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webhook delivery", () => {
  it("answers the request while the send still waits (the first attempt is in waitUntil)", async () => {
    await makeWebhook(a.id);
    const token = await apiToken(a.id);
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const fake = receiver(async () => {
      await gate;
      return new Response("ok");
    });
    vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
    const ctx = createExecutionContext();
    const pending = handleRequest(
      new Request(`${HOST}/api/v1/links`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ destination: "https://example.com/gate" }),
      }),
      env as AppEnv,
      ctx,
    );
    try {
      const first = await Promise.race([
        pending,
        new Promise((r) => setTimeout(() => r("no response"), 2000)),
      ]);
      expect(first).toBeInstanceOf(Response);
      expect((first as Response).status).toBe(201);
      // The row is not delivered yet: the send waits at the gate.
      for (let i = 0; i < 50 && fake.sent.length === 0; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(fake.sent).toHaveLength(1);
      expect((await deliveryRows())[0]?.status).toBe("pending");
    } finally {
      open();
    }
    await waitOnExecutionContext(ctx);
    expect((await deliveryRows())[0]).toMatchObject({ status: "delivered", last_code: "200" });
  });

  it("sends a signed POST with a fixed set of headers, no redirect, and a time limit", async () => {
    const { secret } = await makeWebhook(a.id, { url: "https://hooks.example.org/in?token=abc" });
    const id = await event();
    const fake = receiver();
    const rt = testRuntime(fake);
    const round = await deliverDue(env as AppEnv, a.id, rt);
    expect(round?.claimed).toBe(1);
    const sent = fake.sent[0];
    if (!sent) throw new Error("not sent");
    expect(sent.url).toBe("https://hooks.example.org/in?token=abc");
    expect(sent.method).toBe("POST");
    expect(sent.redirect).toBe("manual");
    expect(sent.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(sent.headers).sort()).toEqual(SENT_HEADERS);
    expect(sent.headers["content-type"]).toBe("application/json");
    expect(sent.headers["user-agent"]).toBe(USER_AGENT);
    // `X-Real-IP` has the fixed address of Cloudflare's Workers, and the runtime keeps it on
    // a request. `CF-Connecting-IP` is never set: Cloudflare can refuse a request with it
    // (error 1000).
    expect(sent.headers["x-real-ip"]).toBe(WORKERS_CLIENT_IP);
    expect(sent.headers).not.toHaveProperty("cf-connecting-ip");
    expect(WORKERS_CLIENT_IP).toBe("2a06:98c0:3600::103");
    const built = new Request(sent.url, { method: "POST", headers: sent.headers, body: "{}" });
    expect(built.headers.get("X-Real-IP")).toBe(WORKERS_CLIENT_IP);
    expect(built.headers.has("CF-Connecting-IP")).toBe(false);
    const row = (await deliveryRows())[0];
    expect(sent.headers["webhook-id"]).toBe(`msg_${row?.id}`);
    expect(sent.headers["webhook-timestamp"]).toBe(String(Math.floor(rt.time / 1000)));
    expect(sent.headers["webhook-signature"]).toBe(
      await sign(secret, `msg_${row?.id}`, Math.floor(rt.time / 1000), sent.body),
    );
    const body = JSON.parse(sent.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "links.created",
      timestamp: new Date(row?.created_at ?? 0).toISOString(),
      domain: "links.example.com",
      data: { links: [{ id, slug: expect.any(String), destination: "https://example.com/e" }] },
    });
    expect(row).toMatchObject({ status: "delivered", attempts: 1, last_code: "200" });
    expect(row?.finished_at).toBe(rt.time);
  });

  it("builds a webhook request only from the fixed set of headers: no header of the request that started the send is forwarded", async () => {
    await makeWebhook(a.id);
    const token = await apiToken(a.id);
    const fake = receiver();
    vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
    // The request that starts the send has every header that can hold an address, its own
    // user agent and content type, a cookie, a referrer, and headers that no code knows.
    const incoming: Record<string, string> = {
      ...visitor(0).headers,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
      "CF-Pseudo-IPv4": "198.51.100.23",
      "CF-IPCountry": "IS",
      "CF-Ray": "8f00d1e2a3b4c5d6-KEF",
      "CF-Visitor": '{"scheme":"https"}',
      "CF-Worker": "incoming.example",
      "X-Forwarded-Proto": "https",
      "X-Cluster-Client-IP": "198.51.100.24",
      "Fastly-Client-IP": "198.51.100.25",
      Via: "1.1 incoming-proxy",
      Origin: "https://incoming.example",
      "Accept-Language": "is-IS",
      "X-Incoming-Only": "incoming-only-value",
      "webhook-id": "msg_incoming",
      "webhook-timestamp": "1000000001",
      "webhook-signature": "v1,incoming",
    };
    const res = await callAndWait(`${HOST}/api/v1/links`, {
      method: "POST",
      headers: incoming,
      body: JSON.stringify({ destination: "https://example.com/fixed-headers" }),
    });
    expect(res.status).toBe(201);
    expect(fake.sent).toHaveLength(1);
    const sent = fake.sent[0];
    if (!sent) throw new Error("not sent");
    // Exactly the fixed names. So no name of the incoming request is added.
    expect(Object.keys(sent.headers).sort()).toEqual(SENT_HEADERS);
    // No value of the incoming request, also under a name that both requests have.
    const row = (await deliveryRows())[0];
    expect(sent.headers["content-type"]).toBe("application/json");
    expect(sent.headers["user-agent"]).toBe(USER_AGENT);
    expect(sent.headers["x-real-ip"]).toBe(WORKERS_CLIENT_IP);
    expect(sent.headers["webhook-id"]).toBe(`msg_${row?.id}`);
    expect(sent.headers["webhook-timestamp"]).not.toBe("1000000001");
    expect(sent.headers["webhook-signature"]).not.toBe("v1,incoming");
    const sentValues = Object.values(sent.headers);
    for (const [name, value] of Object.entries(incoming)) {
      expect(sentValues, `the value of ${name}`).not.toContain(value);
      // Also not as a part of a value. (A short value can be in a signature by chance.)
      if (value.length >= 8) {
        expect(JSON.stringify(sent.headers), `the value of ${name}`).not.toContain(value);
      }
    }
  });

  it("never reads the body of the answer", async () => {
    await makeWebhook(a.id);
    await event();
    let pulls = 0;
    let cancelled = false;
    const answer = new Response(
      new ReadableStream(
        {
          pull: () => {
            pulls += 1;
          },
          cancel: () => {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { status: 200 },
    );
    const fake = receiver(() => answer);
    await deliverDue(env as AppEnv, a.id, testRuntime(fake));
    expect(fake.sent).toHaveLength(1);
    expect(pulls).toBe(0);
    expect(cancelled).toBe(true);
  });

  it.each([
    ["500", () => new Response("no", { status: 500 }), "500"],
    [
      "a redirect",
      () => new Response(null, { status: 301, headers: { Location: "https://10.0.0.1/" } }),
      "redirect",
    ],
    [
      "a 307",
      () => new Response(null, { status: 307, headers: { Location: "/again" } }),
      "redirect",
    ],
    ["a timeout", () => "timeout" as const, "timeout"],
    ["a network error", () => "network" as const, "network"],
    ["a 404", () => new Response("", { status: 404 }), "404"],
  ] as [string, () => Answer, string][])(
    "%s sets the time of the next attempt and keeps the row",
    async (_name, answer, code) => {
      const hook = await makeWebhook(a.id);
      await event();
      const fake = receiver(answer);
      const rt = testRuntime(fake);
      await deliverDue(env as AppEnv, a.id, rt);
      expect(fake.sent).toHaveLength(1);
      expect((await deliveryRows())[0]).toMatchObject({
        status: "pending",
        attempts: 1,
        last_code: code,
        next_attempt_at: rt.time + MINUTE,
        first_attempt_at: rt.time,
        finished_at: null,
      });
      expect(await webhookRow(hook.id)).toMatchObject({
        last_code: code,
        failures: 1,
        failing_since: rt.time,
        last_success_at: null,
        active: 1,
      });
      // Not due again before its time.
      await deliverDue(env as AppEnv, a.id, rt);
      expect(fake.sent).toHaveLength(1);
    },
  );

  it("tries at most 6 times on the retry schedule, then fails the row", async () => {
    await makeWebhook(a.id);
    await event();
    const fake = receiver(() => new Response("", { status: 503 }));
    const rt = testRuntime(fake);
    const start = rt.time;
    await deliverDue(env as AppEnv, a.id, rt);
    let due = start;
    for (const [i, delay] of RETRY_AFTER_MS.entries()) {
      due += delay;
      rt.time = due - 1;
      await deliverDue(env as AppEnv, a.id, rt);
      expect(fake.sent, `not before retry ${i + 1}`).toHaveLength(i + 1);
      rt.time = due;
      await deliverDue(env as AppEnv, a.id, rt);
      expect(fake.sent).toHaveLength(i + 2);
      due = rt.time;
    }
    const row = (await deliveryRows())[0];
    expect(row).toMatchObject({ status: "failed", attempts: 6, last_code: "503" });
    expect(row?.finished_at).toBe(rt.time);
    // A row with 6 attempts is never claimed again.
    rt.time += 10 * DAY;
    await env.DB.prepare(
      "UPDATE webhook_deliveries SET finished_at = NULL, status = 'pending'",
    ).run();
    const again = await deliverDue(env as AppEnv, a.id, rt);
    expect(again?.claimed).toBe(0);
    expect(fake.sent).toHaveLength(6);
  });

  it("turns a webhook off at once on 410, with an audit row and no user, and sends no other row", async () => {
    const hook = await makeWebhook(a.id);
    await event("https://example.com/one");
    await event("https://example.com/two");
    const fake = receiver(() => new Response("", { status: 410 }));
    await deliverDue(env as AppEnv, a.id, testRuntime(fake));
    // The first send got 410: the second row is not sent.
    expect(fake.sent).toHaveLength(1);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 0, disabled_reason: "gone" });
    // The other row is not ended here (that write has no row limit): the daily job ends it.
    expect((await deliveryRows()).map((r) => [r.status, r.last_code])).toEqual([
      ["failed", "410"],
      ["pending", null],
    ]);
    const audit = await env.DB.prepare(
      "SELECT type, user_id, target FROM auth_events WHERE type = 'webhook_disabled'",
    ).all();
    expect(audit.results).toEqual([
      { type: "webhook_disabled", user_id: null, target: "hooks.example.org" },
    ]);
    // A webhook that is off is not claimed, also after the retry time, and gets no new row.
    await event("https://example.com/three");
    expect(await deliveryRows()).toHaveLength(2);
    const later = testRuntime(fake, Date.now() + DAY);
    expect((await deliverDue(env as AppEnv, a.id, later))?.claimed).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  it("turns a webhook off after 3 days and at least 5 failed sends in a row, not before", async () => {
    const hook = await makeWebhook(a.id);
    for (let i = 0; i < 5; i++) await event(`https://example.com/f${i}`);
    const fake = receiver(() => new Response("", { status: 500 }));
    const rt = testRuntime(fake);
    // Five failures on the first day: still on.
    await deliverDue(paid, a.id, rt);
    rt.time += MINUTE;
    await deliverDue(paid, a.id, rt);
    expect(fake.sent).toHaveLength(8);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 1, failures: 8 });
    // A good send starts the count again.
    rt.time += 10 * MINUTE;
    const good = receiver();
    await deliverDue(paid, a.id, { ...rt, now: () => rt.time, fetch: good.fetch });
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 0, failing_since: null });
    // Failures for more than 3 days: off.
    for (let i = 0; i < 6; i++) await event(`https://example.com/g${i}`);
    const start = Date.now() + 2 * MINUTE;
    rt.time = start;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 1, failing_since: start });
    // An attempt on each day (the daily job), so the failures are in a row.
    for (const days of [1, 2]) {
      rt.time = start + days * DAY;
      await deliverDue(paid, a.id, rt);
      expect(await webhookRow(hook.id)).toMatchObject({ active: 1, failing_since: start });
    }
    rt.time = start + 3 * DAY;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 0, disabled_reason: "failures" });
    // The open rows are not ended here, and no round sends them.
    const sent = fake.sent.length;
    rt.time += DAY;
    expect((await deliverDue(paid, a.id, rt))?.claimed).toBe(0);
    expect(fake.sent).toHaveLength(sent);
  });

  it("sends each delivery one time when two rounds run at the same time", async () => {
    await makeWebhook(a.id);
    for (let i = 0; i < 3; i++) await event(`https://example.com/c${i}`);
    const fake = receiver(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response("ok");
    });
    const rt = testRuntime(fake);
    const [one, two] = await Promise.all([
      deliverDue(env as AppEnv, a.id, rt),
      deliverDue(env as AppEnv, a.id, rt),
    ]);
    expect((one?.claimed ?? 0) + (two?.claimed ?? 0)).toBe(3);
    expect(fake.sent).toHaveLength(3);
    expect(new Set(fake.sent.map((s) => s.headers["webhook-id"])).size).toBe(3);
    expect((await deliveryRows()).every((r) => r.status === "delivered" && r.attempts === 1)).toBe(
      true,
    );
  });

  it("sends at most 20 in one round without a budget, at most 4 for one webhook, oldest first, and at most 4 in all with a budget", async () => {
    for (let i = 0; i < 5; i++) await makeWebhook(a.id, { url: `https://h${i}.example.org/` });
    for (let i = 0; i < 6; i++) await event(`https://example.com/m${i}`);
    expect(await deliveryRows()).toHaveLength(30);
    // Events of one millisecond have no order: give each link's event its own time.
    const base = Date.now() - MINUTE;
    await env.DB.prepare(
      `UPDATE webhook_deliveries SET next_attempt_at = ?1,
         created_at = ?1 + json_extract(subject, '$.ids[0]')`,
    )
      .bind(base)
      .run();
    // With a write budget (the Free plan values): 4 sends, the oldest row of each webhook
    // first. The rest wait for a later round or for the daily job.
    expect(requestSendLimit({ d1WriteBudget: 90_000 })).toBe(REQUEST_WEBHOOK_SENDS_FREE);
    expect(REQUEST_WEBHOOK_SENDS_FREE).toBe(4);
    const few = receiver();
    const small = await deliverDue(env as AppEnv, a.id, testRuntime(few));
    expect(small?.claimed).toBe(4);
    expect(few.sent).toHaveLength(4);
    for (const s of few.sent) {
      expect(JSON.parse(s.body).data.links[0].destination).toBe("https://example.com/m0");
    }
    await env.DB.prepare(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, finished_at = NULL,
         first_attempt_at = NULL, last_code = NULL, next_attempt_at = ?1`,
    )
      .bind(base)
      .run();

    expect(requestSendLimit({ d1WriteBudget: 0 })).toBe(REQUEST_SEND_LIMIT);
    const fake = receiver();
    const round = await deliverDue(paid, a.id, testRuntime(fake));
    expect(round?.claimed).toBe(REQUEST_SEND_LIMIT);
    expect(fake.sent).toHaveLength(20);
    const byHost = new Map<string, string[]>();
    for (const s of fake.sent) {
      const host = new URL(s.url).host;
      byHost.set(host, [...(byHost.get(host) ?? []), JSON.parse(s.body).data.links[0].destination]);
    }
    for (const list of byHost.values()) {
      expect(list).toEqual([0, 1, 2, 3].map((i) => `https://example.com/m${i}`));
    }
  });

  it("sends the events of one webhook in created_at order", async () => {
    await makeWebhook(a.id);
    const links = Array.from({ length: 60 }, (_, i) => ({
      destination: `https://example.com/o/${i}`,
      slug: `o-${i}`,
    }));
    await createBulk(env.DB, a, { links }, () => api, {
      config: { d1WriteBudget: 0, maxClicksPerDay: 0 },
    });
    const fake = receiver();
    await deliverDue(env as AppEnv, a.id, testRuntime(fake));
    expect(fake.sent).toHaveLength(3);
    const firsts = fake.sent.map(
      (s) => (JSON.parse(s.body) as { data: { links: { slug: string }[] } }).data.links[0]?.slug,
    );
    expect(firsts).toEqual(["o-0", "o-25", "o-50"]);
  });

  it("does not send a body over 256 KB (too_large)", async () => {
    const hook = await makeWebhook(a.id);
    const long = `https://example.com/${"x".repeat(2000)}`;
    const ids: number[] = [];
    for (let i = 0; i < 130; i++) {
      const r = await env.DB.prepare(
        `INSERT INTO links (domain_id, slug, destination, title, status_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, 301, 0, 0) RETURNING id`,
      )
        .bind(a.id, `big${i}`, long, "t".repeat(200))
        .first<number>("id");
      ids.push(r as number);
    }
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject,
         next_attempt_at, created_at) VALUES (?, ?, 77, 'links.created', ?, ?, ?)`,
    )
      .bind(a.id, hook.id, JSON.stringify({ ids }), now, now)
      .run();
    const fake = receiver();
    await deliverDue(env as AppEnv, a.id, testRuntime(fake));
    expect(fake.sent).toEqual([]);
    expect((await deliveryRows())[0]).toMatchObject({ status: "failed", last_code: "too_large" });
  });

  it("does not call a URL that was changed in the database to one that the rules refuse", async () => {
    const hook = await makeWebhook(a.id);
    await event();
    for (const url of [
      "https://127.0.0.1/",
      "https://links.example.com/x",
      "http://hooks.example.org/",
    ]) {
      await env.DB.prepare("UPDATE webhooks SET url_encrypted = ? WHERE id = ?")
        .bind(await encrypt(env as AppEnv, url, `webhook-url:${hook.id}`), hook.id)
        .run();
      await env.DB.prepare(
        "UPDATE webhook_deliveries SET status = 'pending', finished_at = NULL, attempts = 0, next_attempt_at = 0",
      ).run();
      const fake = receiver();
      await deliverDue(env as AppEnv, a.id, testRuntime(fake));
      expect(fake.sent, url).toEqual([]);
      expect((await deliveryRows())[0], url).toMatchObject({
        status: "failed",
        last_code: "blocked_url",
      });
    }
  });

  it("does not call PRIMARY_DOMAIN when it has no domains row", async () => {
    // Review finding C5 (b): the send checks the URL against PRIMARY_DOMAIN too.
    await makeWebhook(a.id, { url: "https://admin.example.org/hook" });
    await event();
    const other = { ...env, PRIMARY_DOMAIN: "admin.example.org" } as AppEnv;
    const fake = receiver();
    await deliverDue(other, a.id, testRuntime(fake));
    expect(fake.sent).toEqual([]);
    expect((await deliveryRows())[0]).toMatchObject({ status: "failed", last_code: "blocked_url" });
  });

  it("keeps a row for a retry when the URL or the secret cannot be read (secret_error)", async () => {
    await makeWebhook(a.id);
    await event();
    const fake = receiver();
    const other = { ...env, ENCRYPTION_KEY: "another-encryption-key-0123456789" } as AppEnv;
    await deliverDue(other, a.id, testRuntime(fake));
    expect(fake.sent).toEqual([]);
    expect((await deliveryRows())[0]).toMatchObject({
      status: "pending",
      attempts: 1,
      last_code: "secret_error",
    });
  });

  it("sends the same webhook-id on a retry, with a body from the link as it is then", async () => {
    const { secret } = await makeWebhook(a.id);
    const id = await event("https://example.com/v1");
    let n = 0;
    const fake = receiver(() => (n++ === 0 ? new Response("", { status: 500 }) : new Response("")));
    const rt = testRuntime(fake);
    await deliverDue(env as AppEnv, a.id, rt);
    await changeLink(env.DB, a, id, { title: "Changed between attempts" }, api);
    rt.time += MINUTE;
    await deliverDue(env as AppEnv, a.id, rt);
    const created = fake.sent.filter((s) => JSON.parse(s.body).type === "links.created");
    expect(created).toHaveLength(2);
    const [one, two] = created as [(typeof created)[0], (typeof created)[0]];
    expect(one.headers["webhook-id"]).toBe(two.headers["webhook-id"]);
    expect(one.headers["webhook-timestamp"]).not.toBe(two.headers["webhook-timestamp"]);
    expect(JSON.parse(one.body).timestamp).toBe(JSON.parse(two.body).timestamp);
    expect(JSON.parse(one.body).data.links[0].title).toBeNull();
    expect(JSON.parse(two.body).data.links[0].title).toBe("Changed between attempts");
    for (const s of created) {
      expect(s.headers["webhook-signature"]).toBe(
        await sign(
          secret,
          s.headers["webhook-id"] as string,
          Number(s.headers["webhook-timestamp"]),
          s.body,
        ),
      );
    }
  });

  it("never expires a row that was never sent, and does not send a row whose first attempt is more than 3 days old", async () => {
    await makeWebhook(a.id);
    await event();
    const old = Date.now() - 10 * DAY;
    await env.DB.prepare("UPDATE webhook_deliveries SET created_at = ?, next_attempt_at = ?")
      .bind(old, old)
      .run();
    const fake = receiver(() => new Response("", { status: 500 }));
    const rt = testRuntime(fake);
    await deliverDue(env as AppEnv, a.id, rt);
    expect(fake.sent).toHaveLength(1);
    // Exactly 3 days after the first attempt it is still due (the daily job's fourth day).
    rt.time += 3 * DAY + 1;
    expect((await deliverDue(env as AppEnv, a.id, rt))?.claimed).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  it("counts the rows of a round in api_rows, and claims nothing when the full budget would be passed", async () => {
    await makeWebhook(a.id);
    await event("https://example.com/b1");
    await event("https://example.com/b2");
    const fake = receiver();
    const before = await usageRows();
    await deliverDue(env as AppEnv, a.id, testRuntime(fake));
    expect(fake.sent).toHaveLength(2);
    expect((await usageRows()) - before).toBe(2 * DELIVERY_ROWS);

    // The full budget is used: no row is claimed and no request is sent.
    await event("https://example.com/b3");
    const used = await usageRows();
    const tight = { ...env, D1_WRITE_BUDGET: String(used + DELIVERY_ROWS - 1) } as AppEnv;
    const none = receiver();
    expect((await deliverDue(tight, a.id, testRuntime(none)))?.claimed).toBe(0);
    expect(none.sent).toEqual([]);
    expect(await usageRows()).toBe(used);
    expect((await deliveryRows()).filter((r) => r.attempts === 0)).toHaveLength(1);
    // Room for one: one is sent. 0 means no limit.
    const room = { ...env, D1_WRITE_BUDGET: String(used + DELIVERY_ROWS) } as AppEnv;
    expect((await deliverDue(room, a.id, testRuntime(none)))?.claimed).toBe(1);
    await event("https://example.com/b4");
    const free = { ...env, D1_WRITE_BUDGET: "0" } as AppEnv;
    expect((await deliverDue(free, a.id, testRuntime(none)))?.claimed).toBe(1);
  });

  it("never throws and never logs when D1 fails", async () => {
    await makeWebhook(a.id);
    await event();
    const failing = wrapDb(env.DB, {
      beforeBatch: () => {
        throw new Error("D1_ERROR: something");
      },
    });
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m),
    );
    const fake = receiver();
    await expect(
      deliverDue({ ...env, DB: failing } as AppEnv, a.id, testRuntime(fake)),
    ).resolves.toBeNull();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(fake.sent).toEqual([]);
  });
});

describe("Send test event", () => {
  it("writes an outbox row, sends it now, counts it, and tries it one time", async () => {
    const hook = await makeWebhook(a.id);
    const before = await usageRows();
    const fake = receiver(() => new Response("", { status: 502 }));
    const result = await sendTestEvent(env as AppEnv, a.id, hook.id, testRuntime(fake));
    expect(result).toEqual({ status: 502, code: "502", delivered: false });
    expect(fake.sent).toHaveLength(1);
    expect(JSON.parse(fake.sent[0]?.body ?? "{}")).toMatchObject({
      type: "webhook.test",
      domain: "links.example.com",
      data: {},
    });
    // Tried one time: the row is finished.
    expect((await deliveryRows()).map((r) => [r.event_type, r.status, r.attempts])).toEqual([
      ["webhook.test", "failed", 1],
    ]);
    expect((await usageRows()) - before).toBe(3 + DELIVERY_ROWS);
    const ok = receiver();
    expect(await sendTestEvent(env as AppEnv, a.id, hook.id, testRuntime(ok))).toEqual({
      status: 200,
      code: "200",
      delivered: true,
    });
  });

  it("gets 409 for a webhook that is off, and blocked_url for a URL that the rules refuse", async () => {
    const hook = await makeWebhook(a.id);
    await env.DB.prepare("UPDATE webhooks SET active = 0 WHERE id = ?").bind(hook.id).run();
    const fake = receiver();
    await expect(
      sendTestEvent(env as AppEnv, a.id, hook.id, testRuntime(fake)),
    ).rejects.toMatchObject({
      status: 409,
      code: "webhook_off",
    });
    await env.DB.prepare("UPDATE webhooks SET active = 1, url_encrypted = ? WHERE id = ?")
      .bind(await encrypt(env as AppEnv, "https://localhost./", `webhook-url:${hook.id}`), hook.id)
      .run();
    expect(await sendTestEvent(env as AppEnv, a.id, hook.id, testRuntime(fake))).toEqual({
      status: null,
      code: "blocked_url",
      delivered: false,
    });
    expect(fake.sent).toEqual([]);
  });

  it("gets 429 and writes nothing when the full budget would be passed", async () => {
    const hook = await makeWebhook(a.id);
    const tight = { ...env, D1_WRITE_BUDGET: "6" } as AppEnv;
    const fake = receiver();
    await expect(sendTestEvent(tight, a.id, hook.id, testRuntime(fake))).rejects.toMatchObject({
      status: 429,
      code: "budget_reached",
    });
    expect(await deliveryRows()).toEqual([]);
    expect(fake.sent).toEqual([]);
  });

  it("uses the runtime of the app by default", async () => {
    const hook = await makeWebhook(a.id);
    const fake = receiver();
    vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
    const row = (await webhookRow(hook.id)) as WebhookRow;
    expect(row.active).toBe(1);
    const result = await sendTestEvent(env as AppEnv, a.id, hook.id);
    expect(result.code).toBe("200");
    expect(fake.sent).toHaveLength(1);
    expect(subjectOf((await deliveryRows())[0] as never)).toEqual({});
  });
});
