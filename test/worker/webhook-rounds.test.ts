import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf } from "../../shared/day";
import { jobRuntime } from "../../src/cron/webhooks";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import { endOffStatement, FAILURE_GAP_MS, TEST_HOLD_AT } from "../../src/db/webhook-deliveries";
import {
  DELIVERY_DELETE_ROWS,
  WEBHOOK_DELETE_ROWS,
  WEBHOOK_DELETE_STEP,
} from "../../src/db/webhooks";
import type { AppEnv } from "../../src/env";
import { createLink, removeLink } from "../../src/links/service";
import {
  deliverDue,
  runRound,
  SEND_WINDOW_MS,
  STATE_FRESH_MS,
  type WebhookRuntime,
} from "../../src/webhooks/deliver";
import {
  changeWebhook,
  newWebhookSecret,
  removeWebhook,
  sendTestEvent,
} from "../../src/webhooks/service";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain } from "./helpers/db";
import { deliveryRows, makeWebhook, receiver, testRuntime, webhookRow } from "./helpers/webhooks";

/**
 * Webhook rounds: the findings of the Phase 3 review, round 2 (W2 to W8, C2, P2). A replaced
 * `fetch`: no test sends a request to the network.
 */

const api = { userId: null, source: "api" as const };
const MINUTE = 60_000;
const DAY = 86_400_000;
/** The Workers Paid plan values: no write budget. */
const paid = { ...env, D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" } as AppEnv;
let a: DomainRow;

const audit = (now = Date.now()) => ({ userId: null, ua: null, now });

/** `n` links on domain `a`, each with its `links.created` event. */
async function events(n: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const made = await createLink(env.DB, a, { destination: `https://example.com/${i}` }, api);
    ids.push(made.link.id);
  }
  return ids;
}

