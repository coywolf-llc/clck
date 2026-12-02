import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayStart } from "../../shared/day";
import { checkTargeting } from "../../shared/targeting";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import { ADMIN_RESERVE_ROWS, attemptRowsPerDay } from "../../src/budget";
import { type ChecksRuntime, runChecks } from "../../src/cron/checks";
import type { AppEnv } from "../../src/env";
import { PAGE_CSP } from "../../src/http/security-headers";
import { outboundRuntime, SAFE_BROWSING_USER_AGENT } from "../../src/outbound/fetch";
import { SAFE_BROWSING_URL } from "../../src/safety/safe-browsing";
import { ADVISORY_URL, THREAT_LEARN_MORE } from "../../src/safety/service";
import { WORKERS_CLIENT_IP } from "../../src/webhooks/deliver";
import {
  answerFor,
  CANARY,
  cacheField,
  type Listed,
  MALWARE,
  prefixesOf,
  SOCIAL_ENGINEERING,
} from "../fixtures/safe-browsing";
import {
  CHROME_UA,
  fixedSource,
  isolate,
  openLink,
  storedClicks,
  wrapDb,
  writeUsage,
} from "./helpers/clicks";
import { resetDb, seedDomain, seedLink, TABLES } from "./helpers/db";
import {
  type FakeAnswer,
  fakeServices,
  noRequests,
  type OutboundCall,
} from "./helpers/fake-services";
import { seedChannels } from "./helpers/groups";
import { api, memberSession, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * Safe Browsing (docs/plan-phase-4.md, section 3, "Safe Browsing", Task 9, Q114 to Q117): the
 * check before a write, the warning page and the "not checked yet" page of the redirect, and the
 * Safe Browsing step of the checks run. Every request goes to a fake of Google with a made-up
 * list: no test sends a request to the network.
 */

const KEY = "AIzaTest-key_0123456789abcdefghijklmnopq";
const WITH_KEY = { SAFE_BROWSING_API_KEY: KEY } as Partial<AppEnv>;
const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
const HOST = "links.example.com";
const EVIL = "https://evil.example/landing";
const GOOD = "https://good.example/page";
const HOUR = 60 * 60_000;
const PERSON = { "User-Agent": CHROME_UA };
/** The made-up list of Google: `evil.example/` is malware. */
const LIST: Listed[] = [{ expression: "evil.example/", threat: MALWARE }];

let domainId: number;
let calls: OutboundCall[];
/** The answer of the fake of Google. Tests replace it. */
let reply: (call: OutboundCall) => FakeAnswer | Promise<FakeAnswer>;

/** The answer of Google for the prefixes of a request, with a list. */
async function google(call: OutboundCall, listed: Listed[] = LIST): Promise<FakeAnswer> {
  const body = await answerFor(prefixesOf(call.url), listed);
  return new Response(body, { headers: { "Content-Type": "application/x-protobuf" } });
}

interface SafetyRow {
  id: number;
  destination: string;
  safety_status: string | null;
  safety_checked_at: number | null;
  safety_threat: string | null;
  safety_valid_until: number | null;
}

async function safety(id: number): Promise<SafetyRow> {
  return (await env.DB.prepare(
    `SELECT id, destination, safety_status, safety_checked_at, safety_threat, safety_valid_until
     FROM links WHERE id = ?`,
  )
    .bind(id)
    .first<SafetyRow>()) as SafetyRow;
}

async function linkCount(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first<number>("n")) ?? 0;
}

