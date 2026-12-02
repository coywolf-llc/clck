import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { finalUrl } from "../../shared/build-url";
import { normalizeUtm } from "../../shared/utm";
import { createApiToken } from "../../src/auth/api-tokens";
import { verifyPassword } from "../../src/auth/password";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow, LinkRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import {
  API_ROWS,
  addChannels,
  createBulk,
  createLinks,
  type GroupRandom,
  type ManyOptions,
} from "../../src/links/create-many";
import {
  createLink,
  type HashPassword,
  linkPasswordHasher,
  ServiceError,
} from "../../src/links/service";
import { resetDb, seedDomain, sortClicksErrors } from "./helpers/db";
import { countingDb, heldWrites, seedChannels } from "./helpers/groups";
import { api, PRIMARY, setupOwner } from "./helpers/request";
import {
  callAndWait,
  deliveryRows,
  fakeRouteFetch,
  makeWebhook,
  receiver,
} from "./helpers/webhooks";

/**
 * The redirect rules of a link on the server (docs/plan-phase-4.md, Task 2): `expires_at`,
 * `max_clicks`, `password`, `preview`, `path_passthrough`, and `targeting`, on create, change,
 * and bulk create, in the REST API and the admin API. The redirect itself changes in Tasks 3
 * to 5.
 */

const A = "https://a.example.net";
const B = "https://b.example.net";
const PASSWORD = "correct horse battery staple";
let a: DomainRow;
let bId: number;
let tok: string;

async function token(domainId: number): Promise<string> {
  return (
    await createApiToken(env.DB, domainId, {
      name: "t",
      scopes: ["links:read", "links:write", "stats:read"],
      expiresAt: null,
      createdBy: null,
    })
  ).token;
}

function call(base: string, path: string, init: RequestInit = {}, t: string = tok) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${t}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return exports.default.fetch(`${base}/api/v1${path}`, { ...init, headers, redirect: "manual" });
}

const post = (body: unknown, path = "/links") =>
  call(A, path, { method: "POST", body: JSON.stringify(body) });
const patch = (id: number, body: unknown) =>
  call(A, `/links/${id}`, { method: "PATCH", body: JSON.stringify(body) });

interface View {
  id: number;
  slug: string;
  expires_at: string | null;
  max_clicks: number | null;
  counted_clicks: number;
  has_password: boolean;
  preview: boolean;
  path_passthrough: boolean;
  targeting: unknown;
  active: boolean;
  inactive_reason: string | null;
}

async function made(res: Response): Promise<View[]> {
  const text = await res.text();
  expect(res.status, text).toBeLessThan(300);
  return (JSON.parse(text) as { links: View[] }).links;
}

async function changed(res: Response): Promise<View> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return (JSON.parse(text) as { link: View }).link;
}

async function error(
  res: Response,
): Promise<{ status: number; code: string; field?: string; message: string }> {
  const text = await res.text();
  const body = JSON.parse(text) as { error: { code: string; field?: string; message: string } };
  return { status: res.status, ...body.error };
}

async function row(id: number): Promise<LinkRow> {
  const r = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first<LinkRow>();
  if (!r) throw new Error(`no link ${id}`);
  return r;
}

async function linkCount(domainId: number): Promise<number> {
  return (
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?")
      .bind(domainId)
      .first<number>("n")) ?? 0
  );
}

async function auditRows(): Promise<
  { type: string; target: string | null; user_id: number | null }[]
> {
  const rows = await env.DB.prepare(
    "SELECT type, target, user_id FROM auth_events WHERE type LIKE 'link_password_%' ORDER BY id",
  ).all<{ type: string; target: string | null; user_id: number | null }>();
  return rows.results;
}

