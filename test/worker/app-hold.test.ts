import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error The script is JavaScript with no declaration file (the node tests load it too).
import { createRestClient } from "../../scripts/mcp.mjs";
import { createToolHost } from "../../shared/mcp/tools";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import { healthListStatement } from "../../src/db/links";
import type { AppEnv } from "../../src/env";
import { wrapDb } from "./helpers/clicks";
import { resetDb } from "./helpers/db";
import { seedClient, seedTokenGrant, setSwitch, type TokenGrant } from "./helpers/oauth";
import { api, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * `app_hold` on the resource side (Phase 6 review, R1 to R4, and F3): a create can ask for the
 * hold and nothing of the API ends one, "Check on the next run" and a person's save end the
 * hold only of the destination that the person saw, and an app never gets the source or the
 * keys of EmDash.
 */

const GOOD = "https://good.example/page";
const EVIL = "https://evil.example/?k=secret";

let owner: Owner;
let primaryId: number;
let grant: TokenGrant;
let apiToken: string;

interface Row {
  id: number;
  slug: string;
  destination: string;
  source: string;
  app_hold: number | null;
  health_checked_at: number | null;
  external_key: string | null;
}

function rest(path: string, token: string, o: { method?: string; body?: unknown } = {}) {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(`${PRIMARY}/api/v1${path}`, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
}

const rows = async () =>
  (
    await env.DB.prepare(
      `SELECT id, slug, destination, source, app_hold, health_checked_at, external_key
       FROM links ORDER BY id`,
    ).all<Row>()
  ).results;
const row = async (id: number) => (await rows()).find((r) => r.id === id) as Row;
const made = async (res: Response) => {
  const text = await res.text();
  expect(res.status, text).toBe(201);
  return (JSON.parse(text) as { links: { id: number }[] }).links.map((l) => l.id);
};
const codeOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;
const picked = async () =>
  (await healthListStatement(env.DB, Date.now(), 40).all<{ id: number }>()).results.map(
    (r) => r.id,
  );

/** An admin request whose first write batch runs after `before()`: a write of another caller. */
async function adminRace(
  path: string,
  init: { method: string; body: unknown },
  before: () => Promise<unknown>,
): Promise<Response> {
  let done = false;
  const db = wrapDb(env.DB, {
    beforeBatch: async (sql) => {
      if (done || !sql.some((s) => /^\s*UPDATE links/.test(s))) return;
      done = true;
      await before();
    },
  });
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`${PRIMARY}/admin/api${path}`, {
      method: init.method,
      headers: { Origin: PRIMARY, "Content-Type": "application/json", Cookie: owner.cookie },
      body: JSON.stringify(init.body),
    }),
    { ...env, DB: db } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(done, "the other write ran").toBe(true);
  return res;
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  const appId = await seedClient({ name: "Zapier", members: 1 });
  await setSwitch(0, "oauth", true);
  grant = await seedTokenGrant({ domainId: primaryId, userId: owner.userId, clientId: appId });
  apiToken = (
    await createApiToken(env.DB, primaryId, {
      name: "t",
      scopes: ["links:read", "links:write", "stats:read"],
      expiresAt: null,
      createdBy: null,
    })
  ).token;
  await env.DB.prepare(
    "INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at) VALUES (?, 'x', 'X', 'x', 'social', 'x', 1, 1), (?, 'y', 'Y', 'y', 'social', 'y', 2, 1)",
  )
    .bind(primaryId, primaryId)
    .run();
});