/** Sets the stored result. `validUntil`: until when a match may be shown (migration 0015). */
async function setSafety(
  id: number,
  status: string | null,
  checkedAt: number | null,
  threat: string | null = null,
  validUntil: number | null = null,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE links SET safety_status = ?, safety_checked_at = ?, safety_threat = ?,
       safety_valid_until = ? WHERE id = ?`,
  )
    .bind(status, checkedAt, threat, validUntil, id)
    .run();
}

function targeting(value: unknown): string {
  const t = checkTargeting(value);
  if (!t.ok || t.json === null) throw new Error("bad targeting");
  return t.json;
}

beforeEach(async () => {
  await resetDb();
  reply = (call) => google(call);
  const fake = fakeServices((call) => reply(call));
  calls = fake.calls;
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A request of the REST API or the YOURLS API, with the key set (or other vars). */
async function call(url: string, init: RequestInit, vars: Record<string, unknown> = WITH_KEY) {
  return handleRequest(
    new Request(url, { redirect: "manual", ...init }),
    { ...env, ...vars } as AppEnv,
    createExecutionContext(),
  );
}

async function token(id: number): Promise<string> {
  return (
    await createApiToken(env.DB, id, {
      name: "t",
      scopes: ["links:read", "links:write"],
      expiresAt: null,
      createdBy: null,
    })
  ).token;
}

function rest(tok: string, path: string, method: string, body?: unknown) {
  return {
    url: `${PRIMARY}/api/v1${path}`,
    init: {
      method,
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit,
  };
}

describe("the check before a write (Q115)", () => {
  let owner: Owner;

  beforeEach(async () => {
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
  });

  const create = (body: Record<string, unknown>, vars: Partial<AppEnv> = WITH_KEY) =>
    api(`/domains/${domainId}/links`, { cookie: owner.cookie, body, env: vars });

  it("sends only hash prefixes, with the key in X-Goog-Api-Key: never the URL, a host, or an IP address", async () => {
    const destination = "https://secret-host.example/private/path?token=abc123";
    const before = Date.now();
    const res = await api(`/domains/${domainId}/links`, {
      cookie: owner.cookie,
      body: { destination, slug: "secret" },
      env: WITH_KEY,
      headers: {
        "CF-Connecting-IP": "203.0.113.9",
        "X-Forwarded-For": "198.51.100.7",
        "X-Real-IP": "192.0.2.44",
        Referer: `${PRIMARY}/admin/links/new`,
      },
    });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    const link = (JSON.parse(text) as { link: { id: number; safety: unknown } }).link;
    expect(link.safety).toMatchObject({ status: "ok", threat: null });
    expect(calls).toHaveLength(1);
    const sent = calls[0] as OutboundCall;
    expect(sent.method).toBe("GET");
    expect(sent.hasBody).toBe(false);
    expect(sent.redirect).toBe("manual");
    const url = new URL(sent.url);
    expect(`${url.origin}${url.pathname}`).toBe(SAFE_BROWSING_URL);
    expect([...new Set(url.searchParams.keys())]).toEqual(["hashPrefixes"]);
    const prefixes = url.searchParams.getAll("hashPrefixes");
    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes.length).toBeLessThanOrEqual(30);
    for (const p of prefixes) expect(p).toMatch(/^[A-Za-z0-9_-]{6}$/);
    for (const part of ["secret-host", "private", "path", "token", "abc123", KEY, "key="]) {
      expect(sent.url).not.toContain(part);
    }
    // Only the fixed headers, the key in its header, and the Workers address.
    expect(sent.headers).toEqual({
      "user-agent": SAFE_BROWSING_USER_AGENT,
      accept: "application/x-protobuf, application/json;q=0.5",
      "x-goog-api-key": KEY,
      "x-real-ip": WORKERS_CLIENT_IP,
    });
    const headerText = JSON.stringify(sent.headers);
    for (const part of ["203.0.113.9", "198.51.100.7", "192.0.2.44", "secret-host", "admin"]) {
      expect(headerText).not.toContain(part);
    }
    const row = await safety(link.id);
    expect(row.safety_status).toBe("ok");
    expect(row.safety_checked_at).toBeGreaterThanOrEqual(before);
    expect(row.safety_threat).toBeNull();
  });

  it("refuses a create with 422 when the destination matches, for the owner too, and writes nothing", async () => {
    const res = await create({ destination: EVIL, slug: "evil" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: { code: string; field: string; threat: string; message: string };
    };
    expect(body.error).toMatchObject({
      code: "unsafe_destination",
      field: "destination",
      threat: "MALWARE",
    });
    expect(body.error.message).toBe(
      "This destination may be unsafe (suspected malware). Advisory provided by Google.",
    );
    expect(body.error.message).not.toMatch(/\bis unsafe\b/);
    expect(await linkCount()).toBe(0);
    // An editor gets the same answer: no role can override it.
    const editor = await memberSession("editor@example.com", { [domainId]: "editor" });
    const plain = await api(`/domains/${domainId}/links`, {
      cookie: editor.cookie,
      body: { destination: EVIL, slug: "evil" },
      env: WITH_KEY,
    });
    expect(plain.status).toBe(422);
    expect(await linkCount()).toBe(0);
  });

  it("refuses a create when only the destination of a rule or of a variant matches, with its field", async () => {
    const rule = await create({
      destination: GOOD,
      slug: "rule",
      targeting: { rules: [{ id: "de", countries: ["DE"], destination: EVIL }] },
    });
    expect(rule.status).toBe(422);
    expect(((await rule.json()) as { error: { field: string } }).error.field).toBe(
      "targeting.rules.0.destination",
    );
    const variant = await create({
      destination: GOOD,
      slug: "variant",
      targeting: {
        split: [
          { id: "a", weight: 50, destination: null },
          { id: "b", weight: 50, destination: "https://www.evil.example/b?x=1" },
        ],
      },
    });
    expect(variant.status).toBe(422);
    const error = ((await variant.json()) as { error: { field: string; message: string } }).error;
    expect(error.field).toBe("targeting.split.1.destination");
    expect(error.message).toMatch(/^The destination of this A\/B variant may be unsafe/);
    expect(await linkCount()).toBe(0);
  });

  it("refuses a change of the destination and of the targeting, in the admin and the REST API", async () => {
    const made = (await (await create({ destination: GOOD, slug: "change" })).json()) as {
      link: { id: number };
    };
    const id = made.link.id;
    const before = await safety(id);
    const patch = (body: unknown) =>
      api(`/domains/${domainId}/links/${id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body,
        env: WITH_KEY,
      });
    expect((await patch({ destination: EVIL })).status).toBe(422);
    const variant = await patch({
      targeting: {
        split: [
          { id: "a", weight: 1, destination: null },
          { id: "b", weight: 1, destination: EVIL },
        ],
      },
    });
    expect(variant.status).toBe(422);
    const tok = await token(domainId);
    const r = rest(tok, `/links/${id}`, "PATCH", { destination: `${EVIL}?again=1` });
    expect((await call(r.url, r.init)).status).toBe(422);
    // Nothing changed: the destination, the targeting, and the result.
    const after = await safety(id);
    expect(after).toEqual(before);
    expect(
      await env.DB.prepare("SELECT targeting FROM links WHERE id = ?").bind(id).first("targeting"),
    ).toBeNull();
    // A change of another field sends no request.
    const sent = calls.length;
    expect((await patch({ title: "New title", destination: GOOD })).status).toBe(200);
    expect(calls.length).toBe(sent);
    // A good new destination is checked and gets ok with the time of the change.
    const other = "https://other.example/x";
    expect((await patch({ destination: other })).status).toBe(200);
    expect(calls.length).toBe(sent + 1);
    expect(await safety(id)).toMatchObject({ destination: other, safety_status: "ok" });
  });

  it("checks POST /links with channels, and YOURLS shorturl, before the write", async () => {
    await seedChannels(domainId, [{ key: "x", suffix: "x", source: "twitter" }]);
    const tok = await token(domainId);
    const many = rest(tok, "/links", "POST", { destination: EVIL, channels: ["x"] });
    const res = await call(many.url, many.init);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { threat: string } }).error.threat).toBe("MALWARE");
    const one = rest(tok, "/links", "POST", { destination: EVIL });
    expect((await call(one.url, one.init)).status).toBe(422);
    const yourls = await call(
      `${PRIMARY}/yourls-api.php?${new URLSearchParams({
        action: "shorturl",
        url: EVIL,
        signature: tok,
        format: "json",
      })}`,
      {},
    );
    const answer = (await yourls.json()) as { status: string; message: string };
    expect(answer.status).toBe("fail");
    expect(answer.message).toMatch(/may be unsafe \(suspected malware\)/);
    expect(await linkCount()).toBe(0);

    // A good destination: the main link and its channel link get the same result, and "Add
    // channel" copies it without a request.
    const good = rest(tok, "/links", "POST", { destination: GOOD, channels: ["x"] });
    const made = await call(good.url, good.init);
    expect(made.status).toBe(201);
    const rows = (
      await env.DB.prepare("SELECT safety_status, safety_checked_at FROM links ORDER BY id").all()
    ).results;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ safety_status: "ok" });
    expect(rows[1]).toEqual(rows[0]);
    await seedChannels(domainId, [{ key: "y", suffix: "y", source: "mastodon" }]);
    const mainId = (await env.DB.prepare("SELECT id FROM links WHERE channel IS NULL").first(
      "id",
    )) as number;
    // A flagged main link: the copy has the same threat and the same validity of the match.
    await setSafety(mainId, "flagged", 5, "MALWARE", 9);
    const sent = calls.length;
    const add = await api(`/domains/${domainId}/links/${mainId}/channels`, {
      cookie: owner.cookie,
      body: { channels: ["y"] },
      env: WITH_KEY,
    });
    expect(add.status).toBe(201);
    expect(calls.length).toBe(sent);
    expect(
      await env.DB.prepare(
        `SELECT safety_status, safety_checked_at, safety_threat, safety_valid_until
         FROM links WHERE channel = 'y'`,
      ).first(),
    ).toEqual({
      safety_status: "flagged",
      safety_checked_at: 5,
      safety_threat: "MALWARE",
      safety_valid_until: 9,
    });
  });

  it("does not block when the check fails: the link is pending, with the time", async () => {
    const answers: FakeAnswer[] = [
      new Response("unavailable", { status: 503 }),
      "timeout",
      "network",
      new Response("refused", { status: 403 }),
      new Response("slow down", { status: 429 }),
      new Response(Uint8Array.from([0x0a, 0x20, 0x01])),
    ];
    for (const [i, answer] of answers.entries()) {
      reply = () => answer;
      const before = Date.now();
      const res = await create({ destination: `https://f${i}.example/`, slug: `f${i}` });
      expect(res.status).toBe(201);
      const id = ((await res.json()) as { link: { id: number; safety: { status: string } } }).link;
      expect(id.safety.status).toBe("pending");
      const row = await safety(id.id);
      expect(row.safety_status).toBe("pending");
      expect(row.safety_checked_at).toBeGreaterThanOrEqual(before);
    }
  });

  it("refuses a change of a flagged link with 503 when the check fails, and writes nothing (review S3)", async () => {
    const id = await seedLink(domainId, "bad", EVIL);
    const now = Date.now();
    await setSafety(id, "flagged", now - HOUR, "MALWARE", now + HOUR);
    const before = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
    const history = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM destination_history").first<number>("n");
    const historyBefore = await history();
    reply = () => new Response("unavailable", { status: 503 });
    const changes: Record<string, unknown>[] = [
      { targeting: { rules: [{ id: "r1", countries: ["ZZ"], destination: GOOD }] } },
      { destination: GOOD },
    ];
    for (const body of changes) {
      const res = await api(`/domains/${domainId}/links/${id}`, {
        method: "PATCH",
        cookie: owner.cookie,
        body,
        env: WITH_KEY,
      });
      expect(res.status, JSON.stringify(body)).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "safety_unavailable",
      );
    }
    // The REST API too.
    const tok = await token(domainId);
    const r = rest(tok, `/links/${id}`, "PATCH", { destination: GOOD });
    const viaRest = await call(r.url, r.init);
    expect(viaRest.status).toBe(503);
    // Nothing was written: the link is still flagged, and the visitor still gets the warning.
    expect(await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first()).toEqual(
      before,
    );
    expect(await history()).toBe(historyBefore);
    const open = await call(`${PRIMARY}/bad`, { headers: PERSON });
    expect(open.status).toBe(200);
    expect(open.headers.get("Location")).toBeNull();
    expect(await open.text()).toContain("This link may be unsafe");
    // A change that needs no check (the title) is not refused.
    const title = await api(`/domains/${domainId}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { title: "Renamed" },
      env: WITH_KEY,
    });
    expect(title.status).toBe(200);
    // When Google answers again with no match, the change goes through and the flag ends.
    reply = (c) => google(c, []);
    const fixed = await api(`/domains/${domainId}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: GOOD },
      env: WITH_KEY,
    });
    expect(fixed.status).toBe(200);
    expect(await safety(id)).toMatchObject({ destination: GOOD, safety_status: "ok" });
  });

  it("refuses a destination change of a group with a flagged link when the check fails (review S3)", async () => {
    await seedChannels(domainId, [{ key: "a", suffix: "a", source: "one" }]);
    const made = await create({ destination: GOOD, slug: "grp", channels: ["a"] });
    expect(made.status).toBe(201);
    const links = (await made.json()) as { links: { id: number; channel: string | null }[] };
    const main = links.links.find((l) => l.channel === null)?.id as number;
    const channel = links.links.find((l) => l.channel === "a")?.id as number;
    // The channel link was flagged by its own targeting in the checks run.
    const now = Date.now();
    await setSafety(channel, "flagged", now - HOUR, "MALWARE", now + HOUR);
    reply = () => "timeout";
    const res = await api(`/domains/${domainId}/links/${main}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: "https://next.example/" },
      env: WITH_KEY,
    });
    expect(res.status).toBe(503);
    expect(await safety(main)).toMatchObject({ destination: GOOD, safety_status: "ok" });
    expect(await safety(channel)).toMatchObject({ destination: GOOD, safety_status: "flagged" });
  });

  it("refuses the change in the batch when the link was flagged after the read (review S3)", async () => {
    const id = await seedLink(domainId, "race", GOOD);
    await setSafety(id, "ok", Date.now() - HOUR);
    // Google fails, and the checks run flags the link while the request waits for it.
    reply = async () => {
      const now = Date.now();
      await setSafety(id, "flagged", now, "MALWARE", now + HOUR);
      return new Response("unavailable", { status: 503 });
    };
    const res = await api(`/domains/${domainId}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: "https://next.example/" },
      env: WITH_KEY,
    });
    expect(res.status).toBe(503);
    expect(await safety(id)).toMatchObject({ destination: GOOD, safety_status: "flagged" });
  });

  it("sends no request without a key: new and changed links have no result", async () => {
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const res = await create({ destination: EVIL, slug: "nokey" }, {});
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { link: { id: number } }).link.id;
    expect(await safety(id)).toMatchObject({ safety_status: null, safety_checked_at: null });
    // A result of an earlier check is cleared by a destination change without a key: it was
    // made for another destination.
    await setSafety(id, "flagged", 5, "MALWARE");
    const patched = await api(`/domains/${domainId}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: GOOD },
      env: {},
    });
    expect(patched.status).toBe(200);
    expect(await safety(id)).toMatchObject({
      safety_status: null,
      safety_checked_at: null,
      safety_threat: null,
    });
  });

  it("gives a destination change of a group the result for links with the same targeting, and pending to the others", async () => {
    await seedChannels(domainId, [
      { key: "a", suffix: "a", source: "one" },
      { key: "b", suffix: "b", source: "two" },
    ]);
    const made = await create({ destination: GOOD, slug: "grp", channels: ["a", "b"] });
    expect(made.status).toBe(201);
    const links = (await made.json()) as { links: { id: number; channel: string | null }[] };
    const main = links.links.find((l) => l.channel === null)?.id as number;
    const a = links.links.find((l) => l.channel === "a")?.id as number;
    const b = links.links.find((l) => l.channel === "b")?.id as number;
    // Channel link b has its own targeting: this check of the main link does not cover it.
    await env.DB.prepare("UPDATE links SET targeting = ? WHERE id = ?")
      .bind(
        targeting({
          split: [
            { id: "y", weight: 1, destination: null },
            { id: "z", weight: 1, destination: "https://z.example/" },
          ],
        }),
        b,
      )
      .run();
    const next = "https://next.example/";
    const before = Date.now();
    const res = await api(`/domains/${domainId}/links/${main}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: next },
      env: WITH_KEY,
    });
    expect(res.status).toBe(200);
    for (const id of [main, a]) {
      const row = await safety(id);
      expect(row).toMatchObject({ destination: next, safety_status: "ok" });
      expect(row.safety_checked_at).toBeGreaterThanOrEqual(before);
    }
    expect(await safety(b)).toMatchObject({ destination: next, safety_status: "pending" });
  });

  it("bulk create checks in the request with the Paid plan values: one match refuses it all", async () => {
    const tok = await token(domainId);
    const items = [
      { destination: GOOD, slug: "b1" },
      { destination: `${EVIL}?id=2`, slug: "b2" },
      { destination: "https://fine.example/", slug: "b3" },
    ];
    const bad = rest(tok, "/links/bulk", "POST", { links: items });
    const res = await call(bad.url, bad.init, { ...WITH_KEY, ...PAID });
    expect(res.status).toBe(422);
    const error = ((await res.json()) as { error: { code: string; items: unknown[] } }).error;
    expect(error.code).toBe("unsafe_destination");
    expect(error.items).toEqual([
      expect.objectContaining({
        index: 1,
        status: 422,
        field: "destination",
        code: "unsafe_destination",
        threat: "MALWARE",
      }),
    ]);
    expect(await linkCount()).toBe(0);
    // Without the bad item: one request for all prefixes, and every link is ok.
    const sent = calls.length;
    const good = rest(tok, "/links/bulk", "POST", { links: [items[0], items[2]] });
    expect((await call(good.url, good.init, { ...WITH_KEY, ...PAID })).status).toBe(201);
    expect(calls.length).toBe(sent + 1);
    const statuses = (
      await env.DB.prepare("SELECT DISTINCT safety_status AS s FROM links").all<{ s: string }>()
    ).results;
    expect(statuses).toEqual([{ s: "ok" }]);
  });

  it("bulk create with the Free plan values sends no request and writes pending links", async () => {
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const tok = await token(domainId);
    const req = rest(tok, "/links/bulk", "POST", {
      links: [
        { destination: EVIL, slug: "f1" },
        { destination: GOOD, slug: "f2" },
      ],
    });
    const before = Date.now();
    expect((await call(req.url, req.init)).status).toBe(201);
    const rows = (
      await env.DB.prepare("SELECT safety_status, safety_checked_at FROM links").all<{
        safety_status: string;
        safety_checked_at: number;
      }>()
    ).results;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.safety_status).toBe("pending");
      expect(r.safety_checked_at).toBeGreaterThanOrEqual(before);
    }
    // Without a key, bulk links have no result.
    const nokey = rest(tok, "/links/bulk", "POST", { links: [{ destination: GOOD, slug: "f3" }] });
    expect((await call(nokey.url, nokey.init, {})).status).toBe(201);
    expect(
      await env.DB.prepare("SELECT safety_status FROM links WHERE slug = 'f3'").first(
        "safety_status",
      ),
    ).toBeNull();
  });

  it("shows the result in the APIs, with the flagged count and filters, and never the key", async () => {
    const res = await create({ destination: GOOD, slug: "shown" });
    const id = ((await res.json()) as { link: { id: number } }).link.id;
    const flaggedId = await seedLink(domainId, "flag", "https://flag.example/");
    await setSafety(flaggedId, "flagged", Date.now(), "SOCIAL_ENGINEERING");
    const pendingId = await seedLink(domainId, "pend", "https://pend.example/");
    await setSafety(pendingId, "pending", Date.now());
    const list = (await (
      await api(`/domains/${domainId}/links`, { cookie: owner.cookie, env: WITH_KEY })
    ).json()) as {
      flagged: number;
      flagged_valid: number;
      links: { slug: string; safety: unknown }[];
    };
    expect(list.flagged).toBe(1);
    // The flag has no validity of Google's answer, so the admin shows no advisory for it
    // (follow-up 1). With one that has not ended, it counts.
    expect(list.flagged_valid).toBe(0);
    await setSafety(flaggedId, "flagged", Date.now(), "SOCIAL_ENGINEERING", Date.now() - 1);
    const ended = (await (
      await api(`/domains/${domainId}/links`, { cookie: owner.cookie })
    ).json()) as { flagged: number; flagged_valid: number };
    expect(ended).toMatchObject({ flagged: 1, flagged_valid: 0 });
    await setSafety(flaggedId, "flagged", Date.now(), "SOCIAL_ENGINEERING", Date.now() + HOUR);
    const valid = (await (
      await api(`/domains/${domainId}/links?stats=1`, { cookie: owner.cookie })
    ).json()) as { flagged: number; flagged_valid: number };
    expect(valid).toMatchObject({ flagged: 1, flagged_valid: 1 });
    await setSafety(flaggedId, "flagged", Date.now(), "SOCIAL_ENGINEERING");
    expect(list.links.find((l) => l.slug === "flag")?.safety).toMatchObject({
      status: "flagged",
      threat: "SOCIAL_ENGINEERING",
    });
    const only = (await (
      await api(`/domains/${domainId}/links?safety=flagged`, { cookie: owner.cookie })
    ).json()) as { links: { slug: string }[] };
    expect(only.links.map((l) => l.slug)).toEqual(["flag"]);
    const pending = (await (
      await api(`/domains/${domainId}/links?safety=pending`, { cookie: owner.cookie })
    ).json()) as { links: { slug: string }[] };
    expect(pending.links.map((l) => l.slug)).toEqual(["pend"]);
    expect(
      (await api(`/domains/${domainId}/links?safety=clean`, { cookie: owner.cookie })).status,
    ).toBe(400);
    const tok = await token(domainId);
    const r = rest(tok, "/links?safety=flagged", "GET");
    const restList = (await (await call(r.url, r.init)).json()) as { links: { id: number }[] };
    expect(restList.links.map((l) => l.id)).toEqual([flaggedId]);
    const one = rest(tok, `/links/${id}`, "GET");
    const view = (await (await call(one.url, one.init)).json()) as { link: { safety: unknown } };
    expect(view.link.safety).toMatchObject({ status: "ok", threat: null });
    // /me says whether a key is set, never the key.
    const me = await (await api("/me", { cookie: owner.cookie, env: WITH_KEY })).text();
    expect(JSON.parse(me)).toMatchObject({ safeBrowsing: true });
    expect(me).not.toContain(KEY);
    expect(await (await api("/me", { cookie: owner.cookie })).json()).toMatchObject({
      safeBrowsing: false,
    });
    // No stored row has the key.
    for (const table of TABLES) {
      const rows = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(rows.results)).not.toContain(KEY);
    }
  });

  it("queues the Safe Browsing check with Check on the next run, and keeps the time of a pending link", async () => {
    const okId = await seedLink(domainId, "okq", "https://okq.example/");
    await setSafety(okId, "ok", 1_000);
    const pendingId = await seedLink(domainId, "pq", "https://pq.example/");
    await setSafety(pendingId, "pending", 2_000);
    const queue = (id: number, vars: Partial<AppEnv>) =>
      api(`/domains/${domainId}/links/${id}/check`, {
        cookie: owner.cookie,
        body: { destination: id === okId ? "https://okq.example/" : "https://pq.example/" },
        env: vars,
      });
    // With the key and LINK_HEALTH=off, only Safe Browsing is queued.
    const res = await queue(okId, { ...WITH_KEY, LINK_HEALTH: "off" } as Partial<AppEnv>);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queued: true, health: false, safety: true });
    expect(await safety(okId)).toMatchObject({ safety_status: "ok", safety_checked_at: null });
    expect((await queue(pendingId, WITH_KEY)).status).toBe(200);
    expect(await safety(pendingId)).toMatchObject({
      safety_status: "pending",
      safety_checked_at: 2_000,
    });
    // No request is sent: the check waits for the run.
    expect(calls).toEqual([]);
    // Both off: 409.
    const off = await queue(okId, { LINK_HEALTH: "off" } as Partial<AppEnv>);
    expect(off.status).toBe(409);
  });
});