/** A hash function that counts its calls and uses the real hash. */
function countingHash(): { hash: HashPassword; calls: () => number } {
  let n = 0;
  const real = linkPasswordHasher(env as AppEnv);
  return {
    hash: async (p) => {
      n += 1;
      return real(p);
    },
    calls: () => n,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

const TARGETING = {
  rules: [
    { id: "r1", countries: ["de", "AT"], destination: "https://example.com/de" },
    { id: "r2", devices: ["mobile"], destination: "https://example.com/m" },
  ],
  split: [
    { id: "a", weight: 50, destination: null },
    { id: "b", weight: 50, destination: "https://example.com/b" },
  ],
};
const STORED_TARGETING = {
  rules: [
    { id: "r1", countries: ["DE", "AT"], devices: [], destination: "https://example.com/de" },
    { id: "r2", countries: [], devices: ["mobile"], destination: "https://example.com/m" },
  ],
  split: TARGETING.split,
};

beforeEach(async () => {
  await resetDb();
  const id = await seedDomain({ hostname: "a.example.net" });
  a = (await findDomainById(env.DB, id)) as DomainRow;
  bId = await seedDomain({ hostname: "b.example.net" });
  tok = await token(a.id);
});

describe("the redirect rules on create (REST API)", () => {
  it("takes every rule, returns it, and never returns the password", async () => {
    const expires = Date.now() + 48 * HOUR;
    const res = await post({
      destination: "https://example.com/r",
      slug: "rules",
      expires_at: iso(expires),
      max_clicks: 100,
      password: PASSWORD,
      preview: true,
      path_passthrough: true,
      targeting: TARGETING,
    });
    const text = await res.clone().text();
    const [link] = await made(res);
    expect(link).toMatchObject({
      expires_at: iso(expires),
      max_clicks: 100,
      counted_clicks: 0,
      has_password: true,
      preview: true,
      path_passthrough: true,
      targeting: STORED_TARGETING,
      active: true,
      inactive_reason: null,
    });
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("pbkdf2");
    expect(text).not.toContain("password_hash");
    const stored = await row((link as View).id);
    expect(stored.password_hash).toMatch(/^pbkdf2-sha256\$i=100000\$p=1\$/);
    expect(await verifyPassword(env as AppEnv, PASSWORD, stored.password_hash as string)).toBe(
      true,
    );
    expect(stored).toMatchObject({
      expires_at: expires,
      max_clicks: 100,
      counted_clicks: 0,
      preview: 1,
      path_passthrough: 1,
      password_fails: 0,
      password_locked_until: null,
    });
    expect(JSON.parse(stored.targeting as string)).toEqual(STORED_TARGETING);
    // GET has the same view.
    const got = await call(A, `/links/${(link as View).id}`);
    expect(((await got.json()) as { link: View }).link).toMatchObject({
      has_password: true,
      targeting: STORED_TARGETING,
    });
    // A link without rules has the defaults.
    const [plain] = await made(await post({ destination: "https://example.com/p" }));
    expect(plain).toMatchObject({
      expires_at: null,
      max_clicks: null,
      counted_clicks: 0,
      has_password: false,
      preview: false,
      path_passthrough: false,
      targeting: null,
      active: true,
      inactive_reason: null,
    });
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("takes 307 and 308", async () => {
    for (const status_code of [307, 308]) {
      const [link] = await made(await post({ destination: "https://example.com/", status_code }));
      expect((await row((link as View).id)).status_code).toBe(status_code);
    }
  });

  const bad: [string, Record<string, unknown>, string, string][] = [
    [
      "an expiry in the past",
      { expires_at: iso(Date.now() - HOUR) },
      "invalid_expiry",
      "expires_at",
    ],
    [
      "an expiry in less than a minute",
      { expires_at: iso(Date.now() + 30_000) },
      "invalid_expiry",
      "expires_at",
    ],
    [
      "an expiry without a time zone",
      { expires_at: "2099-01-31T10:00" },
      "invalid_expiry",
      "expires_at",
    ],
    ["an expiry that is a date only", { expires_at: "2099-01-31" }, "invalid_expiry", "expires_at"],
    [
      "an expiry that is a number",
      { expires_at: Date.now() + HOUR },
      "invalid_request",
      "expires_at",
    ],
    ["a click limit of 0", { max_clicks: 0 }, "invalid_max_clicks", "max_clicks"],
    ["a click limit that is not whole", { max_clicks: 2.5 }, "invalid_max_clicks", "max_clicks"],
    [
      "a click limit over 1,000,000,000",
      { max_clicks: 1_000_000_001 },
      "invalid_max_clicks",
      "max_clicks",
    ],
    ["a click limit as text", { max_clicks: "10" }, "invalid_request", "max_clicks"],
    ["a password under 12 characters", { password: "eleven-char" }, "invalid_password", "password"],
    [
      "a password over 256 characters",
      { password: "p".repeat(257) },
      "invalid_password",
      "password",
    ],
    ["a password that is a number", { password: 123456789012345 }, "invalid_password", "password"],
    ["preview as text", { preview: "yes" }, "invalid_request", "preview"],
    [
      "path_passthrough as a number",
      { path_passthrough: 1 },
      "invalid_request",
      "path_passthrough",
    ],
    [
      "a rule without a country or a device",
      { targeting: { rules: [{ id: "r1", destination: "https://example.com/" }] } },
      "invalid_targeting",
      "targeting.rules.0",
    ],
    [
      "a rule with a destination that is not a URL",
      { targeting: { rules: [{ id: "r1", countries: ["DE"], destination: "nope" }] } },
      "invalid_targeting",
      "targeting.rules.0.destination",
    ],
    ["targeting as text", { targeting: "DE" }, "invalid_targeting", "targeting"],
  ];

  it.each(bad)("refuses %s and writes nothing", async (_, fields, code, field) => {
    const res = await post({ destination: "https://example.com/x", ...fields });
    const e = await error(res);
    expect([e.status, e.code, e.field]).toEqual([400, code, field]);
    // A message never repeats a password, of any type.
    if (fields.password !== undefined) expect(e.message).not.toContain(String(fields.password));
    expect(await linkCount(a.id)).toBe(0);
  });

  it("re-posting the same external key with rule fields returns the same link and changes nothing (section 17)", async () => {
    const first = await made(
      await post({ destination: "https://example.com/k", external_key: "emdash:s:1" }),
    );
    const spy = countingHash();
    const again = await createLink(
      env.DB,
      a,
      {
        destination: "https://example.com/k",
        external_key: "emdash:s:1",
        max_clicks: 5,
        password: PASSWORD,
        preview: true,
        targeting: TARGETING,
      },
      { userId: null, source: "emdash" },
      spy.hash,
    );
    expect(again.created).toBe(false);
    expect(again.link.id).toBe((first[0] as View).id);
    expect(spy.calls()).toBe(0);
    expect(await row(again.link.id)).toMatchObject({
      max_clicks: null,
      password_hash: null,
      preview: 0,
      targeting: null,
    });
    const res = await post({
      destination: "https://example.com/k",
      external_key: "emdash:s:1",
      expires_at: iso(Date.now() + HOUR),
    });
    expect(res.status).toBe(200);
    expect((await row(again.link.id)).expires_at).toBeNull();
  });
});

describe("the redirect rules on change", () => {
  async function plain(): Promise<number> {
    const [link] = await made(await post({ destination: "https://example.com/c", slug: "c" }));
    return (link as View).id;
  }

  it("sets each rule, and null removes it", async () => {
    const id = await plain();
    const expires = Date.now() + 2 * HOUR;
    const set = await changed(
      await patch(id, {
        expires_at: iso(expires),
        max_clicks: 10,
        preview: true,
        path_passthrough: true,
        targeting: TARGETING,
      }),
    );
    expect(set).toMatchObject({
      expires_at: iso(expires),
      max_clicks: 10,
      preview: true,
      path_passthrough: true,
      targeting: STORED_TARGETING,
    });
    const cleared = await changed(
      await patch(id, {
        expires_at: null,
        max_clicks: null,
        preview: false,
        path_passthrough: false,
        targeting: null,
      }),
    );
    expect(cleared).toMatchObject({
      expires_at: null,
      max_clicks: null,
      preview: false,
      path_passthrough: false,
      targeting: null,
    });
    // A value that breaks a rule is refused and changes nothing.
    for (const [body, code] of [
      [{ expires_at: iso(Date.now() - HOUR) }, "invalid_expiry"],
      [{ max_clicks: -1 }, "invalid_max_clicks"],
      [{ password: "short" }, "invalid_password"],
      [{ targeting: { split: [{ id: "a", weight: 1, destination: null }] } }, "invalid_targeting"],
    ] as const) {
      expect((await error(await patch(id, body))).code).toBe(code);
    }
    expect(await row(id)).toMatchObject({ expires_at: null, max_clicks: null, targeting: null });
  });

  it("starts the count at 0 for a new limit, and keeps it for a changed limit (Q101)", async () => {
    const id = await plain();
    await changed(await patch(id, { max_clicks: 100 }));
    await env.DB.prepare("UPDATE links SET counted_clicks = 37 WHERE id = ?").bind(id).run();
    // 100 to 200 keeps the count.
    expect(await changed(await patch(id, { max_clicks: 200 }))).toMatchObject({
      max_clicks: 200,
      counted_clicks: 37,
    });
    // The same limit again is no change.
    expect((await changed(await patch(id, { max_clicks: 200 }))).counted_clicks).toBe(37);
    // Removed, then set again: the count starts at 0.
    await changed(await patch(id, { max_clicks: null }));
    expect(await changed(await patch(id, { max_clicks: 50 }))).toMatchObject({
      max_clicks: 50,
      counted_clicks: 0,
    });
    // At the limit, the link is not active.
    await env.DB.prepare("UPDATE links SET counted_clicks = 50 WHERE id = ?").bind(id).run();
    const got = (await (await call(A, `/links/${id}`)).json()) as { link: View };
    expect(got.link).toMatchObject({ active: false, inactive_reason: "limit_reached" });
  });

  it("refuses an expiry in the past, but takes the stored expiry again after it passed", async () => {
    const id = await plain();
    const past = Date.now() - HOUR;
    await env.DB.prepare("UPDATE links SET expires_at = ? WHERE id = ?").bind(past, id).run();
    // The admin form sends the expiry with every save: the same value is no change.
    const link = await changed(await patch(id, { expires_at: iso(past), title: "New title" }));
    expect(link).toMatchObject({
      expires_at: iso(past),
      active: false,
      inactive_reason: "expired",
    });
    expect((await error(await patch(id, { expires_at: iso(past - 1000) }))).code).toBe(
      "invalid_expiry",
    );
    // A new expiry in the future works.
    expect((await changed(await patch(id, { expires_at: iso(Date.now() + HOUR) }))).active).toBe(
      true,
    );
  });

  it("hashes a new password, clears the lock, and writes the audit rows", async () => {
    const id = await plain();
    await changed(await patch(id, { password: PASSWORD }));
    const first = (await row(id)).password_hash as string;
    expect(await verifyPassword(env as AppEnv, PASSWORD, first)).toBe(true);
    // A lock from wrong passwords (Task 4 writes these columns).
    const lock = () =>
      env.DB.prepare(
        `UPDATE links SET password_fails = 5, password_locked_until = ?, password_pending = 2,
           password_pending_at = ? WHERE id = ?`,
      )
        .bind(Date.now() + 15 * 60_000, Date.now(), id)
        .run();
    await lock();
    const other = "another long password";
    const link = await changed(await patch(id, { password: other }));
    expect(link.has_password).toBe(true);
    const after = await row(id);
    expect(after.password_hash).not.toBe(first);
    expect(await verifyPassword(env as AppEnv, other, after.password_hash as string)).toBe(true);
    expect(await verifyPassword(env as AppEnv, PASSWORD, after.password_hash as string)).toBe(
      false,
    );
    expect(after).toMatchObject({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 0,
      password_pending_at: null,
    });
    // A change without a password keeps the hash and the lock.
    await lock();
    await changed(await patch(id, { title: "t" }));
    expect(await row(id)).toMatchObject({ password_hash: after.password_hash, password_fails: 5 });
    // null removes the password and the lock. A second null is no change.
    expect((await changed(await patch(id, { password: null }))).has_password).toBe(false);
    expect(await row(id)).toMatchObject({
      password_hash: null,
      password_fails: 0,
      password_locked_until: null,
    });
    await changed(await patch(id, { password: null }));
    expect(await auditRows()).toEqual([
      { type: "link_password_set", target: "a.example.net/c", user_id: null },
      { type: "link_password_set", target: "a.example.net/c", user_id: null },
      { type: "link_password_removed", target: "a.example.net/c", user_id: null },
    ]);
  });

  it("writes no audit row and no change for a link that was deleted", async () => {
    const id = await plain();
    await call(A, `/links/${id}`, { method: "DELETE" });
    expect((await patch(id, { password: PASSWORD })).status).toBe(404);
    expect(await auditRows()).toEqual([]);
  });
});

describe("the state filter", () => {
  it("lists active, expired, and used-up links, in both APIs", async () => {
    const ids: Record<string, number> = {};
    for (const slug of ["live", "old", "full", "limited"]) {
      const [link] = await made(await post({ destination: "https://example.com/", slug }));
      ids[slug] = (link as View).id;
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE links SET expires_at = ? WHERE id = ?").bind(
        Date.now() - 1000,
        ids.old as number,
      ),
      env.DB.prepare("UPDATE links SET max_clicks = 3, counted_clicks = 3 WHERE id = ?").bind(
        ids.full as number,
      ),
      env.DB.prepare(
        "UPDATE links SET max_clicks = 3, counted_clicks = 2, expires_at = ? WHERE id = ?",
      ).bind(Date.now() + HOUR, ids.limited as number),
    ]);
    const slugsOf = async (state: string) => {
      const res = await call(A, `/links?state=${state}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { links: View[] }).links.map((l) => l.slug).sort();
    };
    expect(await slugsOf("active")).toEqual(["limited", "live"]);
    expect(await slugsOf("expired")).toEqual(["old"]);
    expect(await slugsOf("limit_reached")).toEqual(["full"]);
    const e = await error(await call(A, "/links?state=gone"));
    expect([e.status, e.code]).toEqual([400, "invalid_state"]);
    const list = ((await (await call(A, "/links")).json()) as { links: View[] }).links;
    expect(Object.fromEntries(list.map((l) => [l.slug, l.inactive_reason]))).toEqual({
      live: null,
      old: "expired",
      full: "limit_reached",
      limited: null,
    });
    // The admin list has the same filter, also with the order by clicks.
    const owner = await setupOwner();
    const primary = await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id");
    await env.DB.prepare("UPDATE links SET domain_id = ? WHERE domain_id = ?")
      .bind(primary, a.id)
      .run();
    await env.DB.prepare("UPDATE link_totals SET domain_id = ? WHERE domain_id = ?")
      .bind(primary, a.id)
      .run();
    for (const sort of ["newest", "clicks"]) {
      const res = await api(`/domains/${primary}/links?state=expired&sort=${sort}`, {
        cookie: owner.cookie,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { links: View[] }).links.map((l) => l.slug)).toEqual(["old"]);
    }
  });
});

describe("a link password and channel links (Q102)", () => {
  const options = (hash: HashPassword): ManyOptions => ({
    config: { d1WriteBudget: 90_000 },
    hash,
  });

  beforeEach(async () => {
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", suffix: "bs" },
      { key: "mastodon", source: "mastodon", suffix: "ma" },
      { key: "threads", source: "threads", suffix: "th" },
      { key: "linkedin", source: "linkedin", suffix: "li" },
    ]);
  });

  it("hashes the password one time for a request with 4 channels, and the five links take it", async () => {
    const spy = countingHash();
    const expires = Date.now() + 5 * HOUR;
    const counted = countingDb();
    const result = await createLinks(
      counted.db,
      a,
      {
        destination: "https://example.com/post",
        slug: "post",
        password: PASSWORD,
        expires_at: iso(expires),
        max_clicks: 1000,
        preview: true,
        path_passthrough: true,
        targeting: TARGETING,
        channels: ["bluesky", "mastodon", "threads", "linkedin"],
      },
      { userId: null, source: "api" },
      options(spy.hash),
    );
    expect(spy.calls()).toBe(1);
    expect(result.links).toHaveLength(5);
    const hashes = new Set<string | null>();
    for (const { link } of result.links) {
      const r = await row(link.id);
      hashes.add(r.password_hash);
      expect(await verifyPassword(env as AppEnv, PASSWORD, r.password_hash as string), r.slug).toBe(
        true,
      );
      expect(r).toMatchObject({
        expires_at: expires,
        max_clicks: 1000,
        counted_clicks: 0,
        preview: 1,
        path_passthrough: 1,
      });
      expect(JSON.parse(r.targeting as string)).toEqual(STORED_TARGETING);
    }
    expect(hashes.size).toBe(1);
    // The rows of the request are counted, the audit row too, and never fewer than it wrote.
    const usage = await env.DB.prepare("SELECT api_rows FROM write_usage").first<number>(
      "api_rows",
    );
    expect(usage).toBe(
      API_ROWS.usage + API_ROWS.group + 5 * API_ROWS.link + 4 * API_ROWS.channel + API_ROWS.audit,
    );
    expect(usage).toBeGreaterThanOrEqual(counted.written());
    // One audit row, for the main link.
    expect(await auditRows()).toEqual([
      { type: "link_password_set", target: "a.example.net/post", user_id: null },
    ]);
  });

  it("hashes one time when the request needs a second round", async () => {
    const spy = countingHash();
    const held = heldWrites();
    const random: GroupRandom = {
      slug: (() => {
        const s = ["race01", "race02"];
        return () => s.shift() ?? "race03";
      })(),
      groupId: () => 1_000_000 + Math.floor(Math.random() * 1_000_000_000),
    };
    const pending = createLinks(
      held.db,
      a,
      { destination: "https://example.com/r", password: PASSWORD, channels: ["bluesky"] },
      { userId: null, source: "api" },
      { ...options(spy.hash), random },
    );
    await held.atWrite;
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/x", slug: "race01" },
      {
        userId: null,
        source: "api",
      },
    );
    held.release();
    const result = await pending;
    expect(result.links.map((l) => l.link.slug)).toEqual(["race02", "race02-bs"]);
    expect(held.writeBatches()).toBe(2);
    expect(spy.calls()).toBe(1);
  });

  it("does not hash for a request whose links exist, and Add channel copies the password", async () => {
    const spy = countingHash();
    const body = {
      destination: "https://example.com/e",
      external_key: "emdash:1:2",
      password: PASSWORD,
      channels: ["bluesky"],
    };
    await createLinks(env.DB, a, body, { userId: null, source: "emdash" }, options(spy.hash));
    expect(spy.calls()).toBe(1);
    await createLinks(env.DB, a, body, { userId: null, source: "emdash" }, options(spy.hash));
    expect(spy.calls()).toBe(1);
    // A publish again with one more channel: the new channel link copies the main link's hash.
    const more = await createLinks(
      env.DB,
      a,
      { ...body, channels: ["bluesky", "mastodon"] },
      { userId: null, source: "emdash" },
      options(spy.hash),
    );
    expect(spy.calls()).toBe(1);
    const main = await row((more.links[0] as { link: LinkRow }).link.id);
    const ma = await row((more.links[2] as { link: LinkRow }).link.id);
    expect(ma.password_hash).toBe(main.password_hash);
  });
});

describe("bulk create and the link rules", () => {
  it("refuses a password with 400 password_in_bulk and writes nothing", async () => {
    const res = await post(
      {
        links: [
          { destination: "https://example.com/1", slug: "one" },
          { destination: "https://example.com/2", slug: "two", password: PASSWORD },
        ],
      },
      "/links/bulk",
    );
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).not.toContain(PASSWORD);
    const body = JSON.parse(text) as {
      error: { code: string; items: { index: number; code: string; field: string }[] };
    };
    expect(body.error.code).toBe("password_in_bulk");
    expect(body.error.items).toEqual([
      expect.objectContaining({ index: 1, code: "password_in_bulk", field: "password" }),
    ]);
    expect(await linkCount(a.id)).toBe(0);
    // `password: null` is no password.
    const ok = await post(
      { links: [{ destination: "https://example.com/3", slug: "three", password: null }] },
      "/links/bulk",
    );
    expect(ok.status).toBe(201);
  });

  it("takes the other rules, and a request with rules on 100 links fits the counted rows", async () => {
    const counted = countingDb();
    const expires = Date.now() + 24 * HOUR;
    const links = Array.from({ length: 100 }, (_, i) => ({
      destination: `https://example.com/bulk/${i}`,
      slug: `bulk-${i}`,
      external_key: `key:${i}`,
      expires_at: iso(expires),
      max_clicks: 10 + i,
      preview: i % 2 === 0,
      path_passthrough: true,
      targeting: TARGETING,
    }));
    const result = await createBulk(
      counted.db,
      a,
      { links },
      () => ({ userId: null, source: "api" }),
      {
        config: { d1WriteBudget: 1_000_000, maxClicksPerDay: 0 },
      },
    );
    expect(result.items).toHaveLength(100);
    const usage = await env.DB.prepare("SELECT api_rows FROM write_usage").first<number>(
      "api_rows",
    );
    // The row count of bulk create does not change with the rules: no index row for them.
    expect(usage).toBe(API_ROWS.usage + 100 * API_ROWS.link);
    expect(usage).toBeGreaterThanOrEqual(counted.written());
    const r = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM links WHERE domain_id = ? AND max_clicks IS NOT NULL AND targeting IS NOT NULL AND expires_at = ?",
    )
      .bind(a.id, expires)
      .first<number>("n");
    expect(r).toBe(100);
  });
});