describe("hold: true on a create (R1)", () => {
  it("holds the links of an API token's create, its channel links, and each item of a bulk create", async () => {
    const [one] = await made(
      await rest("/links", apiToken, { body: { destination: EVIL, slug: "one", hold: true } }),
    );
    const group = await made(
      await rest("/links", apiToken, {
        body: { destination: EVIL, slug: "grp", channels: ["x"], hold: true },
      }),
    );
    const bulk = await rest("/links/bulk", apiToken, {
      body: {
        links: [
          { destination: EVIL, slug: "b1", hold: true },
          { destination: GOOD, slug: "b2" },
        ],
      },
    });
    expect(bulk.status).toBe(201);
    const plain = await made(await rest("/links", apiToken, { body: { destination: GOOD } }));
    const all = await rows();
    expect(all.map((r) => [r.slug, r.app_hold]).slice(0, 5)).toEqual([
      ["one", 1],
      ["grp", 1],
      ["grp-x", 1],
      ["b1", 1],
      ["b2", null],
    ]);
    expect(group).toHaveLength(2);
    // The checks run sends a request only to the links that are not held.
    const free = all.filter((r) => r.app_hold === null).map((r) => r.id);
    expect((await picked()).sort()).toEqual(free.sort());
    expect(await picked()).not.toContain(one);
    expect(await picked()).toContain(plain[0]);
  });

  it("holds a link that the MCP script makes with an API token (its own REST client)", async () => {
    // The real REST client of scripts/mcp.mjs, with the Worker of the tests as its network.
    const client = createRestClient({
      origin: PRIMARY,
      token: apiToken,
      fetch: async (url: URL, init: RequestInit) => {
        const ctx = createExecutionContext();
        const { signal: _signal, redirect: _redirect, ...rest } = init;
        const res = await handleRequest(new Request(url, rest), env as AppEnv, ctx);
        await waitOnExecutionContext(ctx);
        return res;
      },
    });
    const host = createToolHost({
      api: client,
      limiter: { take: async () => ({ ok: true }) },
      switches: { write: true, update: true },
      secrets: [apiToken],
    });
    const signal = new AbortController().signal;
    const result = await host.call("create_link", { destination: EVIL, slug: "by-tool" }, signal);
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    expect((await rows()).map((r) => [r.slug, r.source, r.app_hold])).toEqual([
      ["by-tool", "api", 1],
    ]);
    expect(await picked()).toEqual([]);
    // A model cannot turn the hold off: `hold` is no field of the tool.
    const off = await host.call("create_link", { destination: EVIL, hold: false }, signal);
    expect(off.isError).toBe(true);
    expect(await rows()).toHaveLength(1);
    // update_link keeps the hold.
    const id = (await rows())[0]?.id as number;
    const changed = await host.call("update_link", { id, title: "T" }, signal);
    expect(changed.isError).toBeUndefined();
    expect((await row(id)).app_hold).toBe(1);
  });

  it("takes only true, and no request of the API ends a hold", async () => {
    for (const hold of [false, 0, 1, "true", null]) {
      const res = await rest("/links", apiToken, { body: { destination: GOOD, hold } });
      expect(res.status, String(hold)).toBe(400);
    }
    const bulk = await rest("/links/bulk", apiToken, {
      body: { links: [{ destination: GOOD, hold: false }] },
    });
    expect(bulk.status).toBe(400);
    expect(await rows()).toEqual([]);

    const [id] = (await made(
      await rest("/links", apiToken, {
        body: { destination: EVIL, external_key: "k1", hold: true },
      }),
    )) as [number];
    // A change with `hold` is refused, for an API token and for an app, and changes nothing.
    for (const token of [apiToken, grant.accessToken]) {
      for (const hold of [false, true, null]) {
        const res = await rest(`/links/${id}`, token, {
          method: "PATCH",
          body: { title: "t", hold },
        });
        expect(res.status).toBe(400);
        expect(await codeOf(res)).toBe("field_not_changeable");
      }
    }
    // Other changes of an API token, and the same key again without `hold`, keep the hold.
    expect(
      (await rest(`/links/${id}`, apiToken, { method: "PATCH", body: { title: "t" } })).status,
    ).toBe(200);
    expect(
      (
        await rest(`/links/${id}`, apiToken, {
          method: "PATCH",
          body: { destination: "https://other.example/" },
        })
      ).status,
    ).toBe(200);
    const again = await rest("/links", apiToken, {
      body: { destination: GOOD, external_key: "k1" },
    });
    expect(again.status).toBe(200);
    expect(await row(id)).toMatchObject({ app_hold: 1, destination: "https://other.example/" });
    expect(await picked()).toEqual([]);
  });
});

describe('"Check on the next run" of a destination that changed (R2)', () => {
  it("answers 409 and keeps the hold when an app changed the destination after the page was loaded", async () => {
    const [id] = (await made(
      await rest("/links", apiToken, { body: { destination: GOOD, slug: "seen" } }),
    )) as [number];
    await env.DB.prepare("UPDATE links SET health_checked_at = 5 WHERE id = ?").bind(id).run();
    // The editor's page shows the good destination. An app moves the link.
    expect(
      (
        await rest(`/links/${id}`, grant.accessToken, {
          method: "PATCH",
          body: { destination: EVIL },
        })
      ).status,
    ).toBe(200);
    expect(await row(id)).toMatchObject({ destination: EVIL, app_hold: 1 });
    // The editor clicks the button on the stale page.
    const stale = await api(`/domains/${primaryId}/links/${id}/check`, {
      body: { destination: GOOD },
      cookie: owner.cookie,
    });
    expect(stale.status).toBe(409);
    expect(await codeOf(stale)).toBe("destination_changed");
    expect(await row(id)).toMatchObject({ destination: EVIL, app_hold: 1 });
    expect(await picked()).toEqual([]);
    // The page reads the link again, and the person asks for the destination that they see.
    const now = await api(`/domains/${primaryId}/links/${id}/check`, {
      body: { destination: EVIL },
      cookie: owner.cookie,
    });
    expect(now.status).toBe(200);
    expect(await row(id)).toMatchObject({ app_hold: null, health_checked_at: null });
    expect(await picked()).toEqual([id]);
  });
});

