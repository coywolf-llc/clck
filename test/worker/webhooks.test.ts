import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkWebhookUrl, WEBHOOK_URL_TEXT } from "../../shared/webhook-url";
import { createSession } from "../../src/auth/sessions";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow, WebhookRow } from "../../src/db/types";
import { endOffStatement } from "../../src/db/webhook-deliveries";
import {
  DELIVERY_DELETE_ROWS,
  WEBHOOK_DELETE_ROWS,
  WEBHOOK_DELETE_STEP,
} from "../../src/db/webhooks";
import type { AppEnv } from "../../src/env";
import { createBulk, createLinks } from "../../src/links/create-many";
import { changeLink, createLink, removeLink } from "../../src/links/service";
import { deliverDue, webhookRuntime } from "../../src/webhooks/deliver";
import { createWebhook } from "../../src/webhooks/service";
import { sign } from "../../src/webhooks/sign";
import { INSTALL_HOSTS, WEBHOOK_URL_CASES } from "../fixtures/webhook-url";
import { wrapDb } from "./helpers/clicks";
import { groupErrors, resetDb, seedDomain } from "./helpers/db";
import { seedChannels } from "./helpers/groups";
import { PRIMARY, setupOwner } from "./helpers/request";
import {
  apiToken,
  callAndWait,
  deliveryRows,
  fakeRouteFetch,
  makeWebhook,
  receiver,
  subjectOf,
  testRuntime,
  webhookRow,
} from "./helpers/webhooks";

/**
 * Webhooks on the server (docs/plan-phase-3.md, Task 9): the URL rules in the Workers runtime,
 * the signature, the routes of the owner, the secret and the URL at rest, and the outbox rows
 * that every link change writes in its own batch. The sends are in webhook-delivery.test.ts,
 * the privacy checks in webhook-privacy.test.ts.
 */

const api = { userId: null, source: "api" as const };
let a: DomainRow;
let b: DomainRow;
let ownerCookie: string;
let ownerId: number;

async function domainRow(id: number): Promise<DomainRow> {
  return (await findDomainById(env.DB, id)) as DomainRow;
}