/** `n` deliveries of a webhook, written in one statement. `finished`: delivered rows. */
async function addDeliveries(hookId: number, n: number, finished: boolean): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?3)
     INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
       attempts, next_attempt_at, created_at, finished_at)
     SELECT ?1, ?2, 5000 + i, 'links.created', '{"ids":[]}', ?4, 0, ?5, ?5 + i, ?6 FROM seq`,
  )
    .bind(a.id, hookId, n, finished ? "delivered" : "pending", now, finished ? now : null)
    .run();
}

async function auditTypes(): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT type FROM auth_events ORDER BY id").all<{
    type: string;
  }>();
  return rows.results.map((r) => r.type);
}

async function apiRows(): Promise<number> {
  return (
    (await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
      .bind(dayOf(Date.now()))
      .first<number>("api_rows")) ?? 0
  );
}

/** A runtime whose clock moves 2 seconds with each send, so the state is read again. */
function slow(reply: (index: number) => Promise<void> | void) {
  const sent: string[] = [];
  const fake = receiver();
  const rt = testRuntime(fake);
  const runtime: WebhookRuntime = {
    now: () => rt.time,
    bytes: rt.bytes,
    fetch: async (url, init) => {
      const i = sent.push(url) - 1;
      rt.time += 2 * STATE_FRESH_MS;
      await reply(i);
      return fake.fetch(url, init);
    },
  };
  return { sent, runtime, rt };
}

beforeEach(async () => {
  await resetDb();
  a = (await findDomainById(
    env.DB,
    await seedDomain({ hostname: "links.example.com", is_primary: 1 }),
  )) as DomainRow;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("W2: a round of the daily job and a round of a request", () => {
  it("counts the next attempt from the clock of the run, so a request does not take the rows that the job still sends", async () => {
    await makeWebhook(a.id);
    await events(3);
    const at = Date.now() + 1000;
    // The round of the job starts 2 minutes after the start of its run.
    let clock = at + 2 * MINUTE;
    const requestFake = receiver();
    const jobFake = receiver(async (_sent, i) => {
      // While the job sends its first row, 30 seconds later, a request runs a round.
      if (i === 0) {
        clock += 30_000;
        await deliverDue(paid, a.id, testRuntime(requestFake, clock));
      }
      return new Response("ok");
    });
    const runtime: WebhookRuntime = { ...jobRuntime(at, () => clock), fetch: jobFake.fetch };
    const round = await runRound(paid, (s) => env.DB.batch(s), {
      scope: "install",
      limit: 40,
      perWebhook: 10,
      budget: 0,
      countApiRows: false,
      runtime,
    });
    expect(round.claimed).toBe(3);
    expect(requestFake.sent).toEqual([]);
    expect(jobFake.sent).toHaveLength(3);
    const rows = await deliveryRows();
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([
      ["delivered", 1],
      ["delivered", 1],
      ["delivered", 1],
    ]);
    // The first attempt has the time of the claim (the expiry counts from it).
    expect(rows.every((r) => r.first_attempt_at === at)).toBe(true);
  });

  it("sets next_attempt_at to the clock plus the retry delay, and first_attempt_at to the claim time", async () => {
    await makeWebhook(a.id);
    await events(1);
    const at = Date.now() + 1000;
    const clock = at + 5 * MINUTE;
    const fake = receiver(() => new Response("", { status: 500 }));
    await runRound(paid, (s) => env.DB.batch(s), {
      scope: "install",
      limit: 40,
      perWebhook: 10,
      budget: 0,
      countApiRows: false,
      runtime: { ...jobRuntime(at, () => clock), fetch: fake.fetch },
    });
    expect((await deliveryRows())[0]).toMatchObject({
      attempts: 1,
      first_attempt_at: at,
      next_attempt_at: clock + MINUTE,
    });
  });

  it("starts no send after the send window of a round, and gives the rows back without an attempt", async () => {
    await makeWebhook(a.id);
    await events(3);
    const fake = receiver();
    const rt = testRuntime(fake);
    const start = rt.time;
    let clock = start;
    const round = await runRound(paid, (s) => env.DB.batch(s), {
      scope: { domainId: a.id },
      limit: 20,
      perWebhook: 4,
      budget: 0,
      countApiRows: true,
      // The state is always read again, so only the window ends the sends.
      runtime: {
        now: () => start,
        clock: () => clock,
        bytes: rt.bytes,
        fetch: (url, init) => {
          // The first send takes the whole window (a clock that the test moves).
          clock += SEND_WINDOW_MS + 1;
          return fake.fetch(url, init);
        },
      },
    });
    expect(fake.sent).toHaveLength(1);
    expect(round).toMatchObject({ claimed: 3, released: 2 });
    expect(round.outcomes).toHaveLength(1);
    const rows = await deliveryRows();
    expect(rows.map((r) => [r.status, r.attempts, r.first_attempt_at])).toEqual([
      ["delivered", 1, start],
      ["pending", 0, null],
      ["pending", 0, null],
    ]);
    // The rows that came back are due at once.
    const next = receiver();
    expect((await deliverDue(paid, a.id, testRuntime(next, start + 1)))?.claimed).toBe(2);
    expect(next.sent).toHaveLength(2);
  });
});

describe("W3: a webhook that changes during a round", () => {
  it("sends no more to a webhook that the owner turned off during the round, and counts no failure", async () => {
    const hook = await makeWebhook(a.id);
    await events(3);
    const { sent, runtime } = slow(async (i) => {
      if (i === 0) await changeWebhook(env as AppEnv, a.id, hook.id, { active: false }, audit());
    });
    const round = await deliverDue(env as AppEnv, a.id, runtime);
    expect(sent).toHaveLength(1);
    expect(round?.outcomes.map((o) => o.status)).toEqual(["delivered"]);
    expect(round?.released).toBe(0);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 0, failures: 0, last_code: "200" });
    expect((await deliveryRows()).map((r) => [r.status, r.last_code])).toEqual([
      ["delivered", "200"],
      ["pending", null],
      ["pending", null],
    ]);
  });

  it("does not send a row whose webhook went off between the claim and the read", async () => {
    const hook = await makeWebhook(a.id);
    await events(2);
    let done = false;
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        // The read of the round: its first statement reads the webhooks.
        if (!done && sql[0]?.includes("SELECT w.* FROM json_each")) {
          done = true;
          await changeWebhook(env as AppEnv, a.id, hook.id, { active: false }, audit());
        }
      },
    });
    const fake = receiver();
    const round = await deliverDue({ ...env, DB: db } as AppEnv, a.id, testRuntime(fake));
    expect(done).toBe(true);
    expect(round).toMatchObject({ claimed: 2, outcomes: [] });
    expect(fake.sent).toEqual([]);
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 0, last_code: null });
  });

  it("sends the rest to the new URL, in the next round, when the URL changed during the round", async () => {
    const hook = await makeWebhook(a.id, { url: "https://old.example.org/in" });
    await events(3);
    const { sent, runtime, rt } = slow(async (i) => {
      if (i === 0) {
        await changeWebhook(
          env as AppEnv,
          a.id,
          hook.id,
          { url: "https://new.example.org/in" },
          audit(Date.now() + 5),
        );
      }
    });
    const round = await deliverDue(env as AppEnv, a.id, runtime);
    expect(sent).toEqual(["https://old.example.org/in"]);
    expect(round).toMatchObject({ claimed: 3, released: 2 });
    // The attempt of the rows that were not sent is not counted, and they are due.
    expect((await deliveryRows()).map((r) => [r.status, r.attempts])).toEqual([
      ["delivered", 1],
      ["pending", 0],
      ["pending", 0],
    ]);
    const next = receiver();
    await deliverDue(env as AppEnv, a.id, testRuntime(next, rt.time + 1));
    expect(next.sent.map((s) => s.url)).toEqual([
      "https://new.example.org/in",
      "https://new.example.org/in",
    ]);
  });

  it("reports no delivery for a row that was deleted during its send, and sends no more", async () => {
    const hook = await makeWebhook(a.id);
    await events(3);
    const { sent, runtime } = slow(async (i) => {
      if (i === 0) {
        expect(await removeWebhook(paid, a.id, hook.id, "hooks.example.org", audit())).toBe(true);
      }
    });
    const round = await deliverDue(env as AppEnv, a.id, runtime);
    expect(sent).toHaveLength(1);
    expect(round).toMatchObject({ claimed: 3, outcomes: [], released: 0 });
    expect(await deliveryRows()).toEqual([]);
  });

  it("makes no extra D1 call while the state is fresh, and one read for each later send of a slow round", async () => {
    await makeWebhook(a.id);
    await events(3);
    const batches: string[][] = [];
    const db = wrapDb(env.DB, { beforeBatch: (sql) => void batches.push(sql) });
    const fake = receiver();
    await deliverDue({ ...env, DB: db } as AppEnv, a.id, testRuntime(fake));
    expect(fake.sent).toHaveLength(3);
    // The claim, the read, and the results.
    expect(batches).toHaveLength(3);

    await events(3);
    batches.length = 0;
    const { sent, runtime, rt } = slow(() => {});
    rt.time = Date.now() + 5 * MINUTE;
    await deliverDue({ ...env, DB: db } as AppEnv, a.id, runtime);
    expect(sent).toHaveLength(3);
    const reads = batches.filter((b) => b.length === 1 && b[0]?.includes("w.active, w.updated_at"));
    // Before the second and the third send.
    expect(reads).toHaveLength(2);
    expect(batches).toHaveLength(5);
  });

  it("gives the rows back when the caller has no D1 call left for the read", async () => {
    await makeWebhook(a.id);
    await events(3);
    const { sent, runtime } = slow(() => {});
    const round = await runRound(env as AppEnv, (s) => env.DB.batch(s), {
      scope: { domainId: a.id },
      limit: 4,
      perWebhook: 4,
      budget: 0,
      countApiRows: false,
      canRead: () => false,
      runtime,
    });
    expect(sent).toHaveLength(1);
    expect(round).toMatchObject({ claimed: 3, released: 2 });
  });
});

describe("W4: failures in a row", () => {
  it("starts failures and failing_since again when the attempt before is more than 25 hours old", async () => {
    const hook = await makeWebhook(a.id);
    await events(8);
    const fake = receiver(() => new Response("", { status: 500 }));
    const rt = testRuntime(fake);
    const start = rt.time;
    // Eight failures in two rounds, one minute apart: they count together.
    await deliverDue(paid, a.id, rt);
    rt.time += MINUTE;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 8, failing_since: start });

    // A quiet month, then one failure. Before the fix, this turned the webhook off.
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    await events(1);
    rt.time = start + 30 * DAY;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({
      active: 1,
      failures: 1,
      failing_since: rt.time,
      disabled_reason: null,
    });
  });

  it("keeps the count for attempts that are a day apart, as the daily job makes them", async () => {
    const hook = await makeWebhook(a.id);
    await events(1);
    const fake = receiver(() => new Response("", { status: 500 }));
    const rt = testRuntime(fake);
    const start = rt.time;
    await deliverDue(paid, a.id, rt);
    rt.time = start + FAILURE_GAP_MS;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 2, failing_since: start });
    rt.time += FAILURE_GAP_MS + 1;
    await deliverDue(paid, a.id, rt);
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 1, failing_since: rt.time });
  });
});

describe("W6: a test event", () => {
  it("is taken only by the claim of its own request, so the round of another request cannot send it first", async () => {
    const hook = await makeWebhook(a.id);
    const fake = receiver();
    const rt = testRuntime(fake);
    // Right before the claim of the test, the round of another request runs, a day later.
    const seen: { claimed: number | null; held: number | null }[] = [];
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        if (seen.length === 0 && sql.some((q) => q.includes("SET attempts = attempts + 1"))) {
          const held = (await deliveryRows())[0]?.next_attempt_at ?? null;
          seen.push({ claimed: null, held });
          const other = await deliverDue(
            env as AppEnv,
            a.id,
            testRuntime(receiver(), rt.time + DAY),
          );
          seen[0] = { claimed: other?.claimed ?? null, held };
        }
      },
    });
    const result = await sendTestEvent({ ...env, DB: db } as AppEnv, a.id, hook.id, rt);
    expect(seen).toEqual([{ claimed: 0, held: TEST_HOLD_AT }]);
    expect(result).toEqual({ status: 200, code: "200", delivered: true });
    expect(fake.sent).toHaveLength(1);
    expect((await deliveryRows()).map((r) => [r.event_type, r.status, r.last_code])).toEqual([
      ["webhook.test", "delivered", "200"],
    ]);
  });

  it("sends only the test event, also when other events are due", async () => {
    const hook = await makeWebhook(a.id);
    await events(2);
    const fake = receiver();
    await sendTestEvent(env as AppEnv, a.id, hook.id, testRuntime(fake));
    expect(fake.sent.map((s) => JSON.parse(s.body).type)).toEqual(["webhook.test"]);
  });

  it("ends a test row that its request never claimed, in the daily job's statement", async () => {
    const hook = await makeWebhook(a.id);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
         attempts, next_attempt_at, created_at) VALUES (?, ?, 9, 'webhook.test', '{}', 'pending', 0, ?, ?)`,
    )
      .bind(a.id, hook.id, TEST_HOLD_AT, now)
      .run();
    await endOffStatement(env.DB, "install", now + 30 * MINUTE, 10).run();
    expect((await deliveryRows())[0]).toMatchObject({ status: "pending" });
    await endOffStatement(env.DB, "install", now + 61 * MINUTE, 10).run();
    expect((await deliveryRows())[0]).toMatchObject({ status: "failed", last_code: "not_sent" });
  });
});