describe("the link password never leaves the server", () => {
  let spy: ReturnType<typeof fakeRouteFetch>;
  let fake: ReturnType<typeof receiver>;

  beforeEach(() => {
    fake = receiver();
    spy = fakeRouteFetch(fake);
  });
  afterEach(() => spy.mockRestore());

  it("no response, webhook body, outbox row, or audit row has the password or the hash", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    await makeWebhook(a.id);
    const texts: string[] = [];
    const send = async (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${tok}`);
      if (init.body) headers.set("Content-Type", "application/json");
      const res = await callAndWait(`${A}/api/v1${path}`, { ...init, headers });
      const text = await res.text();
      texts.push(text);
      return JSON.parse(text || "null") as { links?: View[]; link?: View };
    };
    const created = await send("/links", {
      method: "POST",
      body: JSON.stringify({
        destination: "https://example.com/secret",
        slug: "secret",
        password: PASSWORD,
        channels: ["bluesky"],
      }),
    });
    const id = (created.links ?? [])[0]?.id as number;
    expect(id).toBeGreaterThan(0);
    await send(`/links/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ password: "a second long password" }),
    });
    await send(`/links/${id}`, { method: "GET" });
    await send("/links", { method: "GET" });
    await send(`/links/${id}`, { method: "PATCH", body: JSON.stringify({ password: null }) });
    // A wrong one, refused.
    await send(`/links/${id}`, { method: "PATCH", body: JSON.stringify({ password: "pw-short" }) });

    expect(fake.sent.length).toBeGreaterThan(0);
    const outbox = (await deliveryRows()).map((r) => JSON.stringify(r));
    const audit = (await env.DB.prepare("SELECT * FROM auth_events").all()).results.map((r) =>
      JSON.stringify(r),
    );
    expect((await auditRows()).map((r) => r.type)).toEqual([
      "link_password_set",
      "link_password_set",
      "link_password_removed",
    ]);
    const everything = [
      ...texts,
      ...fake.sent.map((s) => `${s.url} ${JSON.stringify(s.headers)} ${s.body}`),
      ...outbox,
      ...audit,
    ];
    for (const text of everything) {
      for (const secret of [
        PASSWORD,
        "a second long password",
        "pw-short",
        "pbkdf2",
        "password_hash",
      ]) {
        expect(text, secret).not.toContain(secret);
      }
    }
    // The bodies say whether a link has a password, and which change was made.
    const bodies = fake.sent.map(
      (s) =>
        JSON.parse(s.body) as {
          type: string;
          data: { links?: { has_password: boolean }[]; changed?: string[] };
        },
    );
    const createdBody = bodies.find((b) => b.type === "links.created");
    expect(createdBody?.data.links?.map((l) => l.has_password)).toEqual([true, true]);
    const updates = bodies.filter((b) => b.type === "links.updated");
    expect(updates.map((b) => b.data.changed)).toEqual([["password"], ["password"]]);
    expect(updates.map((b) => b.data.links?.[0]?.has_password)).toEqual([true, false]);
  });
});