/** An admin API call on the primary domain, with the deliveries of the request awaited. */
async function admin(
  path: string,
  o: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<Response> {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  return callAndWait(`${PRIMARY}/admin/api${path}`, {
    method,
    headers: {
      Origin: PRIMARY,
      Cookie: o.cookie ?? ownerCookie,
      ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
}

async function staleCookie(): Promise<string> {
  const old = await createSession(env as AppEnv, ownerId, null, Date.now() - 16 * 60_000);
  return old.setCookie.split(";")[0] as string;
}

async function auditRows(): Promise<
  { type: string; target: string | null; user_id: number | null }[]
> {
  const rows = await env.DB.prepare(
    "SELECT type, target, user_id FROM auth_events WHERE type LIKE 'webhook_%' ORDER BY id",
  ).all<{ type: string; target: string | null; user_id: number | null }>();
  return rows.results;
}

const HOOK = {
  name: "Zapier",
  url: "https://hooks.example.org/catch/123?token=s3cr3t-in-url",
  events: ["links.created", "links.deleted"],
};

describe("webhook URL rules in the Workers runtime", () => {
  it.each(WEBHOOK_URL_CASES.map((c) => [c.url.slice(0, 80), c] as const))("%s", (_, c) => {
    const result = checkWebhookUrl(c.url, INSTALL_HOSTS);
    expect(result).toEqual(
      c.expect.ok
        ? c.expect
        : { ok: false, code: c.expect.code, message: WEBHOOK_URL_TEXT[c.expect.code] },
    );
  });
});

describe("webhook signature (Q82)", () => {
  it("gives the value of the Standard Webhooks test vector", async () => {
    // libraries/javascript/src/webhook.test.ts of github.com/standard-webhooks/standard-webhooks,
    // "sign function works".
    expect(
      await sign(
        "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        "msg_p5jXN8AQM9LWM0D4loKWxJek",
        1614265330,
        '{"test": 2432232314}',
      ),
    ).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("changes with the secret, the ID, the time, and the body", async () => {
    const base = ["whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_1", 1, "{}"] as const;
    const one = await sign(...base);
    expect(await sign("whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "msg_1", 1, "{}")).not.toBe(one);
    expect(await sign(base[0], "msg_2", 1, "{}")).not.toBe(one);
    expect(await sign(base[0], "msg_1", 2, "{}")).not.toBe(one);
    expect(await sign(base[0], "msg_1", 1, "{ }")).not.toBe(one);
    await expect(sign("not-a-secret", "msg_1", 1, "{}")).rejects.toThrow();
  });
});

describe("webhook routes (owner only)", () => {
  beforeEach(async () => {
    await resetDb();
    const owner = await setupOwner();
    ownerCookie = owner.cookie;
    ownerId = owner.userId;
    a = await domainRow(
      (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
        "id",
      )) as number,
    );
    b = await domainRow(await seedDomain({ hostname: "b.example.net" }));
  });

  it("makes a webhook with a server secret that is shown one time, and stores no secret or URL in clear text", async () => {
    const res = await admin(`/domains/${a.id}/webhooks`, { body: HOOK });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { webhook: Record<string, unknown>; secret: string };
    expect(made.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(atob(made.secret.slice(6))).toHaveLength(32);
    expect(made.webhook).toMatchObject({
      name: "Zapier",
      host: "hooks.example.org",
      events: ["links.created", "links.deleted"],
      active: true,
      disabled_reason: null,
    });
    expect(JSON.stringify(made.webhook)).not.toContain("token");
    expect(made.webhook).not.toHaveProperty("url");
    expect(made.webhook).not.toHaveProperty("secret");

    // The list has no secret and no full URL.
    const list = await admin(`/domains/${a.id}/webhooks`);
    const text = await list.text();
    expect(text).toContain("hooks.example.org");
    for (const hidden of [made.secret, made.secret.slice(6), "/catch/123", "s3cr3t-in-url"]) {
      expect(text).not.toContain(hidden);
    }

    // A send writes a delivery row; then every column of both tables is read.
    const fake = receiver();
    const spy = fakeRouteFetch(fake);
    try {
      const token = await apiToken(a.id);
      const created = await callAndWait(`${PRIMARY}/api/v1/links`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ destination: "https://example.com/at-rest" }),
      });
      expect(created.status).toBe(201);
    } finally {
      spy.mockRestore();
    }
    expect(fake.sent).toHaveLength(1);
    for (const table of ["webhooks", "webhook_deliveries"]) {
      const rows = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
      expect(rows.results.length).toBeGreaterThan(0);
      const all = JSON.stringify(rows.results);
      for (const hidden of [
        made.secret,
        made.secret.slice(6),
        "/catch/123",
        "s3cr3t-in-url",
        "token=",
      ]) {
        expect(all, `${table} has ${hidden}`).not.toContain(hidden);
      }
    }
    const row = (await webhookRow(made.webhook.id as number)) as WebhookRow;
    expect(row.url_encrypted).toMatch(/^v1\./);
    expect(row.secret_encrypted).toMatch(/^v1\./);
    expect(row.host).toBe("hooks.example.org");
    expect(row.created_by).toBe(ownerId);
    // The audit row has the host only.
    expect(await auditRows()).toEqual([
      { type: "webhook_created", target: "hooks.example.org", user_id: ownerId },
    ]);
  });

  it("gives the full URL only to a fresh session, and never the secret", async () => {
    const made = (await (await admin(`/domains/${a.id}/webhooks`, { body: HOOK })).json()) as {
      webhook: { id: number };
      secret: string;
    };
    const fresh = await admin(`/domains/${a.id}/webhooks/${made.webhook.id}`);
    expect(fresh.status).toBe(200);
    const body = (await fresh.json()) as { webhook: Record<string, unknown> };
    expect(body.webhook.url).toBe(HOOK.url);
    expect(JSON.stringify(body)).not.toContain(made.secret.slice(6));
    const stale = await admin(`/domains/${a.id}/webhooks/${made.webhook.id}`, {
      cookie: await staleCookie(),
    });
    expect(stale.status).toBe(403);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe(
      "reauth_required",
    );
  });

  it("needs a fresh session to make a webhook, change its URL or events, turn it on, or make a new secret", async () => {
    const stale = await staleCookie();
    const refused = await admin(`/domains/${a.id}/webhooks`, { body: HOOK, cookie: stale });
    expect(refused.status).toBe(403);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first("n")).toBe(0);

    const { id } = await makeWebhook(a.id);
    const patch = (body: unknown, cookie = stale) =>
      admin(`/domains/${a.id}/webhooks/${id}`, { method: "PATCH", body, cookie });
    expect((await patch({ url: "https://other.example.org/x" })).status).toBe(403);
    expect((await patch({ events: ["links.updated"] })).status).toBe(403);
    expect(
      (await admin(`/domains/${a.id}/webhooks/${id}/secret`, { body: {}, cookie: stale })).status,
    ).toBe(403);
    // A new name and turning it off take nothing more out: no fresh session needed.
    expect((await patch({ name: "Renamed" })).status).toBe(200);
    expect((await patch({ active: false })).status).toBe(200);
    expect((await patch({ active: true })).status).toBe(403);
    const row = (await webhookRow(id)) as WebhookRow;
    expect(row).toMatchObject({ name: "Renamed", active: 0, disabled_reason: "owner" });
    expect(row.host).toBe("hooks.example.org");

    // With a fresh session: a new URL, new events, and on again.
    const changed = await patch(
      { url: "https://Other.Example.org/new?k=v", events: ["links.updated"], active: true },
      ownerCookie,
    );
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      webhook: { host: "other.example.org", events: ["links.updated"], active: true },
    });
    const full = (await (await admin(`/domains/${a.id}/webhooks/${id}`)).json()) as {
      webhook: { url: string };
    };
    expect(full.webhook.url).toBe("https://other.example.org/new?k=v");
  });

  it("makes a new secret that replaces the old one at once", async () => {
    const { id, secret } = await makeWebhook(a.id);
    const res = await admin(`/domains/${a.id}/webhooks/${id}/secret`, { body: {} });
    expect(res.status).toBe(200);
    const made = (await res.json()) as { secret: string };
    expect(made.secret).toMatch(/^whsec_/);
    expect(made.secret).not.toBe(secret);
    // A send now signs with the new secret only.
    const fake = receiver();
    const spy = fakeRouteFetch(fake);
    try {
      const test = await admin(`/domains/${a.id}/webhooks/${id}/test`, { body: {} });
      expect(test.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const sent = fake.sent[0];
    if (!sent) throw new Error("no request");
    const ts = Number(sent.headers["webhook-timestamp"]);
    const id2 = sent.headers["webhook-id"] as string;
    expect(sent.headers["webhook-signature"]).toBe(await sign(made.secret, id2, ts, sent.body));
    expect(sent.headers["webhook-signature"]).not.toBe(await sign(secret, id2, ts, sent.body));
    expect((await auditRows()).map((r) => r.type)).toContain("webhook_secret_made");
  });

  it("refuses a URL that the rules refuse, also a hostname of the install", async () => {
    for (const [url, code] of [
      ["http://hooks.example.org/", "url_not_https"],
      ["https://0x7f.1/", "url_ip_address"],
      ["https://localhost./", "url_trailing_dot"],
      ["https://links.example.com/hook", "url_install_host"],
      ["https://B.example.net/hook", "url_install_host"],
      ["https://hooks.example.org:8443/", "url_port"],
    ] as const) {
      const res = await admin(`/domains/${a.id}/webhooks`, { body: { ...HOOK, url } });
      expect(res.status, url).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code, url).toBe(code);
    }
    for (const body of [
      { ...HOOK, name: "" },
      { ...HOOK, events: [] },
      { ...HOOK, events: ["webhook.test"] },
      { ...HOOK, events: ["clicks"] },
    ]) {
      expect((await admin(`/domains/${a.id}/webhooks`, { body })).status).toBe(400);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first("n")).toBe(0);
    expect(await auditRows()).toEqual([]);
  });

  it("refuses PRIMARY_DOMAIN as a webhook host when it has no domains row", async () => {
    // Review finding C5 (b). The hostnames of the install are the rows of `domains` and
    // PRIMARY_DOMAIN. Here PRIMARY_DOMAIN names a host that no row has.
    const other = { ...env, PRIMARY_DOMAIN: "Admin.example.org" } as AppEnv;
    const audit = { userId: ownerId, ua: null, now: Date.now() };
    const body = { ...HOOK, url: "https://admin.example.org/hook" };
    await expect(createWebhook(other, a.id, body, audit)).rejects.toMatchObject({
      status: 400,
      code: "url_install_host",
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first("n")).toBe(0);
    // The same URL is fine for an install with another PRIMARY_DOMAIN.
    const made = await createWebhook(env as AppEnv, a.id, body, audit);
    expect(made.webhook.host).toBe("admin.example.org");
  });

  it("refuses a field that it does not know with 400, and changes nothing (follow-up item 5)", async () => {
    const unknown = async (res: Response, field: string) => {
      expect(res.status, field).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code, field).toBe("unknown_field");
      expect(body.error.message, field).toContain(`The field ${field} is not known here.`);
    };
    await unknown(
      await admin(`/domains/${a.id}/webhooks`, { body: { ...HOOK, secret: "whsec_mine" } }),
      "secret",
    );
    await unknown(
      await admin(`/domains/${a.id}/webhooks`, { body: { ...HOOK, active: false } }),
      "active",
    );
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first("n")).toBe(0);
    expect(await auditRows()).toEqual([]);

    const { id, secret } = await makeWebhook(a.id);
    const path = `/domains/${a.id}/webhooks/${id}`;
    const before = await webhookRow(id);
    await unknown(await admin(path, { method: "PATCH", body: { name: "N", event: [] } }), "event");
    await unknown(await admin(`${path}/secret`, { body: { secret: "whsec_mine" } }), "secret");
    await unknown(await admin(`${path}/test`, { body: { url: "https://x.example/" } }), "url");
    // No body is fine for a route that takes no field.
    const spy = fakeRouteFetch(receiver());
    try {
      expect((await admin(`${path}/test`, { method: "POST" })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    await env.DB.prepare(
      "UPDATE webhooks SET last_code = NULL, last_attempt_at = NULL, last_success_at = NULL, updated_at = ?2 WHERE id = ?1",
    )
      .bind(id, before?.updated_at ?? 0)
      .run();
    await unknown(
      await admin(path, { method: "DELETE", body: { confirm: "hooks.example.org", force: true } }),
      "force",
    );
    expect(await webhookRow(id)).toEqual(before);
    expect(secret).toMatch(/^whsec_/);
    expect(await deliveryRows()).toEqual([]);
  });

  it("gives 409 for the sixth webhook of a domain, with no audit row", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await admin(`/domains/${a.id}/webhooks`, {
        body: { ...HOOK, name: `Hook ${i}` },
      });
      expect(res.status).toBe(201);
    }
    const sixth = await admin(`/domains/${a.id}/webhooks`, { body: HOOK });
    expect(sixth.status).toBe(409);
    expect(((await sixth.json()) as { error: { code: string } }).error.code).toBe(
      "too_many_webhooks",
    );
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first("n")).toBe(5);
    expect((await auditRows()).length).toBe(5);
    // Another domain has its own five.
    expect((await admin(`/domains/${b.id}/webhooks`, { body: HOOK })).status).toBe(201);
  });

  it("keeps a webhook of domain A out of domain B", async () => {
    const { id } = await makeWebhook(a.id);
    const listB = (await (await admin(`/domains/${b.id}/webhooks`)).json()) as {
      webhooks: unknown[];
    };
    expect(listB.webhooks).toEqual([]);
    expect((await admin(`/domains/${b.id}/webhooks/${id}`)).status).toBe(404);
    expect((await admin(`/domains/${b.id}/webhooks/${id}/deliveries`)).status).toBe(404);
    expect(
      (await admin(`/domains/${b.id}/webhooks/${id}`, { method: "PATCH", body: { name: "x" } }))
        .status,
    ).toBe(404);
    expect((await admin(`/domains/${b.id}/webhooks/${id}/test`, { body: {} })).status).toBe(404);
    expect((await admin(`/domains/${b.id}/webhooks/${id}/secret`, { body: {} })).status).toBe(404);
    expect(
      (
        await admin(`/domains/${b.id}/webhooks/${id}`, {
          method: "DELETE",
          body: { confirm: "hooks.example.org" },
        })
      ).status,
    ).toBe(404);
    expect(await webhookRow(id)).not.toBeNull();
    // A link change on domain B makes no row for the webhook of domain A.
    await createLink(env.DB, b, { destination: "https://example.com/b" }, api);
    expect(await deliveryRows()).toEqual([]);
  });

  it("deletes only with the typed host, checked on the server, and writes the audit row first", async () => {
    const { id } = await makeWebhook(a.id);
    await createLink(env.DB, a, { destination: "https://example.com/d" }, api);
    expect(await deliveryRows()).toHaveLength(1);
    for (const confirm of [
      undefined,
      "",
      "   ",
      "hooks.example",
      "HOOKS.EXAMPLE.ORG",
      "https://hooks.example.org",
    ]) {
      const res = await admin(`/domains/${a.id}/webhooks/${id}`, {
        method: "DELETE",
        body: confirm === undefined ? {} : { confirm },
      });
      expect(res.status, String(confirm)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "confirm_mismatch",
      );
    }
    expect(await webhookRow(id)).not.toBeNull();
    expect((await auditRows()).map((r) => r.type)).toEqual(["webhook_created"]);

    // The batch of the delete: the budget gate and the count of its rows, then the audit
    // rows (`webhook_removed` first), and only then the deliveries and the webhook.
    const batches: string[][] = [];
    const db = wrapDb(env.DB, { beforeBatch: (sql) => void batches.push(sql) });
    const { removeWebhook } = await import("../../src/webhooks/service");
    await removeWebhook({ ...env, DB: db } as AppEnv, a.id, id, " hooks.example.org ", {
      userId: ownerId,
      ua: null,
      now: Date.now(),
    });
    const del = batches.find((s) => s.some((q) => q.includes("DELETE FROM webhooks"))) ?? [];
    expect(del.map((q) => q.trim().split(/\s+/).slice(0, 3).join(" "))).toEqual([
      "INSERT INTO write_usage",
      "INSERT INTO write_usage",
      "INSERT INTO auth_events",
      "INSERT INTO auth_events",
      "UPDATE webhooks SET",
      "DELETE FROM webhook_deliveries",
      "DELETE FROM webhooks",
    ]);
    expect(del[2]).toContain("'webhook_removed'");
    // The delete of the deliveries has a row limit.
    expect(del[5]).toMatch(/LIMIT \d+/);
    expect(await webhookRow(id)).toBeNull();
    expect(await deliveryRows()).toEqual([]);
    expect(await auditRows()).toEqual([
      { type: "webhook_created", target: "hooks.example.org", user_id: null },
      { type: "webhook_removed", target: "hooks.example.org", user_id: ownerId },
    ]);

    // Through the route, too.
    const second = await makeWebhook(a.id, { url: "https://second.example.org/" });
    const res = await admin(`/domains/${a.id}/webhooks/${second.id}`, {
      method: "DELETE",
      body: { confirm: "second.example.org" },
    });
    expect(res.status).toBe(204);
    expect(await webhookRow(second.id)).toBeNull();
  });

  it("answers 202 with removed false while deliveries are left, and 204 when the webhook is deleted (W8, C2)", async () => {
    const { id } = await makeWebhook(a.id);
    await env.DB.prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?3)
       INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
         attempts, next_attempt_at, created_at, finished_at)
       SELECT ?1, ?2, i, 'links.created', '{"ids":[]}', 'delivered', 1, 0, i, 1 FROM seq`,
    )
      .bind(a.id, id, WEBHOOK_DELETE_STEP + 1)
      .run();
    const del = () =>
      admin(`/domains/${a.id}/webhooks/${id}`, {
        method: "DELETE",
        body: { confirm: "hooks.example.org" },
      });
    const first = await del();
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ removed: false });
    expect(await deliveryRows()).toHaveLength(1);
    expect(await webhookRow(id)).toMatchObject({ active: 0, disabled_reason: "owner" });
    // The rows of the step count in api_rows.
    const used = await env.DB.prepare("SELECT SUM(api_rows) AS n FROM write_usage").first<number>(
      "n",
    );
    expect(used).toBe(WEBHOOK_DELETE_STEP * DELIVERY_DELETE_ROWS + WEBHOOK_DELETE_ROWS);
    expect((await del()).status).toBe(204);
    expect(await webhookRow(id)).toBeNull();
    expect((await auditRows()).map((r) => r.type)).toEqual([
      "webhook_created",
      "webhook_turned_off",
      "webhook_removed",
    ]);
  });

  it("turning a webhook off sends its open deliveries no more, also after it is turned on again", async () => {
    const { id } = await makeWebhook(a.id);
    await createLink(env.DB, a, { destination: "https://example.com/off" }, api);
    const res = await admin(`/domains/${a.id}/webhooks/${id}`, {
      method: "PATCH",
      body: { active: false },
    });
    expect(res.status).toBe(200);
    // The row is not ended in the request (that write has no row limit): the daily job ends
    // it. No round takes it.
    expect((await deliveryRows()).map((d) => [d.status, d.last_code])).toEqual([["pending", null]]);
    const fake = receiver();
    const later = () => testRuntime(fake, Date.now() + 86_400_000);
    expect((await deliverDue(env as AppEnv, a.id, later()))?.claimed).toBe(0);
    // Off: a change makes no row for it.
    await createLink(env.DB, a, { destination: "https://example.com/off2" }, api);
    expect(await deliveryRows()).toHaveLength(1);
    const on = await admin(`/domains/${a.id}/webhooks/${id}`, {
      method: "PATCH",
      body: { active: true },
    });
    expect(await on.json()).toMatchObject({ webhook: { active: true, disabled_reason: null } });
    // On again: the old row is still not sent, and the daily job's statement ends it.
    expect((await deliverDue(env as AppEnv, a.id, later()))?.claimed).toBe(0);
    expect(fake.sent).toEqual([]);
    await endOffStatement(env.DB, "install", Date.now() + 1000, 100).run();
    expect((await deliveryRows()).map((d) => [d.status, d.last_code])).toEqual([
      ["failed", "webhook_off"],
    ]);
    expect((await auditRows()).map((r) => r.type)).toEqual([
      "webhook_created",
      "webhook_turned_off",
      "webhook_turned_on",
    ]);
  });

  it("lists the last 20 deliveries with no body", async () => {
    const { id } = await makeWebhook(a.id);
    for (let i = 0; i < 22; i++) {
      await createLink(env.DB, a, { destination: `https://example.com/list-${i}` }, api);
    }
    const res = await admin(`/domains/${a.id}/webhooks/${id}/deliveries`);
    const body = (await res.json()) as { deliveries: Record<string, unknown>[] };
    expect(body.deliveries).toHaveLength(20);
    expect(body.deliveries[0]).toMatchObject({
      event: "links.created",
      attempts: 0,
      status: "pending",
      code: null,
    });
    expect(Object.keys(body.deliveries[0] ?? {}).sort()).toEqual(
      [
        "attempts",
        "code",
        "created_at",
        "event",
        "finished_at",
        "first_attempt_at",
        "id",
        "status",
      ].sort(),
    );
    expect(String(body.deliveries[0]?.id)).toMatch(/^msg_\d+$/);
    expect(JSON.stringify(body)).not.toContain("example.com/list");
  });
});