describe("a person's save and a write of an app at the same time (R3)", () => {
  it("keeps the hold of a destination that an app wrote between the read and the batch of the save", async () => {
    const [id] = (await made(
      await rest("/links", apiToken, { body: { destination: GOOD, slug: "race" } }),
    )) as [number];
    const res = await adminRace(
      `/domains/${primaryId}/links/${id}`,
      { method: "PATCH", body: { title: "Saved by a person" } },
      () =>
        rest(`/links/${id}`, grant.accessToken, { method: "PATCH", body: { destination: EVIL } }),
    );
    expect(res.status).toBe(200);
    // The person saw the good destination. The link has the app's, and stays held.
    expect(await row(id)).toMatchObject({ destination: EVIL, app_hold: 1 });
    expect(await picked()).toEqual([]);
    // A save of the destination that the person now sees ends the hold.
    const saved = await api(`/domains/${primaryId}/links/${id}`, {
      method: "PATCH",
      body: { title: "Seen" },
      cookie: owner.cookie,
    });
    expect(saved.status).toBe(200);
    expect((await row(id)).app_hold).toBeNull();
  });

  it("keeps the hold on the links of a group that an app moved during a person's destination change", async () => {
    const ids = await made(
      await rest("/links", apiToken, { body: { destination: GOOD, slug: "grp", channels: ["x"] } }),
    );
    const main = ids[0] as number;
    const mine = "https://mine.example/";
    const res = await adminRace(
      `/domains/${primaryId}/links/${main}`,
      { method: "PATCH", body: { destination: mine } },
      () =>
        rest(`/links/${main}`, grant.accessToken, { method: "PATCH", body: { destination: EVIL } }),
    );
    expect(res.status).toBe(200);
    // The person's destination is written. The rows did not have the destination that the
    // person saw, so their hold stays until a person saves again.
    expect((await rows()).map((r) => [r.slug, r.destination, r.app_hold])).toEqual([
      ["grp", mine, 1],
      ["grp-x", mine, 1],
    ]);
    // With no race, a person's destination change ends the holds of the group.
    const again = await api(`/domains/${primaryId}/links/${main}`, {
      method: "PATCH",
      body: { destination: "https://mine.example/2" },
      cookie: owner.cookie,
    });
    expect(again.status).toBe(200);
    expect((await rows()).map((r) => r.app_hold)).toEqual([null, null]);
  });
});

describe("an app and the EmDash keys (R4)", () => {
  it("refuses an emdash: key from an app, in a create and in a bulk create", async () => {
    for (const key of ["emdash:site:1", "EMDASH:site:1", "  emdash:site:1", "emdash:"]) {
      const res = await rest("/links", grant.accessToken, {
        body: { destination: GOOD, external_key: key },
      });
      expect(res.status, key).toBe(400);
      expect(await codeOf(res), key).toBe("external_key_reserved");
    }
    const bulk = await rest("/links/bulk", grant.accessToken, {
      body: {
        links: [
          { destination: GOOD, slug: "fine" },
          { destination: GOOD, external_key: "emdash:site:2" },
        ],
      },
    });
    expect(bulk.status).toBe(400);
    const body = (await bulk.json()) as {
      error: { items: { index: number; code: string }[] };
    };
    expect(body.error.items).toEqual([
      expect.objectContaining({ index: 1, code: "external_key_reserved" }),
    ]);
    // All or nothing: no link was made.
    expect(await rows()).toEqual([]);
  });

  it("gives an app's links the source api, and keeps emdash for an API token", async () => {
    await made(
      await rest("/links", grant.accessToken, {
        body: { destination: GOOD, external_key: "zap:1", channels: ["x"] },
      }),
    );
    await made(
      await rest("/links", apiToken, {
        body: { destination: GOOD, external_key: "emdash:site:1", channels: ["x"] },
      }),
    );
    expect((await rows()).map((r) => [r.external_key, r.source, r.app_hold])).toEqual([
      ["zap:1", "api", 1],
      ["zap:1:x", "api", 1],
      ["emdash:site:1", "emdash", null],
      ["emdash:site:1:x", "emdash", null],
    ]);
  });
});

describe("a channel link that an app adds to a person's group (F3)", () => {
  it("is held, while the main link and the older channel link are not", async () => {
    // An API token makes the group: no hold.
    await made(
      await rest("/links", apiToken, {
        body: { destination: GOOD, slug: "post", external_key: "post:1", channels: ["x"] },
      }),
    );
    // An app sends the same key with one more channel: only the new channel link is made.
    const res = await rest("/links", grant.accessToken, {
      body: { destination: GOOD, external_key: "post:1", channels: ["x", "y"] },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await rows()).map((r) => [r.slug, r.app_hold])).toEqual([
      ["post", null],
      ["post-x", null],
      ["post-y", 1],
    ]);
    const held = (await rows()).find((r) => r.slug === "post-y") as Row;
    expect(await picked()).not.toContain(held.id);
  });
});