describe("domains and roles", () => {
  it("a token of another domain gets 403 with the new fields and filters (section 17)", async () => {
    const tokB = await token(bId);
    const res = await call(
      A,
      "/links",
      {
        method: "POST",
        body: JSON.stringify({
          destination: "https://example.com/",
          password: PASSWORD,
          max_clicks: 5,
        }),
      },
      tokB,
    );
    expect(res.status).toBe(403);
    expect((await call(A, "/links?state=expired", {}, tokB)).status).toBe(403);
    const [link] = await made(await post({ destination: "https://example.com/" }));
    expect(
      (
        await call(
          A,
          `/links/${(link as View).id}`,
          { method: "PATCH", body: JSON.stringify({ password: PASSWORD }) },
          tokB,
        )
      ).status,
    ).toBe(403);
    expect(await row((link as View).id)).toMatchObject({ password_hash: null });
    expect((await call(B, "/links", {}, tokB)).status).toBe(200);
  });

  it("the admin API takes the rules for an editor, with the user in the audit row", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const res = await api(`/domains/${primary}/links`, {
      cookie: owner.cookie,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      },
      body: {
        destination: "https://example.com/admin",
        slug: "admin-rules",
        password: PASSWORD,
        max_clicks: 3,
        targeting: TARGETING,
      },
    });
    const text = await res.text();
    expect(res.status, text).toBe(201);
    expect(text).not.toContain(PASSWORD);
    const link = (JSON.parse(text) as { link: View }).link;
    expect(link).toMatchObject({ has_password: true, max_clicks: 3, targeting: STORED_TARGETING });
    const audit = await env.DB.prepare(
      "SELECT user_id, ua_summary, target FROM auth_events WHERE type = 'link_password_set'",
    ).first();
    expect(audit).toEqual({
      user_id: owner.userId,
      ua_summary: "Safari on macOS",
      target: `${new URL(PRIMARY).hostname}/admin-rules`,
    });
    const changedRes = await api(`/domains/${primary}/links/${link.id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { password: null, max_clicks: null },
    });
    expect(changedRes.status).toBe(200);
    expect(((await changedRes.json()) as { link: View }).link).toMatchObject({
      has_password: false,
      max_clicks: null,
    });
  });
});

describe("the service without a hash function", () => {
  it("never stores a password without its hash", async () => {
    await expect(
      createLink(
        env.DB,
        a,
        { destination: "https://example.com/", password: PASSWORD },
        { userId: null, source: "api" },
      ),
    ).rejects.toThrow(/hash function/);
    expect(await linkCount(a.id)).toBe(0);
    await expect(
      createLink(
        env.DB,
        a,
        { destination: "https://example.com/", password: "short" },
        { userId: null, source: "api" },
      ),
    ).rejects.toSatisfy((e: unknown) => e instanceof ServiceError && e.code === "invalid_password");
  });
});

describe("the final URL of a link at save (review D3)", () => {
  /** Text whose encoded form is 9 times longer: `中` is `%E4%B8%AD`. */
  const cjk = (n: number) => "中".repeat(n);
  const noBudget: ManyOptions = { config: { d1WriteBudget: 0 } };
  const api = { userId: null, source: "api" } as const;

  async function refused(res: Response, field: string): Promise<void> {
    const e = await error(res);
    expect(e).toMatchObject({ status: 400, code: "final_url_too_long", field });
  }

  it("refuses a link whose own final URL is longer than 8,192 characters, also with CJK UTM values", async () => {
    const big = cjk(200);
    const utm = { source: big, medium: big, campaign: big, term: big, content: big };
    // The premise: the link would never redirect.
    expect(finalUrl("https://example.com/x", "pass", normalizeUtm(utm), "", "")).toBeNull();
    await refused(await post({ destination: "https://example.com/x", slug: "big", utm }), "utm");
    expect(await linkCount(a.id)).toBe(0);
    // The admin API and the YOURLS API use the same service.
    await refused(
      await post({ destination: "https://example.com/x", utm, channels: [] }, "/links"),
      "utm",
    );
    // Values that fit are taken, and the link redirects.
    const fits = cjk(150);
    const ok = { source: fits, medium: fits, campaign: fits, term: fits, content: fits };
    const [link] = await made(
      await post({ destination: "https://example.com/x", slug: "ok", utm: ok }),
    );
    const res = await exports.default.fetch(`${A}/ok`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(link?.slug).toBe("ok");
  });

  it("refuses a link when the final URL of a targeting rule or a variant is too long", async () => {
    const value = cjk(150);
    const utm = { source: value, medium: value, campaign: value, term: value, content: value };
    const long = `https://example.com/${"p".repeat(1_980)}`;
    expect(finalUrl("https://example.com/x", "pass", normalizeUtm(utm), "", "")).not.toBeNull();
    expect(finalUrl(long, "pass", normalizeUtm(utm), "", "")).toBeNull();
    await refused(
      await post({
        destination: "https://example.com/x",
        utm,
        targeting: { rules: [{ id: "r1", countries: ["DE"], destination: long }] },
      }),
      "targeting.rules.0.destination",
    );
    await refused(
      await post({
        destination: "https://example.com/x",
        utm,
        targeting: {
          split: [
            { id: "a", weight: 1, destination: null },
            { id: "b", weight: 1, destination: long },
          ],
        },
      }),
      "targeting.split.1.destination",
    );
    expect(await linkCount(a.id)).toBe(0);
  });

  it("refuses a change of the UTM values, the destination, or the targeting that makes it too long, and changes nothing", async () => {
    const value = cjk(150);
    const utm = { source: value, medium: value, campaign: value, term: value, content: value };
    const [link] = await made(await post({ destination: "https://example.com/x", slug: "c", utm }));
    const id = (link as View).id;
    const before = await row(id);
    const more = { source: cjk(200), campaign: cjk(200), term: cjk(200), content: cjk(200) };
    expect(
      finalUrl("https://example.com/x", "pass", normalizeUtm({ ...utm, ...more }), "", ""),
    ).toBeNull();
    await refused(await patch(id, { utm: more }), "utm");
    await refused(
      await patch(id, { destination: `https://example.com/${"p".repeat(1_980)}` }),
      "utm",
    );
    await refused(
      await patch(id, {
        targeting: {
          rules: [
            {
              id: "r1",
              countries: ["DE"],
              destination: `https://example.com/${"q".repeat(1_980)}`,
            },
          ],
        },
      }),
      "targeting.rules.0.destination",
    );
    expect(await row(id)).toEqual(before);
  });

  it("checks every channel link: on create, on Add channel, and when the group's destination changes", async () => {
    // The channel's utm_source is long: the main link fits, its channel link does not.
    await seedChannels(a.id, [
      { key: "short", source: "s", suffix: "s" },
      { key: "long", source: cjk(200), suffix: "l" },
    ]);
    const value = cjk(180);
    const utm = { source: "x", medium: value, campaign: value, term: value, content: value };
    const dest = "https://example.com/x";
    expect(finalUrl(dest, "pass", normalizeUtm(utm), "", "")).not.toBeNull();
    expect(finalUrl(dest, "pass", normalizeUtm({ ...utm, source: cjk(200) }), "", "")).toBeNull();
    await expect(
      createLinks(
        env.DB,
        a,
        { destination: dest, slug: "g", utm, channels: ["long"] },
        api,
        noBudget,
      ),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof ServiceError && e.code === "final_url_too_long" && e.field === "channels",
    );
    expect(await linkCount(a.id)).toBe(0);
    // Add channel on a main link that exists.
    const made2 = await createLinks(
      env.DB,
      a,
      { destination: dest, slug: "g", utm, channels: ["short"] },
      api,
      noBudget,
    );
    const mainId = (made2.links[0] as { link: LinkRow }).link.id;
    await expect(
      addChannels(env.DB, a, mainId, { channels: ["long"] }, api, noBudget),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ServiceError && e.code === "final_url_too_long",
    );
    expect(await linkCount(a.id)).toBe(2);
    // The channel link "g-s" fits with the destination of today. A longer destination of the
    // group makes the main link's address too long only through the channel link: refused.
    const channel = (made2.links[1] as { link: LinkRow }).link.id;
    await env.DB.prepare("UPDATE links SET utm_source = ? WHERE id = ?")
      .bind(cjk(150), channel)
      .run();
    const longer = `https://example.com/${"p".repeat(900)}`;
    expect(finalUrl(longer, "pass", normalizeUtm(utm), "", "")).not.toBeNull();
    expect(finalUrl(longer, "pass", normalizeUtm({ ...utm, source: cjk(150) }), "", "")).toBeNull();
    const before = await row(mainId);
    await refused(await patch(mainId, { destination: longer }), "destination");
    expect(await row(mainId)).toEqual(before);
    expect((await row(channel)).destination).toBe(dest);
  });

  it("refuses a bulk item whose final URL is too long, and writes nothing", async () => {
    const big = cjk(200);
    const res = await post(
      {
        links: [
          { destination: "https://example.com/1", slug: "one" },
          {
            destination: "https://example.com/2",
            slug: "two",
            utm: { source: big, medium: big, campaign: big, term: big, content: big },
          },
        ],
      },
      "/links/bulk",
    );
    const body = (await res.json()) as {
      error: { code: string; items: { index: number; code: string; field: string }[] };
    };
    expect(res.status).toBe(400);
    expect(body.error.items).toEqual([
      expect.objectContaining({ index: 1, code: "final_url_too_long", field: "utm" }),
    ]);
    expect(await linkCount(a.id)).toBe(0);
  });
});
