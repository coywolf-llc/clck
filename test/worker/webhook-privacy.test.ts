import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_CRON } from "../../shared/crons.mjs";
import { dayOf, dayStart } from "../../shared/day";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import worker from "../../src/index";
import { WORKERS_CLIENT_IP, webhookRuntime } from "../../src/webhooks/deliver";
import { FORBIDDEN_VALUES, PRIVATE_NOTE, VISITOR_COUNTRY, visitor } from "../fixtures/visitors";
import { resetDb, setLinkTotals } from "./helpers/db";
import { seedChannels } from "./helpers/groups";
import { PRIMARY, setupOwner } from "./helpers/request";
import { apiToken, callAndWait, makeWebhook, receiver } from "./helpers/webhooks";

/**
 * Privacy of webhooks (docs/plan-phase-3.md, Task 9, AGENTS.md): the requests that change
 * links carry every header that can hold an address, user agents, referrers, cookies, a
 * country, and a private note, with known values (test/fixtures/visitors.ts). Clicks with
 * the same values are recorded too, and the daily job of the next day rolls them up, makes a
 * click-threshold event, and sends it (Task 10). Then every outbox row (every column) and
 * every webhook request (URL, every header, body) is read: none of these values is there.
 */

let a: DomainRow;
let ownerCookie: string;
let token: string;

/** The keys that a webhook body may have, at any depth. */
const BODY_KEYS = new Set([
  // The envelope.
  "type",
  "timestamp",
  "domain",
  "data",
  // data
  "links",
  "changed",
  "previous_destination",
  "link",
  "threshold",
  "clicks",
  "day",
  // A link.
  "id",
  "slug",
  "short_url",
  "destination",
  "title",
  "status_code",
  "query_mode",
  "utm",
  "tags",
  "source",
  "external_key",
  "group_id",
  "channel",
  "created_at",
  "updated_at",
  "deleted_at",
  // The redirect rules (Phase 4). Never the password, the hash, or the lock.
  "expires_at",
  "max_clicks",
  "has_password",
  "preview",
  "path_passthrough",
  "targeting",
  // targeting (shared/targeting.ts)
  "rules",
  "split",
  "countries",
  "devices",
  "weight",
  // utm
  "medium",
  "campaign",
  "term",
  "content",
  "extra",
]);

/** Every key of a JSON value, at any depth (the keys of `utm.extra` are the link's own). */
function keysOf(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => keysOf(v, path));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) =>
    path.endsWith("extra") ? [] : [k, ...keysOf(v, `${path}.${k}`)],
  );
}

async function send(
  url: string,
  i: number,
  o: { method?: string; body?: unknown; admin?: boolean; cf?: Record<string, unknown> } = {},
): Promise<Response> {
  const v = visitor(i);
  const headers: Record<string, string> = { ...v.headers };
  if (o.admin) {
    headers.Cookie = `${ownerCookie}; ${v.headers.Cookie}`;
    headers.Origin = PRIMARY;
  } else {
    headers.Authorization = `Bearer ${token}`;
  }
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  return callAndWait(url, {
    method: o.method ?? (o.body === undefined ? "GET" : "POST"),
    headers,
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    ...(o.cf ? { cf: o.cf } : {}),
  } as RequestInit);
}