describe("W7: a click threshold of a deleted link", () => {
  async function thresholdRow(hookId: number, linkId: number, now: number): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
         attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, 'link.click_threshold', ?, 'pending', 0, ?, ?)`,
    )
      .bind(
        a.id,
        hookId,
        -(linkId * 8),
        JSON.stringify({ link_id: linkId, threshold: 100, clicks: 101, day: 20_000 }),
        now,
        now,
      )
      .run();
  }

  it("ends the row without a send, with the code link_deleted, and counts no failure", async () => {
    const hook = await makeWebhook(a.id, { events: ["link.click_threshold"] });
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/t" }, api);
    const { link: kept } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/k" },
      api,
    );
    const now = Date.now();
    await thresholdRow(hook.id, link.id, now);
    await thresholdRow(hook.id, kept.id, now);
    await removeLink(env.DB, a.id, link.id);
    const fake = receiver();
    const round = await deliverDue(env as AppEnv, a.id, testRuntime(fake, now + 1));
    // Only the event of the link that still exists is sent.
    expect(fake.sent).toHaveLength(1);
    expect(JSON.parse(fake.sent[0]?.body ?? "{}").data.link.id).toBe(kept.id);
    expect(new Map(round?.outcomes.map((o) => [o.id, `${o.status} ${o.code}`]))).toEqual(
      new Map([
        [-(link.id * 8), "failed link_deleted"],
        [-(kept.id * 8), "delivered 200"],
      ]),
    );
    const rows = await deliveryRows();
    expect(rows.find((r) => r.id === -(link.id * 8))).toMatchObject({
      status: "failed",
      last_code: "link_deleted",
      attempts: 1,
    });
    expect(await webhookRow(hook.id)).toMatchObject({ failures: 0, last_code: "200" });
  });

  it("writes no failure for a webhook whose only row was a deleted link", async () => {
    const hook = await makeWebhook(a.id, { events: ["link.click_threshold"] });
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/t" }, api);
    const now = Date.now();
    await thresholdRow(hook.id, link.id, now);
    await removeLink(env.DB, a.id, link.id);
    const fake = receiver();
    await deliverDue(env as AppEnv, a.id, testRuntime(fake, now + 1));
    expect(fake.sent).toEqual([]);
    expect((await deliveryRows())[0]).toMatchObject({
      status: "failed",
      last_code: "link_deleted",
    });
    expect(await webhookRow(hook.id)).toMatchObject({
      failures: 0,
      failing_since: null,
      last_code: null,
      last_attempt_at: null,
    });
  });
});

describe("W8 and C2: no write without a row limit", () => {
  it("turns a webhook off and on with a few rows, sends no old event, and lets the daily job end the old rows in steps", async () => {
    const hook = await makeWebhook(a.id);
    await addDeliveries(hook.id, 50, false);
    const written: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            written.push(results.reduce((n, r) => n + (r.meta?.rows_written ?? 0), 0));
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const now = Date.now() + MINUTE;
    await changeWebhook({ ...env, DB: db } as AppEnv, a.id, hook.id, { active: false }, audit(now));
    // The audit row and the webhook row (with index rows), never a row for each delivery.
    expect(written.at(-1)).toBeLessThan(10);
    expect((await deliveryRows()).every((r) => r.status === "pending")).toBe(true);
    const fake = receiver();
    expect((await deliverDue(paid, a.id, testRuntime(fake, now + 1)))?.claimed).toBe(0);

    await changeWebhook(
      { ...env, DB: db } as AppEnv,
      a.id,
      hook.id,
      { active: true },
      audit(now + 2),
    );
    expect(written.at(-1)).toBeLessThan(10);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 1, active_since: now + 2 });
    // On again: the 50 old events are never sent. A new event is.
    expect((await deliverDue(paid, a.id, testRuntime(fake, now + DAY)))?.claimed).toBe(0);
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
         attempts, next_attempt_at, created_at)
       VALUES (?, ?, 1, 'links.created', '{"ids":[]}', 'pending', 0, ?, ?)`,
    )
      .bind(a.id, hook.id, now + 3, now + 3)
      .run();
    const round = await deliverDue(paid, a.id, testRuntime(fake, now + DAY));
    expect(round?.claimed).toBe(1);
    expect(fake.sent).toHaveLength(1);

    // The daily job's statement ends the old rows, a limited number in each run.
    const first = await endOffStatement(env.DB, "install", now + DAY, 30).run();
    expect(first.meta.changes).toBe(30);
    await endOffStatement(env.DB, "install", now + 2 * DAY, 30).run();
    const rows = await deliveryRows();
    expect(rows.filter((r) => r.last_code === "webhook_off" && r.status === "failed")).toHaveLength(
      50,
    );
    expect(rows.filter((r) => r.status === "delivered")).toHaveLength(1);
  });

  it("ends the open rows of a webhook that is off, and of no webhook that is on", async () => {
    const off = await makeWebhook(a.id, { url: "https://off.example.org/" });
    const on = await makeWebhook(a.id, { url: "https://on.example.org/" });
    await events(2);
    await changeWebhook(env as AppEnv, a.id, off.id, { active: false }, audit());
    await endOffStatement(env.DB, "install", Date.now() + MINUTE, 100).run();
    const rows = await deliveryRows();
    expect(rows.filter((r) => r.webhook_id === off.id).map((r) => r.last_code)).toEqual([
      "webhook_off",
      "webhook_off",
    ]);
    expect(rows.filter((r) => r.webhook_id === on.id).map((r) => r.status)).toEqual([
      "pending",
      "pending",
    ]);
  });

  it("deletes a webhook with many deliveries in steps of a limited size", async () => {
    const hook = await makeWebhook(a.id);
    await addDeliveries(hook.id, WEBHOOK_DELETE_STEP + 5, true);
    // The first request deletes one step, turns the webhook off, and says that rows are left.
    expect(await removeWebhook(paid, a.id, hook.id, "hooks.example.org", audit())).toBe(false);
    expect(await deliveryRows()).toHaveLength(5);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 0, disabled_reason: "owner" });
    expect(await auditTypes()).toEqual(["webhook_created", "webhook_turned_off"]);
    // The same request again deletes the rest and the webhook, with one `webhook_removed` row.
    expect(await removeWebhook(paid, a.id, hook.id, "hooks.example.org", audit())).toBe(true);
    expect(await webhookRow(hook.id)).toBeNull();
    expect(await deliveryRows()).toEqual([]);
    expect(await auditTypes()).toEqual([
      "webhook_created",
      "webhook_turned_off",
      "webhook_removed",
    ]);
  });

  it("deletes only as many deliveries as fit in the write budget, counts them in api_rows, and answers 429 when none fits", async () => {
    const hook = await makeWebhook(a.id);
    await addDeliveries(hook.id, 30, true);
    const day = dayOf(Date.now());
    // Room for 10 deliveries and the rows of the step itself.
    const budget = 1000;
    const used = budget - (10 * DELIVERY_DELETE_ROWS + WEBHOOK_DELETE_ROWS);
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, ?)")
      .bind(day, used)
      .run();
    const tight = { ...env, D1_WRITE_BUDGET: String(budget) } as AppEnv;
    expect(await removeWebhook(tight, a.id, hook.id, "hooks.example.org", audit())).toBe(false);
    expect(await deliveryRows()).toHaveLength(20);
    expect(await apiRows()).toBe(budget);
    // Nothing fits any more: 429, and nothing changes.
    await expect(
      removeWebhook(tight, a.id, hook.id, "hooks.example.org", audit()),
    ).rejects.toMatchObject({ status: 429, code: "budget_reached" });
    expect(await deliveryRows()).toHaveLength(20);
    expect(await webhookRow(hook.id)).not.toBeNull();
    expect(await auditTypes()).toEqual(["webhook_created", "webhook_turned_off"]);
    // The next day (no usage row), the rest goes.
    await env.DB.prepare("DELETE FROM write_usage").run();
    expect(await removeWebhook(tight, a.id, hook.id, "hooks.example.org", audit())).toBe(true);
    expect(await webhookRow(hook.id)).toBeNull();
  });

  it("never deletes more deliveries than the step, also when a delivery was written in between", async () => {
    const hook = await makeWebhook(a.id);
    await addDeliveries(hook.id, 3, true);
    // Between the count and the delete, another request writes a delivery.
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        if (sql.some((q) => q.includes("DELETE FROM webhooks"))) await events(1);
      },
    });
    const removed = await removeWebhook(
      { ...paid, DB: db } as AppEnv,
      a.id,
      hook.id,
      "hooks.example.org",
      audit(),
    );
    expect(removed).toBe(false);
    expect(await deliveryRows()).toHaveLength(1);
    expect(await webhookRow(hook.id)).toMatchObject({ active: 0 });
    expect(await auditTypes()).not.toContain("webhook_removed");
  });
});