describe("the redirect (Q116)", () => {
  const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
  const SHORT = `https://${HOST}`;

  beforeEach(async () => {
    domainId = await seedDomain({ hostname: HOST, is_primary: 1 });
  });

  function open(path: string, vars: Record<string, unknown> = WITH_KEY, method = "GET") {
    return openLink(`${SHORT}${path}`, {
      method,
      headers: PERSON,
      env: vars,
      recorder: isolate(fixedSource({ now: NOW })),
    });
  }

  it("gives a flagged link the warning page with Google's line, no Location, and records the click", async () => {
    const id = await seedLink(domainId, "bad", 'https://bad.example/a?b=<c>&d="e"', {
      utm_source: "news",
    });
    await setSafety(id, "flagged", NOW - HOUR, "MALWARE", NOW + 60_000);
    const res = await open("/bad");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain('<h1 class="warning">This link may be unsafe</h1>');
    expect(html).toContain("Google Safe Browsing lists the destination as suspected malware.");
    expect(html).toContain(
      `<a href="${ADVISORY_URL}" rel="noopener noreferrer">Advisory provided by Google</a>`,
    );
    expect(html).toContain(
      `<a href="${THREAT_LEARN_MORE.MALWARE}" rel="noopener noreferrer">Learn more about malware</a>`,
    );
    expect(html).toContain(">Continue anyway</a>");
    // The final URL with its UTM values, escaped, as text and as the one link.
    const shown = "https://bad.example/a?b=%3Cc%3E&amp;d=%22e%22&amp;utm_source=news";
    expect(html).toContain(`<p class="url" translate="no">${shown}</p>`);
    expect(html).toContain(`href="${shown}">Continue anyway</a>`);
    expect(html).not.toContain("<c>");
    expect(html).not.toMatch(/<script/i);
    expect(await storedClicks()).toHaveLength(1);
    // A HEAD gets the page headers and records no click.
    expect((await open("/bad", WITH_KEY, "HEAD")).status).toBe(200);
    expect(await storedClicks()).toHaveLength(1);
  });

  it("gives the warning when only a rule's destination was flagged, whatever destination is chosen", async () => {
    const id = await seedLink(domainId, "rule", GOOD, {
      targeting: targeting({ rules: [{ id: "de", countries: ["DE"], destination: EVIL }] }),
    });
    await setSafety(id, "flagged", NOW, "SOCIAL_ENGINEERING", NOW + 60_000);
    const res = await open("/rule");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("suspected phishing (social engineering)");
  });

  it("gives a flagged link the neutral page with no word of Google once Google's answer is no longer valid", async () => {
    const id = await seedLink(domainId, "late", EVIL, { utm_source: "news" });
    // The answer was valid until one millisecond ago (Google's rule for warnings).
    await setSafety(id, "flagged", NOW - HOUR, "MALWARE", NOW - 1);
    const res = await open("/late");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("<h1>This short link goes to</h1>");
    expect(html).toContain("This link was not checked recently.");
    const shown = `${EVIL}?utm_source=news`;
    expect(html).toContain(`<a class="button" href="${shown}">Continue</a>`);
    for (const word of ["Google", "Safe Browsing", "malware", "unsafe", "Advisory"]) {
      expect(html).not.toContain(word);
    }
    expect(html).not.toContain('class="warning"');
    // A flag without a validity (written before migration 0015) gets the same page.
    await setSafety(id, "flagged", NOW - HOUR, "MALWARE", null);
    expect(await (await open("/late")).text()).toContain("This link was not checked recently.");
    // Both views record the click.
    expect(await storedClicks()).toHaveLength(2);
    // With a validity that has not ended, the warning again.
    await setSafety(id, "flagged", NOW - HOUR, "MALWARE", NOW + 1);
    expect(await (await open("/late")).text()).toContain("This link may be unsafe");
  });

  it("redirects a pending link of 23 hours, and gives one of 25 hours the not-checked page", async () => {
    const young = await seedLink(domainId, "young", GOOD);
    await setSafety(young, "pending", NOW - 23 * HOUR);
    const r1 = await open("/young");
    expect(r1.status).toBe(301);
    expect(r1.headers.get("Location")).toBe(GOOD);
    const old = await seedLink(domainId, "old", GOOD);
    await setSafety(old, "pending", NOW - 25 * HOUR);
    const r2 = await open("/old");
    expect(r2.status).toBe(200);
    expect(r2.headers.get("Location")).toBeNull();
    expect(r2.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    const html = await r2.text();
    expect(html).toContain("This link was not checked yet.");
    expect(html).toContain(`<a class="button" href="${GOOD}">Continue</a>`);
    expect((await storedClicks()).map((c) => c.link_id)).toEqual([young, old]);
  });

  it("redirects the same links without a key, and an imported link (NULL) with one", async () => {
    const flagged = await seedLink(domainId, "f", GOOD);
    await setSafety(flagged, "flagged", NOW, "MALWARE");
    const old = await seedLink(domainId, "o", GOOD);
    await setSafety(old, "pending", NOW - 25 * HOUR);
    for (const path of ["/f", "/o"]) expect((await open(path, {})).status).toBe(301);
    await seedLink(domainId, "imported", GOOD);
    expect((await open("/imported")).status).toBe(301);
  });

  it("needs one query, and the warning page does not wait for the click write (spec section 17)", async () => {
    const id = await seedLink(domainId, "wait", EVIL);
    await setSafety(id, "flagged", NOW, "MALWARE", NOW + 60_000);
    let openGate = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let waiting = 0;
    let lookups = 0;
    const db = wrapDb(env.DB, {
      beforeRun: (_sql, index) => {
        if (index === 0) {
          lookups += 1;
          return undefined;
        }
        waiting += 1;
        return gate;
      },
      beforeBatch: async () => {
        waiting += 1;
        await gate;
      },
    });
    const ctx = createExecutionContext();
    const pending = handleRequest(
      new Request(`${SHORT}/wait`, { headers: PERSON }),
      { ...env, ...WITH_KEY, DB: db } as AppEnv,
      ctx,
      isolate(fixedSource({ now: NOW })),
    );
    try {
      const first = await Promise.race([
        pending,
        new Promise((r) => setTimeout(() => r("no response"), 1000)),
      ]);
      expect(first).toBeInstanceOf(Response);
      expect((first as Response).status).toBe(200);
      expect(lookups).toBe(1);
      expect(waiting).toBeGreaterThan(0);
      expect(await storedClicks()).toHaveLength(0);
    } finally {
      openGate();
    }
    await waitOnExecutionContext(ctx);
    expect(await storedClicks()).toHaveLength(1);
  });
});

describe("the Safe Browsing step of the checks run (Q116)", () => {
  const T = 20_423;
  const AT = dayStart(T) + (6 * 60 + 47) * 60_000;
  const DAY = 24 * HOUR;

  beforeEach(async () => {
    domainId = await seedDomain({ hostname: HOST, is_primary: 1 });
  });

  async function run(
    o: {
      vars?: Record<string, unknown>;
      limits?: ChecksRuntime["limits"];
      clock?: () => number;
    } = {},
  ) {
    const fake = fakeServices((c) => reply(c));
    const rt: ChecksRuntime = {
      clock: o.clock ?? (() => AT),
      outbound: fake.runtime,
      ...(o.limits ? { limits: o.limits } : {}),
    };
    const result = await runChecks(
      { ...env, ...WITH_KEY, LINK_HEALTH: "off", ...o.vars } as AppEnv,
      rt,
    );
    return { result, calls: fake.calls };
  }

  const share = (full: number) => ({ safety: { full, min: 1, step: 1 } });

  it("is off without a key: no request", async () => {
    await seedLink(domainId, "x", EVIL);
    const { result, calls: sent } = await run({ vars: { SAFE_BROWSING_API_KEY: "" } });
    expect(result.steps.safety).toBe("off");
    expect(sent).toEqual([]);
  });

  it("takes flagged links first, then pending links, then links without a check, then the oldest check", async () => {
    // Each destination is one hash: a host of two labels and the path /.
    const a = await seedLink(domainId, "a", "https://a.example/");
    await setSafety(a, "ok", AT - 100 * DAY);
    const b = await seedLink(domainId, "b", "https://b.example/");
    const c = await seedLink(domainId, "c", "https://c.example/");
    await setSafety(c, "pending", AT - HOUR);
    const d = await seedLink(domainId, "d", "https://d.example/");
    await setSafety(d, "ok", AT - 10 * DAY);
    const e = await seedLink(domainId, "e", "https://e.example/");
    await setSafety(e, "flagged", AT - 50 * DAY, "MALWARE");
    const { result, calls: sent } = await run({ limits: share(3) });
    expect(result.steps.safety).toBe("ok");
    expect(sent).toHaveLength(1);
    expect(prefixesOf((sent[0] as OutboundCall).url)).toHaveLength(3);
    expect(result.counts).toMatchObject({ safety_hashes: 3, safety_checked: 3, requests: 1 });
    // The flagged link first (Google no longer lists it), then the pending one, then the one
    // without a check.
    expect(await safety(e)).toMatchObject({ safety_status: "ok", safety_threat: null });
    for (const id of [e, c, b]) {
      expect(await safety(id)).toMatchObject({ safety_status: "ok", safety_checked_at: AT });
    }
    expect((await safety(a)).safety_checked_at).toBe(AT - 100 * DAY);
    expect((await safety(d)).safety_checked_at).toBe(AT - 10 * DAY);
    // The next run goes on with the oldest: a, then d.
    const next = await run({ limits: share(2) });
    expect(next.result.counts.safety_checked).toBe(2);
    expect((await safety(a)).safety_checked_at).toBe(AT);
    expect((await safety(d)).safety_checked_at).toBe(AT);
  });

  it("stops at its hashes: a link whose hashes do not fit waits, and so do the links after it", async () => {
    const one = await seedLink(domainId, "one", "https://one.example/");
    // 4 hashes: two hosts (x.y.example and y.example) and two paths (/p and /).
    const big = await seedLink(domainId, "big", "https://x.y.example/p");
    const small = await seedLink(domainId, "small", "https://small.example/");
    const { result } = await run({ limits: share(3) });
    expect(result.steps.safety).toBe("ok");
    expect(result.counts.safety_hashes).toBe(1);
    expect((await safety(one)).safety_status).toBe("ok");
    expect((await safety(big)).safety_status).toBeNull();
    expect((await safety(small)).safety_status).toBeNull();
  });

  // 4 hashes: two hosts (x.y.example and y.example) and two paths (/p and /).
  const BIG = "https://x.y.example/p";
  const BIG_2 = "https://v.w.example/p";

  it("checks the first link of a run alone when its hashes do not fit the share, so it blocks no link (review K1)", async () => {
    const big = await seedLink(domainId, "big", BIG);
    const small = await seedLink(domainId, "small", "https://small.example/");
    const first = await run({ limits: share(3) });
    expect(first.result.steps.safety).toBe("ok");
    expect(first.result.counts).toMatchObject({ safety_hashes: 4, safety_checked: 1 });
    expect((await safety(big)).safety_status).toBe("ok");
    expect((await safety(small)).safety_status).toBeNull();
    // The next run goes on behind it.
    const second = await run({ limits: share(3) });
    expect(second.result.counts).toMatchObject({ safety_hashes: 1, safety_checked: 1 });
    expect((await safety(small)).safety_status).toBe("ok");
  });

  it("checks a link that did not fit as the first link of the next run (review K1)", async () => {
    const one = await seedLink(domainId, "one", "https://one.example/");
    const big = await seedLink(domainId, "big", BIG);
    const small = await seedLink(domainId, "small", "https://small.example/");
    await run({ limits: share(3) });
    expect((await safety(one)).safety_status).toBe("ok");
    expect((await safety(big)).safety_status).toBeNull();
    const { result } = await run({ limits: share(3) });
    expect(result.steps.safety).toBe("ok");
    expect((await safety(big)).safety_status).toBe("ok");
    expect((await safety(small)).safety_status).toBeNull();
    await run({ limits: share(3) });
    expect((await safety(small)).safety_status).toBe("ok");
  });

  it("checks no link past the share after a run that was ended, so such a link cannot end every run (review K1)", async () => {
    const big = await seedLink(domainId, "big", BIG);
    const small = await seedLink(domainId, "small", "https://small.example/");
    // The last run has a start and no end: Cloudflare ended it. This run has half of the share.
    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (0, 'checks_status', ?)",
    )
      .bind(JSON.stringify({ started_at: AT - DAY, health_share: 20, safety_share: 4 }))
      .run();
    const limits = { safety: { full: 4, min: 1, step: 1 } };
    const held = await run({ limits });
    expect(held.result.shares?.safety).toBe(2);
    // The link (4 hashes) is left out, with a code, and the link behind it is checked.
    expect(held.result.steps.safety).toBe("share");
    expect(held.result.counts).toMatchObject({ safety_hashes: 1, safety_checked: 1 });
    expect((await safety(big)).safety_status).toBeNull();
    expect((await safety(small)).safety_status).toBe("ok");
    // Runs that end raise the share again. With the full share, the link is checked.
    const third = await run({ limits, clock: () => AT + DAY });
    expect(third.result.shares?.safety).toBe(3);
    expect(third.result.steps.safety).toBe("share");
    const full = await run({ limits, clock: () => AT + 2 * DAY });
    expect(full.result.shares?.safety).toBe(4);
    expect(full.result.steps.safety).toBe("ok");
    expect((await safety(big)).safety_status).toBe("ok");
  });

  it("never checks a link with more hashes than a link may have, says too_large, and checks the links behind it (review K1)", async () => {
    const big = await seedLink(domainId, "big", BIG);
    const small = await seedLink(domainId, "small", "https://small.example/");
    const { result, calls: sent } = await run({ limits: { ...share(40), safetyLinkMax: 3 } });
    expect(result.steps.safety).toBe("too_large");
    expect(result.counts).toMatchObject({ safety_hashes: 1, safety_checked: 1 });
    expect(sent).toHaveLength(1);
    expect((await safety(big)).safety_status).toBeNull();
    expect((await safety(small)).safety_status).toBe("ok");
    // Alone, it is still not `ok`: no request, and the code.
    await env.DB.prepare("UPDATE links SET deleted_at = 1 WHERE id = ?").bind(small).run();
    const alone = await run({ limits: { ...share(40), safetyLinkMax: 3 } });
    expect(alone.result.steps.safety).toBe("too_large");
    expect(alone.calls).toEqual([]);
  });

  it("gives flagged links at most half of the share, the oldest check first (review K1)", async () => {
    const flaggedIds: number[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await seedLink(domainId, `f${i}`, `https://f${i}.example/`);
      await setSafety(id, "flagged", AT - (10 - i) * DAY, "MALWARE");
      flaggedIds.push(id);
    }
    const others: number[] = [];
    for (let i = 0; i < 3; i++) {
      others.push(await seedLink(domainId, `o${i}`, `https://o${i}.example/`));
    }
    // A read of 4 links: without the two lists, the 5 flagged links would fill it.
    const { result } = await run({ limits: { ...share(4), safetyPage: 4 } });
    expect(result.steps.safety).toBe("ok");
    expect(result.counts).toMatchObject({ safety_hashes: 4, safety_checked: 4 });
    const checked = async (ids: number[]) =>
      (await Promise.all(ids.map((id) => safety(id)))).map((r) => r.safety_checked_at === AT);
    expect(await checked(flaggedIds)).toEqual([true, true, false, false, false]);
    expect(await checked(others)).toEqual([true, true, false]);
  });

  it("checks a first flagged link that needs more than half of the share, and the other links keep their half (review K1)", async () => {
    const big = await seedLink(domainId, "big", BIG);
    await setSafety(big, "flagged", AT - DAY, "MALWARE");
    const f2 = await seedLink(domainId, "f2", "https://f2.example/");
    await setSafety(f2, "flagged", AT - HOUR, "MALWARE");
    const others: number[] = [];
    for (let i = 0; i < 3; i++) {
      others.push(await seedLink(domainId, `o${i}`, `https://o${i}.example/`));
    }
    const { result } = await run({ limits: share(4) });
    expect(result.steps.safety).toBe("ok");
    // The flagged link (4 hashes, counted as the half), and 2 other links. The second flagged
    // link waits: the half is used.
    expect(result.counts).toMatchObject({ safety_hashes: 6, safety_checked: 3 });
    expect((await safety(big)).safety_checked_at).toBe(AT);
    expect((await safety(f2)).safety_checked_at).toBe(AT - HOUR);
    expect((await safety(others[0] as number)).safety_status).toBe("ok");
    expect((await safety(others[1] as number)).safety_status).toBe("ok");
    expect((await safety(others[2] as number)).safety_status).toBeNull();
  });

  it("checks one link past the share in a run, the older check first, so a flagged link never starves another (review K1)", async () => {
    const bigFlagged = await seedLink(domainId, "bf", BIG);
    await setSafety(bigFlagged, "flagged", AT - DAY, "MALWARE");
    const bigOther = await seedLink(domainId, "bo", BIG_2);
    const small = await seedLink(domainId, "small", "https://small.example/");
    // Run 1: the other link has no check, so it is the older one. It uses up the share.
    const first = await run({ limits: share(2) });
    expect(first.result.steps.safety).toBe("ok");
    expect(first.result.counts).toMatchObject({ safety_hashes: 4, safety_checked: 1 });
    expect((await safety(bigOther)).safety_checked_at).toBe(AT);
    expect((await safety(bigFlagged)).safety_checked_at).toBe(AT - DAY);
    // Run 2: now the flagged link, and the small link with the half that is left.
    const second = await run({ limits: share(2), clock: () => AT + DAY });
    expect(second.result.counts).toMatchObject({ safety_hashes: 5, safety_checked: 2 });
    expect((await safety(bigFlagged)).safety_checked_at).toBe(AT + DAY);
    expect((await safety(small)).safety_checked_at).toBe(AT + DAY);
  });

  it("flags a link by its destination or by a variant, and clears a flag that Google no longer lists", async () => {
    const own = await seedLink(domainId, "own", EVIL);
    const variant = await seedLink(domainId, "variant", GOOD, {
      targeting: targeting({
        split: [
          { id: "a", weight: 1, destination: null },
          { id: "b", weight: 1, destination: "https://cdn.evil.example/x" },
        ],
      }),
    });
    const cleared = await seedLink(domainId, "cleared", "https://cleared.example/");
    await setSafety(cleared, "flagged", AT - DAY, "MALWARE");
    // A canary entry does not count.
    reply = (c) =>
      google(c, [
        ...LIST,
        { expression: "good.example/", threat: SOCIAL_ENGINEERING, attributes: [CANARY] },
      ]);
    const { result } = await run();
    expect(result.steps.safety).toBe("ok");
    // A match is valid for the cache duration of the answer (300 seconds here) after the check.
    expect(await safety(own)).toMatchObject({
      safety_status: "flagged",
      safety_threat: "MALWARE",
      safety_valid_until: AT + 300_000,
    });
    expect(await safety(variant)).toMatchObject({
      safety_status: "flagged",
      safety_threat: "MALWARE",
      safety_valid_until: AT + 300_000,
    });
    expect(await safety(cleared)).toMatchObject({
      safety_status: "ok",
      safety_threat: null,
      safety_valid_until: null,
    });
    // 1 flagged at the start, 2 new, 1 cleared.
    expect(result.counts).toMatchObject({ links_flagged: 2, flagged_total: 2, safety_checked: 3 });
    const status = JSON.parse(
      (await env.DB.prepare(
        "SELECT value FROM settings WHERE domain_id = 0 AND key = 'checks_status'",
      ).first<string>("value")) as string,
    );
    expect(status.steps.safety).toBe("ok");
    expect(status.counts).toMatchObject({ links_flagged: 2, flagged_total: 2 });
  });

  it("stores the validity of a match from the answer's cache duration, and none without one", async () => {
    const own = await seedLink(domainId, "own", EVIL);
    let cache = cacheField(90, 500_000_000);
    reply = async (c) =>
      new Response(await answerFor(prefixesOf(c.url), LIST, cache), {
        headers: { "Content-Type": "application/x-protobuf" },
      });
    // The time before the request is the start of the validity: the clock moves on after it.
    let time = AT;
    await run({
      clock: () => {
        const t = time;
        time += 1_000;
        return t;
      },
    });
    const row = await safety(own);
    expect(row.safety_status).toBe("flagged");
    expect((row.safety_valid_until ?? 0) - 90_500).toBeLessThan(row.safety_checked_at ?? 0);
    expect(row.safety_valid_until).toBeGreaterThanOrEqual(AT + 90_500);
    // An answer without a cache duration: the match is stored, and never valid as a warning.
    cache = [];
    await setSafety(own, null, null);
    await run();
    expect(await safety(own)).toMatchObject({ safety_status: "flagged", safety_valid_until: AT });
    const res = await openLink(`https://${HOST}/own`, {
      headers: PERSON,
      env: WITH_KEY,
      recorder: isolate(fixedSource({ now: AT + 1 })),
    });
    expect(await res.text()).toContain("This link was not checked recently.");
  });

  it("gives no result to a link whose destination or targeting changed during the check", async () => {
    const moved = await seedLink(domainId, "moved", EVIL);
    const retargeted = await seedLink(domainId, "retarget", "https://t.example/");
    reply = async (c) => {
      await env.DB.batch([
        env.DB.prepare("UPDATE links SET destination = ? WHERE id = ?").bind(GOOD, moved),
        env.DB.prepare("UPDATE links SET targeting = ? WHERE id = ?").bind(
          targeting({
            split: [
              { id: "p", weight: 1, destination: null },
              { id: "q", weight: 1, destination: EVIL },
            ],
          }),
          retargeted,
        ),
      ]);
      return google(c);
    };
    const { result } = await run();
    expect(result.steps.safety).toBe("ok");
    expect(result.counts.safety_checked).toBe(0);
    expect(await safety(moved)).toMatchObject({ destination: GOOD, safety_status: null });
    expect((await safety(retargeted)).safety_status).toBeNull();
  });

  it("has a code for each failure of the service, and the links keep their results", async () => {
    const id = await seedLink(domainId, "keep", EVIL);
    await setSafety(id, "pending", AT - 2 * DAY);
    const cases: [FakeAnswer, string][] = [
      [new Response("bad key", { status: 400 }), "auth"],
      [new Response("denied", { status: 403 }), "auth"],
      [new Response("slow", { status: 429 }), "rate"],
      [new Response("down", { status: 500 }), "error"],
      [new Response(Uint8Array.from([0x0a, 0x7f])), "error"],
      ["timeout", "error"],
      ["network", "error"],
      ["limit", "limit"],
    ];
    for (const [answer, code] of cases) {
      reply = () => answer;
      const { result } = await run();
      expect(result.steps.safety, String(code)).toBe(code);
      expect(await safety(id)).toMatchObject({
        safety_status: "pending",
        safety_checked_at: AT - 2 * DAY,
      });
      // The link is still pending for more than 24 hours: the owner sees the count.
      expect(result.counts).toMatchObject({ pending_old: 1, pending_old_more: 0 });
    }
    // A key that cannot be sent in a header is never sent.
    const { result, calls: sent } = await run({ vars: { SAFE_BROWSING_API_KEY: "bad keyé" } });
    expect(result.steps.safety).toBe("auth");
    expect(sent).toEqual([]);
    // Nothing was sent, so it is no request of the run (follow-up 3).
    expect(result.counts).toMatchObject({ requests: 0, refused: 1 });
  });

  it("counts pending links older than 24 hours that the run did not reach", async () => {
    for (let i = 0; i < 3; i++) {
      const id = await seedLink(domainId, `p${i}`, `https://p${i}.example/`);
      await setSafety(id, "pending", AT - (30 + i) * HOUR);
    }
    const young = await seedLink(domainId, "young", "https://young.example/");
    await setSafety(young, "pending", AT - HOUR);
    const { result } = await run({ limits: share(1) });
    expect(result.counts).toMatchObject({ safety_checked: 1, pending_old: 2, pending_old_more: 0 });
    // A page of the list that ends with an old pending link: there may be more.
    const more = await run({ limits: { ...share(1), safetyPage: 1 } });
    expect(more.result.counts).toMatchObject({ pending_old: 0, pending_old_more: 1 });
  });

  it("stops at the write budget, and counts its rows in cron_rows", async () => {
    for (let i = 0; i < 20; i++) await seedLink(domainId, `w${i}`, `https://w${i}.example/`);
    const budget = 6_000;
    // The password checks of the day used their share (review S1): no room is kept for them.
    await env.DB.prepare(
      "INSERT INTO write_usage (day, click_rows, api_rows, attempt_rows) VALUES (?, 1, ?, ?)",
    )
      .bind(T, budget - ADMIN_RESERVE_ROWS - 1 - 12, attemptRowsPerDay({ d1WriteBudget: budget }))
      .run();
    const { result } = await run({
      vars: { D1_WRITE_BUDGET: String(budget), MAX_CLICKS_PER_DAY: "1" },
      limits: { ...share(20), safetyPage: 20 },
    });
    expect(result.steps.safety).toBe("budget");
    expect(result.counts.safety_checked).toBeGreaterThan(0);
    expect(result.counts.safety_checked).toBeLessThan(20);
    const usage = await writeUsage(T);
    expect(usage?.cron_rows ?? 0).toBeGreaterThanOrEqual(result.written);
  });

  it("with the Paid plan values reads more pages while time is left, and starts no request after 10 minutes", async () => {
    for (let i = 0; i < 5; i++) await seedLink(domainId, `q${i}`, `https://q${i}.example/`);
    const { result, calls: sent } = await run({
      vars: PAID,
      limits: { safetyPage: 2 },
    });
    expect(result.steps.safety).toBe("ok");
    expect(result.counts.safety_checked).toBe(5);
    expect(sent).toHaveLength(3);
    // A clock that jumps past the window after the first request.
    await env.DB.prepare("UPDATE links SET safety_checked_at = NULL, safety_status = NULL").run();
    let time = AT;
    reply = (c) => {
      time = AT + 10 * 60_000 + 1;
      return google(c);
    };
    const late = await run({ vars: PAID, limits: { safetyPage: 2 }, clock: () => time });
    expect(late.result.steps.safety).toBe("late");
    expect(late.calls).toHaveLength(1);
    expect(late.result.counts.safety_checked).toBe(2);
  });
});