beforeEach(async () => {
  await resetDb();
  const owner = await setupOwner();
  ownerCookie = owner.cookie;
  a = (await findDomainById(
    env.DB,
    (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number,
  )) as DomainRow;
  await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" }]);
  token = await apiToken(a.id);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webhook privacy", () => {
  it("no outbox row and no webhook request has an address, a user agent, a referrer, a cookie, or the note", async () => {
    await makeWebhook(a.id, {
      events: ["links.created", "links.updated", "links.deleted", "link.click_threshold"],
    });
    await makeWebhook(a.id, { url: "https://second.example.org/hook", events: ["links.created"] });
    const fake = receiver();
    vi.spyOn(webhookRuntime, "fetch").mockImplementation(fake.fetch);
    const adminBase = `${PRIMARY}/admin/api/domains/${a.id}`;
    let i = 0;

    // The admin API: a link with a channel and a private note, changes, a delete.
    const made = await send(`${adminBase}/links`, i++, {
      admin: true,
      body: {
        destination: "https://example.com/privacy",
        slug: "privacy",
        note: PRIVATE_NOTE,
        tags: ["launch"],
        channels: ["bluesky"],
      },
    });
    expect(made.status).toBe(201);
    const main = ((await made.json()) as { link: { id: number } }).link.id;
    expect(
      (
        await send(`${adminBase}/links/${main}`, i++, {
          admin: true,
          method: "PATCH",
          body: { title: "Privacy", note: `${PRIVATE_NOTE} (2)` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(`${adminBase}/links/${main}`, i++, {
          admin: true,
          method: "PATCH",
          body: { destination: "https://example.com/privacy-2" },
        })
      ).status,
    ).toBe(200);

    // The REST API: a link, a bulk request, a change, a delete.
    const rest = await send(`${PRIMARY}/api/v1/links`, i++, {
      body: { destination: "https://example.com/rest", note: PRIVATE_NOTE, external_key: "p:1" },
    });
    expect(rest.status).toBe(201);
    const restId = ((await rest.json()) as { links: { id: number }[] }).links[0]?.id as number;
    expect(
      (
        await send(`${PRIMARY}/api/v1/links/bulk`, i++, {
          body: {
            links: [
              { destination: "https://example.com/b1", note: PRIVATE_NOTE },
              { destination: "https://example.com/b2", channels: ["bluesky"], slug: "bulkp" },
            ],
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await send(`${PRIMARY}/api/v1/links/${restId}`, i++, {
          method: "PATCH",
          body: { tags: ["x"] },
        })
      ).status,
    ).toBe(200);
    expect(
      (await send(`${PRIMARY}/api/v1/links/${restId}`, i++, { method: "DELETE" })).status,
    ).toBe(204);

    // The YOURLS API.
    const yourls = await send(
      `${PRIMARY}/yourls-api.php?action=shorturl&format=json&url=${encodeURIComponent("https://example.com/y")}&signature=${token}`,
      i++,
    );
    expect(yourls.status).toBe(200);

    // Clicks with the same values, and a test event. One more click on "bulkp" passes 100.
    const bulkp = (await env.DB.prepare("SELECT id FROM links WHERE slug = 'bulkp'").first<number>(
      "id",
    )) as number;
    await env.DB.prepare("UPDATE links SET imported_click_offset = 99 WHERE id = ?")
      .bind(bulkp)
      .run();
    await env.DB.batch([setLinkTotals(a.id, bulkp, {})]);
    for (let k = 0; k < 12; k++) {
      const res = await send(`${PRIMARY}/${k % 2 ? "bulkp" : "privacy"}`, i++, {
        cf: { country: VISITOR_COUNTRY },
      });
      expect(res.status).toBe(301);
    }
    const hooks = (await (await send(`${adminBase}/webhooks`, i++, { admin: true })).json()) as {
      webhooks: { id: number }[];
    };
    const test = await send(`${adminBase}/webhooks/${hooks.webhooks[0]?.id}/test`, i++, {
      admin: true,
      body: {},
    });
    expect(test.status).toBe(200);

    // The admin delete of the main link and its channel link.
    expect(
      (await send(`${adminBase}/links/${main}`, i++, { admin: true, method: "DELETE", body: {} }))
        .status,
    ).toBe(204);

    // The daily job of the next day rolls up the clicks and sends the click threshold.
    const ctx = createExecutionContext();
    await worker.scheduled(
      createScheduledController({
        scheduledTime: dayStart(dayOf(Date.now()) + 1) + (6 * 60 + 17) * 60_000,
        cron: MAIN_CRON,
      }),
      env as AppEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    // Every event type of the requests above and of the job was sent.
    const types = new Set(fake.sent.map((s) => (JSON.parse(s.body) as { type: string }).type));
    expect([...types].sort()).toEqual(
      [
        "link.click_threshold",
        "links.created",
        "links.deleted",
        "links.updated",
        "webhook.test",
      ].sort(),
    );
    expect(fake.sent.length).toBeGreaterThan(8);

    const forbidden = [
      ...FORBIDDEN_VALUES,
      ownerCookie,
      ownerCookie.split("=")[1] as string,
      token,
    ];
    // Every column of every outbox row.
    const rows = JSON.stringify(
      (await env.DB.prepare("SELECT * FROM webhook_deliveries").all()).results,
    ).toLowerCase();
    for (const value of forbidden) {
      expect(rows, `outbox has ${value}`).not.toContain(value.toLowerCase());
    }

    for (const s of fake.sent) {
      const all = `${s.url}\n${JSON.stringify(s.headers)}\n${s.body}`.toLowerCase();
      for (const value of forbidden)
        expect(all, `request has ${value}`).not.toContain(value.toLowerCase());
      // Only the fixed set of headers: no header of the request that started the send. So
      // no cookie, no Authorization, and no CF-Connecting-IP. The only address is
      // Cloudflare's, in X-Real-IP.
      expect(Object.keys(s.headers).sort()).toEqual([
        "content-type",
        "user-agent",
        "webhook-id",
        "webhook-signature",
        "webhook-timestamp",
        "x-real-ip",
      ]);
      expect(s.headers).not.toHaveProperty("cookie");
      expect(s.headers).not.toHaveProperty("authorization");
      expect(s.headers).not.toHaveProperty("cf-connecting-ip");
      for (const [name, value] of Object.entries(s.headers)) {
        const looksLikeIp =
          /\b\d{1,3}(\.\d{1,3}){3}\b/.test(value) || /[0-9a-f]{1,4}::?[0-9a-f]{1,4}:/i.test(value);
        if (name === "x-real-ip") {
          expect(value).toBe(WORKERS_CLIENT_IP);
        } else expect(looksLikeIp, `${name}: ${value}`).toBe(false);
      }
      // No IPv4 address in a body, and only the keys of the fixed list.
      expect(s.body).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
      for (const key of keysOf(JSON.parse(s.body))) {
        expect(BODY_KEYS.has(key), `body key ${key}`).toBe(true);
      }
      expect(s.body).not.toContain('"note"');
      expect(s.body).not.toContain(`"${VISITOR_COUNTRY}"`);
    }
  });
});