describe("the outbox (Q84)", () => {
  beforeEach(async () => {
    await resetDb();
    a = await domainRow(await seedDomain({ hostname: "links.example.com", is_primary: 1 }));
    b = await domainRow(await seedDomain({ hostname: "b.example.net" }));
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
    ]);
  });

  it("writes one row for each webhook that is on and has the event, in the batch of the change", async () => {
    const all = await makeWebhook(a.id, {
      events: ["links.created", "links.updated", "links.deleted"],
    });
    const other = await makeWebhook(a.id, {
      events: ["links.deleted"],
      url: "https://two.example.org/",
    });
    const off = await makeWebhook(a.id, { url: "https://three.example.org/" });
    await env.DB.prepare("UPDATE webhooks SET active = 0 WHERE id = ?").bind(off.id).run();

    const batches: string[][] = [];
    const db = wrapDb(env.DB, { beforeBatch: (sql) => void batches.push(sql) });
    const made = await createLink(
      db,
      a,
      { destination: "https://example.com/x", tags: ["t"] },
      api,
    );
    expect(made.outbox).toBe(1);
    const rows = await deliveryRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      domain_id: a.id,
      webhook_id: all.id,
      event_type: "links.created",
      status: "pending",
      attempts: 0,
      first_attempt_at: null,
      finished_at: null,
    });
    expect(subjectOf(rows[0] as never)).toEqual({ ids: [made.link.id] });
    // The outbox insert is in the batch of the link insert.
    const write = batches.find((s) => s.some((q) => /INSERT INTO links/.test(q))) ?? [];
    expect(write.some((q) => /INSERT INTO webhook_deliveries/.test(q))).toBe(true);
    expect(other.id).not.toBe(all.id);
  });

  it("writes no row on a domain without webhooks, for a webhook without the event, and for a failed batch", async () => {
    await createLink(env.DB, a, { destination: "https://example.com/none" }, api);
    expect(await deliveryRows()).toEqual([]);
    await makeWebhook(a.id, { events: ["links.deleted"] });
    const made = await createLink(env.DB, a, { destination: "https://example.com/n2" }, api);
    expect(made.outbox).toBe(0);
    expect(await deliveryRows()).toEqual([]);

    // A batch that fails writes no outbox row.
    await makeWebhook(a.id, { events: ["links.created"], url: "https://two.example.org/" });
    const failing = wrapDb(env.DB, {
      replaceInBatch: (sql) =>
        /INSERT INTO link_totals/.test(sql)
          ? env.DB.prepare("INSERT INTO write_usage (day, clicks_stopped) VALUES (0, 2)")
          : null,
    });
    await expect(
      createLink(failing, a, { destination: "https://example.com/fail", slug: "failing" }, api),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE slug = 'failing'").first("n"),
    ).toBe(0);
    expect(await deliveryRows()).toEqual([]);
  });

  it("names a main link and its channel links in one links.created event", async () => {
    const hook = await makeWebhook(a.id);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/ch", slug: "launch", channels: ["bluesky", "mastodon"] },
      api,
      { config: { d1WriteBudget: 0 } },
    );
    expect(made.outbox).toBe(1);
    const [row] = await deliveryRows();
    expect(row?.webhook_id).toBe(hook.id);
    expect(subjectOf(row as never).ids).toEqual(made.links.map((l) => l.link.id));
    // A request again that finds every link writes nothing.
    const again = await createLinks(
      env.DB,
      a,
      {
        destination: "https://example.com/ch",
        slug: "launch2",
        external_key: "k1",
        channels: ["bluesky"],
      },
      api,
      { config: { d1WriteBudget: 0 } },
    );
    const repeat = await createLinks(
      env.DB,
      a,
      {
        destination: "https://example.com/ch",
        slug: "launch2",
        external_key: "k1",
        channels: ["bluesky"],
      },
      api,
      { config: { d1WriteBudget: 0 } },
    );
    expect(again.outbox).toBe(1);
    expect(repeat.outbox).toBe(0);
    expect(await deliveryRows()).toHaveLength(2);
    expect(await groupErrors()).toEqual([]);
  });

  it("counts the outbox rows of a request with channels and of bulk create in api_rows (Q79)", async () => {
    await makeWebhook(a.id);
    await makeWebhook(a.id, { url: "https://two.example.org/", events: ["links.created"] });
    await makeWebhook(a.id, { url: "https://three.example.org/", events: ["links.deleted"] });
    let written = 0;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            for (const r of results) written += r.meta?.rows_written ?? 0;
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const usage = async () =>
      (await env.DB.prepare("SELECT api_rows FROM write_usage").first<number>("api_rows")) ?? 0;
    const made = await createLinks(
      db,
      a,
      { destination: "https://example.com/count", slug: "count", channels: ["bluesky"] },
      api,
      { config: { d1WriteBudget: 1_000_000 } },
    );
    expect(made.outbox).toBe(2);
    const counted = await usage();
    // 2 links (7 each), the links_channel row of the channel link, 1 group, the usage row,
    // and 1 event for 2 webhooks (3 rows each).
    expect(counted).toBe(2 * 7 + 1 + 1 + 1 + 2 * 3);
    expect(counted).toBeGreaterThanOrEqual(written);

    written = 0;
    const links = Array.from({ length: 30 }, (_, i) => ({
      destination: `https://example.com/c${i}`,
    }));
    const bulk = await createBulk(db, a, { links }, () => api, {
      config: { d1WriteBudget: 1_000_000, maxClicksPerDay: 0 },
    });
    expect(bulk.outbox).toBe(4);
    const added = (await usage()) - counted;
    expect(added).toBe(30 * 7 + 1 + 2 * 2 * 3);
    expect(added).toBeGreaterThanOrEqual(written);
  });

  it("splits a bulk request of 60 links into three links.created events, in order", async () => {
    await makeWebhook(a.id);
    const links = Array.from({ length: 60 }, (_, i) => ({
      destination: `https://example.com/bulk/${i}`,
      slug: `bulk-${i}`,
    }));
    const result = await createBulk(env.DB, a, { links }, () => api, {
      config: { d1WriteBudget: 0, maxClicksPerDay: 0 },
    });
    expect(result.outbox).toBe(3);
    const rows = await deliveryRows();
    expect(rows.map((r) => subjectOf(r).ids?.length)).toEqual([25, 25, 10]);
    // One time, IDs that count up, so the events go out in the order of the request.
    expect(new Set(rows.map((r) => r.created_at)).size).toBe(1);
    expect(rows.map((r) => r.id - (rows[0]?.id ?? 0))).toEqual([0, 1, 2]);
    const made = result.items.flatMap((i) => i.links.map((l) => l.link.id));
    expect(rows.flatMap((r) => subjectOf(r).ids)).toEqual(made);
  });

  it("splits links.created by the size of the link text too", async () => {
    await makeWebhook(a.id);
    const long = "a".repeat(1900);
    const value = "v".repeat(200);
    const links = Array.from({ length: 24 }, (_, i) => ({
      destination: `https://example.com/${long}/${i}`,
      title: "t".repeat(200),
      utm: { source: value, medium: value, campaign: value, term: value, content: value },
      slug: `big-${i}`,
    }));
    await createBulk(env.DB, a, { links }, () => api, {
      config: { d1WriteBudget: 0, maxClicksPerDay: 0 },
    });
    const sizes = (await deliveryRows()).map((r) => subjectOf(r).ids?.length ?? 0);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.reduce((x, y) => x + y, 0)).toBe(24);
  });

  it("writes links.updated with the changed fields, and no row when nothing changes", async () => {
    const hook = await makeWebhook(a.id);
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/u" }, api);
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();

    const title = await changeLink(env.DB, a, link.id, { title: "New", note: "private" }, api);
    expect(title.outbox).toBe(1);
    // The same values again, and the note alone: nothing that an event names changes.
    expect((await changeLink(env.DB, a, link.id, { title: "New" }, api)).outbox).toBe(0);
    expect((await changeLink(env.DB, a, link.id, { note: "other note" }, api)).outbox).toBe(0);
    expect(
      (await changeLink(env.DB, a, link.id, { destination: "https://example.com/u" }, api)).outbox,
    ).toBe(0);
    const moved = await changeLink(
      env.DB,
      a,
      link.id,
      { destination: "https://example.com/u2", tags: ["x"], utm: { source: "news" } },
      api,
    );
    expect(moved.outbox).toBe(1);
    const rows = await deliveryRows();
    expect(rows.map((r) => [r.webhook_id, r.event_type])).toEqual([
      [hook.id, "links.updated"],
      [hook.id, "links.updated"],
    ]);
    expect(subjectOf(rows[0] as never)).toEqual({ ids: [link.id], changed: ["title"] });
    expect(subjectOf(rows[1] as never)).toEqual({
      ids: [link.id],
      changed: ["destination", "utm", "tags"],
      previous_destination: "https://example.com/u",
    });
    expect(JSON.stringify(rows)).not.toContain("private");
  });

  it("names the redirect rules that change, never with a value, and no row when they stay (Phase 4)", async () => {
    const hook = await makeWebhook(a.id);
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/r" }, api);
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    const hash = async () => "pbkdf2-sha256$i=1$p=1$c2FsdA$aGFzaA";
    const rules = {
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      max_clicks: 5,
      preview: true,
      path_passthrough: true,
      targeting: {
        rules: [{ id: "r1", devices: ["mobile"], destination: "https://example.com/m" }],
      },
    };
    expect((await changeLink(env.DB, a, link.id, rules, api, hash)).outbox).toBe(1);
    // The same rules again are no change.
    expect((await changeLink(env.DB, a, link.id, rules, api, hash)).outbox).toBe(0);
    expect(
      (await changeLink(env.DB, a, link.id, { password: "a link password" }, api, hash)).outbox,
    ).toBe(1);
    expect((await changeLink(env.DB, a, link.id, { password: null }, api, hash)).outbox).toBe(1);
    // A password that the link does not have is no change.
    expect((await changeLink(env.DB, a, link.id, { password: null }, api, hash)).outbox).toBe(0);
    const rows = await deliveryRows();
    expect(rows.map((r) => [r.webhook_id, subjectOf(r).changed])).toEqual([
      [hook.id, ["expires_at", "max_clicks", "preview", "path_passthrough", "targeting"]],
      [hook.id, ["password"]],
      [hook.id, ["password"]],
    ]);
    expect(JSON.stringify(rows)).not.toContain("a link password");
    expect(JSON.stringify(rows)).not.toContain("pbkdf2");
  });

  it("writes one links.updated event for a group's new destination, with every link of the group", async () => {
    await makeWebhook(a.id);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/g1", slug: "grp", channels: ["bluesky", "mastodon"] },
      api,
      { config: { d1WriteBudget: 0 } },
    );
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    const [main, bs, ma] = made.links.map((l) => l.link.id) as [number, number, number];
    // The PATCH of a channel link moves the group (Q77).
    const first = await changeLink(env.DB, a, bs, { destination: "https://example.com/g2" }, api);
    expect(first.outbox).toBe(1);
    // The EmDash calls for the other links find the same destination: no event.
    expect(
      (await changeLink(env.DB, a, main, { destination: "https://example.com/g2" }, api)).outbox,
    ).toBe(0);
    expect(
      (await changeLink(env.DB, a, ma, { destination: "https://example.com/g2" }, api)).outbox,
    ).toBe(0);
    const rows = await deliveryRows();
    expect(rows).toHaveLength(1);
    expect(subjectOf(rows[0] as never)).toEqual({
      ids: [main, bs, ma],
      changed: ["destination"],
      previous_destination: "https://example.com/g1",
    });
    expect(await groupErrors()).toEqual([]);
  });

  it("writes one links.deleted event for a main link and its channel links", async () => {
    await makeWebhook(a.id);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/del", slug: "gone", channels: ["bluesky", "mastodon"] },
      api,
      { config: { d1WriteBudget: 0 } },
    );
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    const [main, bs, ma] = made.links.map((l) => l.link.id) as [number, number, number];
    // A channel link alone first.
    const one = await removeLink(env.DB, a.id, ma);
    expect(one.outbox).toBe(1);
    const all = await removeLink(env.DB, a.id, main);
    expect(all.outbox).toBe(1);
    const rows = await deliveryRows();
    expect(rows.map((r) => r.event_type)).toEqual(["links.deleted", "links.deleted"]);
    // Two events of one millisecond have no order in the table: sort them by size.
    const subjects = rows
      .map((r) => subjectOf(r))
      .sort((x, y) => (x.ids?.length ?? 0) - (y.ids?.length ?? 0));
    expect(subjects).toEqual([{ ids: [ma] }, { ids: [main, bs] }]);
    // A delete that finds nothing writes nothing.
    await expect(removeLink(env.DB, a.id, main)).rejects.toThrow();
    expect(await deliveryRows()).toHaveLength(2);
  });

  it("writes links.created for YOURLS shorturl and starts the delivery", async () => {
    await makeWebhook(a.id);
    const token = await apiToken(a.id);
    const fake = receiver();
    const spy = fakeRouteFetch(fake);
    try {
      const res = await callAndWait(
        `https://links.example.com/yourls-api.php?action=shorturl&format=json&url=${encodeURIComponent("https://example.com/yourls")}&signature=${token}`,
        { method: "GET" },
      );
      expect(res.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const rows = await deliveryRows();
    expect(rows.map((r) => [r.event_type, r.status, r.attempts])).toEqual([
      ["links.created", "delivered", 1],
    ]);
    expect(fake.sent).toHaveLength(1);
    expect(JSON.parse(fake.sent[0]?.body ?? "{}")).toMatchObject({
      type: "links.created",
      domain: "links.example.com",
      data: { links: [{ destination: "https://example.com/yourls" }] },
    });
  });

  it("starts deliveries from the REST API create, change, and delete routes", async () => {
    await makeWebhook(a.id);
    const token = await apiToken(a.id);
    const fake = receiver();
    const spy = vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
    const call = (method: string, path: string, body?: unknown) =>
      callAndWait(`https://links.example.com/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      const made = (await (
        await call("POST", "/links", { destination: "https://example.com/r" })
      ).json()) as {
        links: { id: number }[];
      };
      const id = made.links[0]?.id as number;
      expect((await call("PATCH", `/links/${id}`, { title: "T" })).status).toBe(200);
      expect((await call("DELETE", `/links/${id}`)).status).toBe(204);
      const bulk = await call("POST", "/links/bulk", {
        links: [
          { destination: "https://example.com/b1" },
          { destination: "https://example.com/b2" },
        ],
      });
      expect(bulk.status).toBe(201);
    } finally {
      spy.mockRestore();
    }
    expect(fake.sent.map((s) => (JSON.parse(s.body) as { type: string }).type)).toEqual([
      "links.created",
      "links.updated",
      "links.deleted",
      "links.created",
    ]);
    expect((await deliveryRows()).every((r) => r.status === "delivered")).toBe(true);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