describe("P2: the audit rows of a webhook change", () => {
  async function auditRows() {
    const rows = await env.DB.prepare(
      "SELECT type, target FROM auth_events WHERE type <> 'webhook_created' ORDER BY id",
    ).all<{ type: string; target: string }>();
    return rows.results;
  }

  it("writes one row for each kind of change, with the host after the change", async () => {
    const hook = await makeWebhook(a.id);
    await changeWebhook(
      env as AppEnv,
      a.id,
      hook.id,
      { name: "New name", url: "https://other.example.net/in", events: ["links.deleted"] },
      audit(),
    );
    expect(await auditRows()).toEqual([
      { type: "webhook_renamed", target: "other.example.net" },
      { type: "webhook_url_changed", target: "other.example.net" },
      { type: "webhook_events_changed", target: "other.example.net" },
    ]);
    await env.DB.prepare("DELETE FROM auth_events").run();

    await changeWebhook(env as AppEnv, a.id, hook.id, { name: "Only the name" }, audit());
    expect(await auditRows()).toEqual([{ type: "webhook_renamed", target: "other.example.net" }]);
    await env.DB.prepare("DELETE FROM auth_events").run();

    await changeWebhook(env as AppEnv, a.id, hook.id, { active: false }, audit());
    // Off again: nothing changes, so no second row.
    await changeWebhook(env as AppEnv, a.id, hook.id, { active: false }, audit());
    await changeWebhook(env as AppEnv, a.id, hook.id, { active: true }, audit());
    await changeWebhook(env as AppEnv, a.id, hook.id, { active: true }, audit());
    await newWebhookSecret(env as AppEnv, a.id, hook.id, audit());
    expect(await auditRows()).toEqual([
      { type: "webhook_turned_off", target: "other.example.net" },
      { type: "webhook_turned_on", target: "other.example.net" },
      { type: "webhook_secret_made", target: "other.example.net" },
    ]);
    expect(await auditTypes()).not.toContain("webhook_changed");
  });
});
