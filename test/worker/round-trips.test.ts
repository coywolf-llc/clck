import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { seedChannels } from "./helpers/groups";
import { countedVisit, replicaDb } from "./helpers/replica";
import {
  api,
  type Member,
  memberSession,
  type Owner,
  PRIMARY,
  setupOwner,
} from "./helpers/request";
import { type TripMeter, tripMeter } from "./helpers/trips";

/**
 * The D1 round trips of the requests that the admin and a visitor send most (audit of
 * 2026-12). Each D1 call is one round trip to the database, and a request waits for each trip
 * that it sends after another. So the session and the access to a domain are one batch, the
 * reads of one link are one batch, `/me` reads the primary domain with its other reads, and
 * the root of a domain is one batch. A request here runs through the router with a D1 binding
 * that counts the calls (`tripMeter()`). The public reads run on a session of read replicas
 * (src/db/replica.ts): their calls start with `session:`.
 */

const TWO = "two.example.net";

let owner: Owner;
let viewer: Member;
let stranger: Member;
let primaryId: number;
let twoId: number;
let meter: TripMeter;

interface LinkView {
  id: number;
  slug: string;
  tags: string[];
  has_password: boolean;
}

interface LinkAnswer {
  link: LinkView;
  group: { id: number; links: LinkView[] } | null;
  password_lock: { locked_until: string | null; fails: number; daily_limit: boolean } | null;
}

/** One admin request with the counting database. */
async function admin(
  path: string,
  cookie: string | null = owner.cookie,
): Promise<{ res: Response; trips: number; calls: string[] }> {
  meter.reset();
  const res = await api(path, { ...(cookie ? { cookie } : {}), env: { DB: meter.db } });
  return { res, trips: meter.trips, calls: [...meter.calls] };
}

/** One request of a visitor with the counting database. */
async function visit(
  url: string,
  method = "GET",
): Promise<{ res: Response; trips: number; calls: string[] }> {
  meter.reset();
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(url, { method, redirect: "manual" }),
    { ...env, DB: meter.db } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, trips: meter.trips, calls: [...meter.calls] };
}

async function addTags(domainId: number, linkId: number, tags: string[]): Promise<void> {
  await env.DB.batch(
    tags.map((tag) =>
      env.DB.prepare("INSERT INTO link_tags (domain_id, link_id, tag) VALUES (?, ?, ?)").bind(
        domainId,
        linkId,
        tag,
      ),
    ),
  );
}

/** A link with two channel links, made by the admin route. Returns the links, the main first. */
async function makeGroup(slug: string): Promise<LinkView[]> {
  const res = await api(`/domains/${primaryId}/links`, {
    body: {
      destination: `https://example.com/${slug}`,
      slug,
      tags: ["news"],
      channels: ["bluesky", "mastodon"],
    },
    cookie: owner.cookie,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { links: LinkView[] }).links;
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: TWO });
  viewer = await memberSession("viewer@example.com", { [primaryId]: "viewer" });
  stranger = await memberSession("stranger@example.com", { [twoId]: "editor" });
  await seedChannels(primaryId, [
    { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
    { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
  ]);
  meter = tripMeter();
});

describe("the session and the access to a domain", () => {
  it("are one D1 call, and refuse as before", async () => {
    const id = await seedLink(primaryId, "plain", "https://example.com/plain");
    const paths = [`/domains/${primaryId}/links`, `/domains/${primaryId}/links/${id}`];
    for (const path of paths) {
      // No cookie: 401, and nothing is read.
      const signedOut = await admin(path, null);
      expect(signedOut.res.status).toBe(401);
      expect(signedOut.calls).toEqual([]);
      // A cookie that names no session: 401 from the one call.
      const forged = await admin(path, "__Host-clck_session=not-a-session");
      expect(forged.res.status).toBe(401);
      expect(forged.calls).toEqual([]);
      // A member without a role on the domain: the 404 of a domain that does not exist.
      const noRole = await admin(path, stranger.cookie);
      expect(noRole.res.status).toBe(404);
      expect(noRole.calls).toEqual(["batch(2)"]);
      expect(await noRole.res.json()).toMatchObject({ error: { code: "not_found" } });
    }
    // A domain that does not exist, and an ID that is not a domain ID: 404 for the owner, and
    // 401 without a session.
    for (const domain of ["999999", "abc", "0"]) {
      const missing = await admin(`/domains/${domain}/links`);
      expect(missing.res.status, domain).toBe(404);
      expect(missing.trips, domain).toBe(1);
      expect((await admin(`/domains/${domain}/links`, null)).res.status, domain).toBe(401);
    }
    // An expired session: 401, though its user has a role on the domain.
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?")
      .bind(Date.now() - 1, viewer.userId)
      .run();
    const expired = await admin(`/domains/${primaryId}/links`, viewer.cookie);
    expect(expired.res.status).toBe(401);
    expect(expired.trips).toBe(1);
  });

  it("give the owner every domain and a member only the domains of a role", async () => {
    for (const [cookie, domain, status] of [
      [owner.cookie, primaryId, 200],
      [owner.cookie, twoId, 200],
      [viewer.cookie, primaryId, 200],
      [viewer.cookie, twoId, 404],
      [stranger.cookie, twoId, 200],
      [stranger.cookie, primaryId, 404],
    ] as const) {
      const r = await admin(`/domains/${domain}/links`, cookie);
      expect(r.res.status, `${cookie} ${domain}`).toBe(status);
      expect(r.calls[0]).toBe("batch(2)");
    }
    // The role of the request is the role in D1 now: a viewer cannot write.
    const write = await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/x" },
      cookie: viewer.cookie,
    });
    expect(write.status).toBe(403);
    // The list of the domains reads the session one time.
    const list = await admin("/domains", viewer.cookie);
    expect(list.res.status).toBe(200);
    expect(list.calls.filter((c) => c.includes("FROM sessions"))).toHaveLength(1);
  });
});

describe("the domain itself (`/domains/:id`, no path after the ID)", () => {
  /** One `PATCH` or `DELETE` of a domain with the counting database. */
  async function change(
    method: "PATCH" | "DELETE",
    domain: number | string,
    cookie: string | null,
    body: Record<string, unknown> = {},
  ): Promise<{ res: Response; trips: number; calls: string[] }> {
    meter.reset();
    const res = await api(`/domains/${domain}`, {
      method,
      body,
      ...(cookie ? { cookie } : {}),
      env: { DB: meter.db },
    });
    return { res, trips: meter.trips, calls: [...meter.calls] };
  }

  /** The D1 calls that read a session: the one batch of the session and the access. */
  const authCalls = (calls: string[]) =>
    calls.filter((c) => c === "batch(2)" || c.includes("FROM sessions"));

  it("PATCH: one registration covers it, with one D1 call for the session and the access", async () => {
    // No cookie, and a cookie that names no session: 401, and nothing is read.
    for (const cookie of [null, "__Host-clck_session=not-a-session"]) {
      const signedOut = await change("PATCH", twoId, cookie, { defaultStatus: 302 });
      expect(signedOut.res.status).toBe(401);
      expect(await signedOut.res.json()).toMatchObject({ error: { code: "signed_out" } });
      expect(signedOut.calls).toEqual([]);
    }
    // A member without a role on the domain: the 404 of a domain that does not exist, from
    // the one call.
    const noRole = await change("PATCH", twoId, viewer.cookie, { defaultStatus: 302 });
    expect(noRole.res.status).toBe(404);
    expect(await noRole.res.json()).toMatchObject({ error: { code: "not_found" } });
    expect(noRole.calls).toEqual(["batch(2)"]);
    // A member with a role on the domain passes the access check. The settings are the
    // owner's, so the answer is 403 and not 404, from the one call.
    const member = await change("PATCH", twoId, stranger.cookie, { defaultStatus: 302 });
    expect(member.res.status).toBe(403);
    expect(member.calls).toEqual(["batch(2)"]);
    // A domain that does not exist, and an ID that is not a domain ID.
    for (const domain of ["999999", "abc", "0"]) {
      const missing = await change("PATCH", domain, owner.cookie, { defaultStatus: 302 });
      expect(missing.res.status, domain).toBe(404);
      expect(missing.calls, domain).toHaveLength(1);
      expect((await change("PATCH", domain, null)).res.status, domain).toBe(401);
    }
    expect(
      await env.DB.prepare("SELECT default_status FROM domains WHERE id = ?")
        .bind(twoId)
        .first("default_status"),
    ).toBe(301);
    // The owner: the change is made, and the session is read one time, in the first call.
    const saved = await change("PATCH", twoId, owner.cookie, { defaultStatus: 302 });
    expect(saved.res.status).toBe(200);
    expect(saved.calls[0]).toBe("batch(2)");
    expect(authCalls(saved.calls), saved.calls.join("\n")).toHaveLength(1);
    expect(saved.trips, saved.calls.join("\n")).toBe(2);
    expect(
      await env.DB.prepare("SELECT default_status FROM domains WHERE id = ?")
        .bind(twoId)
        .first("default_status"),
    ).toBe(302);
  });

  it("DELETE: the same cover and the same one call", async () => {
    const confirm = { confirm: TWO };
    for (const cookie of [null, "__Host-clck_session=not-a-session"]) {
      const signedOut = await change("DELETE", twoId, cookie, confirm);
      expect(signedOut.res.status).toBe(401);
      expect(signedOut.calls).toEqual([]);
    }
    const noRole = await change("DELETE", twoId, viewer.cookie, confirm);
    expect(noRole.res.status).toBe(404);
    expect(noRole.calls).toEqual(["batch(2)"]);
    const member = await change("DELETE", twoId, stranger.cookie, confirm);
    expect(member.res.status).toBe(403);
    expect(member.calls).toEqual(["batch(2)"]);
    expect(await env.DB.prepare("SELECT id FROM domains WHERE id = ?").bind(twoId).first()).toEqual(
      { id: twoId },
    );
    // The owner, with a wrong confirmation: past the session, the access, the owner check,
    // and the fresh session, with one call. Nothing is removed.
    const wrong = await change("DELETE", twoId, owner.cookie, { confirm: "not-the-host" });
    expect(wrong.res.status).toBe(400);
    expect(await wrong.res.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    expect(wrong.calls).toEqual(["batch(2)"]);
    // The owner removes the domain: the session is read one time, in the first call.
    const removed = await change("DELETE", twoId, owner.cookie, confirm);
    expect(removed.res.status).toBe(204);
    expect(removed.calls[0]).toBe("batch(2)");
    expect(authCalls(removed.calls), removed.calls.join("\n")).toHaveLength(1);
    expect(await env.DB.prepare("SELECT id FROM domains WHERE id = ?").bind(twoId).first()).toBe(
      null,
    );
  });
});

describe("round trips of the admin requests", () => {
  it("the links list: 3 (was 4)", async () => {
    await seedLink(primaryId, "plain", "https://example.com/plain");
    await makeGroup("post");
    const list = await admin(`/domains/${primaryId}/links`);
    expect(list.res.status).toBe(200);
    expect(((await list.res.json()) as { links: unknown[] }).links.length).toBeGreaterThan(0);
    expect(list.trips, list.calls.join("\n")).toBe(3);
    const withStats = await admin(`/domains/${primaryId}/links?stats=1`, viewer.cookie);
    expect(withStats.res.status).toBe(200);
    expect(withStats.trips, withStats.calls.join("\n")).toBe(3);
  });

  it("one link: 2, with its tags, its lock, and its group (was 4 to 7)", async () => {
    const plainId = await seedLink(primaryId, "plain", "https://example.com/plain");
    await addTags(primaryId, plainId, ["b", "a"]);
    const plain = await admin(`/domains/${primaryId}/links/${plainId}`);
    expect(plain.res.status).toBe(200);
    expect(plain.calls, plain.calls.join("\n")).toEqual(["batch(2)", "batch(5)"]);
    const plainBody = (await plain.res.json()) as LinkAnswer;
    expect(plainBody.link).toMatchObject({ id: plainId, slug: "plain", tags: ["a", "b"] });
    expect(plainBody.group).toBeNull();
    expect(plainBody.password_lock).toBeNull();

    // A link with a password and a lock.
    const lockedId = await seedLink(primaryId, "locked", "https://example.com/locked", {
      password_hash: "not-a-real-hash",
    });
    await env.DB.prepare(
      "UPDATE links SET password_fails = 5, password_locked_until = ? WHERE domain_id = ? AND id = ?",
    )
      .bind(Date.now() + 600_000, primaryId, lockedId)
      .run();
    const locked = await admin(`/domains/${primaryId}/links/${lockedId}`, viewer.cookie);
    expect(locked.trips, locked.calls.join("\n")).toBe(2);
    const lockedBody = (await locked.res.json()) as LinkAnswer;
    expect(lockedBody.link.has_password).toBe(true);
    expect(lockedBody.password_lock).toMatchObject({ fails: 5, daily_limit: false });
    expect(lockedBody.password_lock?.locked_until).not.toBeNull();
    expect(JSON.stringify(lockedBody)).not.toContain("not-a-real-hash");

    // A link in a group: the links of the group, the main link first, each with its tags.
    const group = await makeGroup("post");
    const channel = group[1] as LinkView;
    await addTags(primaryId, channel.id, ["only-here"]);
    // A link of the group that is deleted is left out.
    const gone = group[2] as LinkView;
    await env.DB.prepare("UPDATE links SET deleted_at = ? WHERE domain_id = ? AND id = ?")
      .bind(Date.now(), primaryId, gone.id)
      .run();
    const grouped = await admin(`/domains/${primaryId}/links/${channel.id}`);
    expect(grouped.trips, grouped.calls.join("\n")).toBe(2);
    const groupedBody = (await grouped.res.json()) as LinkAnswer;
    expect(groupedBody.link.id).toBe(channel.id);
    expect(groupedBody.link.tags).toEqual(["news", "only-here"]);
    expect(groupedBody.group?.links.map((l) => [l.id, l.tags])).toEqual([
      [(group[0] as LinkView).id, ["news"]],
      [channel.id, ["news", "only-here"]],
    ]);

    // A link that does not exist, a deleted link, and a link of another domain: 404.
    const otherId = await seedLink(twoId, "other", "https://example.com/other");
    for (const id of [999_999, gone.id, otherId, "abc"]) {
      const missing = await admin(`/domains/${primaryId}/links/${id}`);
      expect(missing.res.status, String(id)).toBe(404);
      expect(missing.trips, String(id)).toBeLessThanOrEqual(2);
    }
  });

  it("the stats of a link: 3 (was 5, and 6 for a link with a password)", async () => {
    const id = await seedLink(primaryId, "locked", "https://example.com/locked", {
      password_hash: "not-a-real-hash",
    });
    for (const query of ["", "?range=24h"]) {
      const stats = await admin(`/domains/${primaryId}/links/${id}/stats${query}`);
      expect(stats.res.status, query).toBe(200);
      expect(stats.trips, `${query}\n${stats.calls.join("\n")}`).toBe(3);
      const body = (await stats.res.json()) as LinkAnswer;
      expect(body.link.id).toBe(id);
      expect(body.password_lock).toEqual({ locked_until: null, fails: 0, daily_limit: false });
    }
    const group = await makeGroup("post");
    const grouped = await admin(`/domains/${primaryId}/links/${(group[1] as LinkView).id}/stats`);
    expect(grouped.res.status).toBe(200);
    expect(grouped.trips, grouped.calls.join("\n")).toBe(3);
  });

  it("/me: 2 (was 3), and it still makes the primary domain row again", async () => {
    for (const cookie of [owner.cookie, viewer.cookie]) {
      const me = await admin("/me", cookie);
      expect(me.res.status).toBe(200);
      expect(me.trips, me.calls.join("\n")).toBe(2);
      // No write while the primary domain row is there.
      expect(me.calls.some((c) => c.startsWith("batch"))).toBe(false);
    }
    const body = (await (await admin("/me")).res.json()) as {
      primaryDomain: string;
      domains: { hostname: string; isPrimary: boolean; role: string }[];
    };
    expect(body.domains.map((d) => [d.hostname, d.isPrimary, d.role])).toEqual([
      [new URL(PRIMARY).hostname, true, "owner"],
      [TWO, false, "owner"],
    ]);
    expect((await admin("/me", null)).res.status).toBe(401);

    // Another domain is primary in D1 (PRIMARY_DOMAIN changed): the row is made primary
    // again, and the answer has the domains after that write.
    await env.DB.batch([
      env.DB.prepare("UPDATE domains SET is_primary = 0 WHERE id = ?").bind(primaryId),
      env.DB.prepare("UPDATE domains SET is_primary = 1 WHERE id = ?").bind(twoId),
    ]);
    const moved = await admin("/me");
    expect(moved.calls.filter((c) => c.startsWith("batch"))).toEqual(["batch(2)"]);
    const after = (await moved.res.json()) as typeof body;
    expect(after.domains.map((d) => [d.hostname, d.isPrimary])).toEqual([
      [new URL(PRIMARY).hostname, true],
      [TWO, false],
    ]);
    // The row is missing: it is made.
    await env.DB.prepare("DELETE FROM user_domains WHERE domain_id = ?").bind(primaryId).run();
    await env.DB.prepare("DELETE FROM channels WHERE domain_id = ?").bind(primaryId).run();
    await env.DB.prepare("DELETE FROM domains WHERE id = ?").bind(primaryId).run();
    const made = (await (await admin("/me")).res.json()) as typeof body;
    expect(made.domains.map((d) => [d.hostname, d.isPrimary])).toEqual([
      [new URL(PRIMARY).hostname, true],
      [TWO, false],
    ]);
    expect((await admin("/me")).trips).toBe(2);
  });
});

describe("round trips of the root of a domain", () => {
  async function publish(): Promise<void> {
    const linkId = await seedLink(twoId, "news", "https://example.com/news");
    const saved = await api(`/domains/${twoId}/bio`, {
      method: "PUT",
      body: {
        title: "Two",
        intro: "Hello",
        published: true,
        items: [
          { label: "Our news", link_id: linkId },
          { label: "A site", url: "https://example.org/" },
        ],
      },
      cookie: owner.cookie,
    });
    expect(saved.status).toBe(200);
  }

  const setRoot = (body: Record<string, unknown>) =>
    api(`/domains/${twoId}`, { method: "PATCH", body, cookie: owner.cookie });

  it("the link-in-bio page: 1 (was 2), for GET and HEAD", async () => {
    await publish();
    expect((await setRoot({ rootMode: "bio" })).status).toBe(200);
    for (const method of ["GET", "HEAD"]) {
      const page = await visit(`https://${TWO}/`, method);
      expect(page.res.status).toBe(200);
      expect(page.calls, method).toEqual(["session:batch(2)"]);
      expect(page.res.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(page.res.headers.get("Content-Type")).toContain("text/html");
    }
    const html = await (await visit(`https://${TWO}/`)).res.text();
    expect(html).toContain("Our news");
    expect(html).toContain('href="/news"');
    expect(html).toContain('href="https://example.org/"');
  });

  it("uses the page only for the root mode bio, and keeps the other modes", async () => {
    await publish();
    // The default: not found, though the domain has a published page.
    const notFound = await visit(`https://${TWO}/`);
    expect(notFound.res.status).toBe(404);
    expect(notFound.calls[0]).toBe("session:batch(2)");
    expect(await notFound.res.text()).not.toContain("Our news");

    expect(
      (await setRoot({ rootMode: "redirect", rootUrl: "https://example.com/", rootStatus: 301 }))
        .status,
    ).toBe(200);
    const redirected = await visit(`https://${TWO}/`);
    expect(redirected.res.status).toBe(301);
    expect(redirected.res.headers.get("Location")).toBe("https://example.com/");
    expect(redirected.res.headers.get("Cache-Control")).toBeNull();
    expect(redirected.calls).toEqual(["session:batch(2)"]);

    // The root mode bio with a page that is not published (a row written past the app): 404.
    expect((await setRoot({ rootMode: "bio" })).status).toBe(200);
    await env.DB.prepare("UPDATE bio_pages SET published = 0 WHERE domain_id = ?")
      .bind(twoId)
      .run();
    const unpublished = await visit(`https://${TWO}/`);
    expect(unpublished.res.status).toBe(404);
    expect(await unpublished.res.text()).not.toContain("Our news");

    // An unknown host: the plain 404 from the one call. Another method: 405 for a known
    // domain, and the plain 404 for an unknown host.
    const unknown = await visit("https://unknown.example.org/");
    expect(unknown.res.status).toBe(404);
    expect(unknown.calls).toEqual(["session:batch(2)"]);
    const post = await visit(`https://${TWO}/`, "POST");
    expect(post.res.status).toBe(405);
    expect(post.res.headers.get("Allow")).toBe("GET, HEAD");
    expect((await visit("https://unknown.example.org/", "POST")).res.status).toBe(404);
  });

  it("never shows the page of another domain", async () => {
    await publish();
    expect((await setRoot({ rootMode: "bio" })).status).toBe(200);
    // The primary domain has the root mode bio and no page (a row written past the app).
    await env.DB.prepare("UPDATE domains SET root_mode = 'bio' WHERE id = ?").bind(primaryId).run();
    const primary = await visit(`${PRIMARY}/`);
    expect(primary.res.status).toBe(404);
    expect(await primary.res.text()).not.toContain("Our news");
  });
});

describe("round trips of the public reads (read replicas)", () => {
  const LOOKUP = "SELECT d.id AS d_id";
  const at = (calls: string[]) =>
    calls.map((c) =>
      c.startsWith(`session:${LOOKUP}`)
        ? "session:lookup"
        : c.startsWith(LOOKUP)
          ? "lookup"
          : c.startsWith("session:SELECT slug FROM")
            ? "session:suggestions"
            : c,
    );

  async function seedPublic(): Promise<void> {
    await seedLink(twoId, "plain", "https://example.com/plain");
    await seedLink(twoId, "ruled", "https://example.com/ruled", {
      expires_at: Date.now() + 3_600_000,
    });
  }

  it("with a replica: a plain link 1, a link with a rule 2, a miss 2 and its suggestions 1, a root 1, and an unknown host 2", async () => {
    await seedPublic();
    const replica = replicaDb();
    const counted = tripMeter(replica.db);
    const go = async (url: string) => {
      const v = await countedVisit(counted, url, { now: Date.now() });
      return { status: v.res.status, trips: v.trips, calls: at(v.calls) };
    };
    expect(await go(`https://${TWO}/plain`)).toEqual({
      status: 301,
      trips: 1,
      calls: ["session:lookup"],
    });
    expect(await go(`https://${TWO}/ruled`)).toEqual({
      status: 301,
      trips: 2,
      calls: ["session:lookup", "lookup"],
    });
    // A miss: the lookup on the replica and again on the primary, then the suggestions of the
    // 404 page on the session. A slug of fewer than 3 characters has no suggestions.
    expect(await go(`https://${TWO}/plaim`)).toEqual({
      status: 404,
      trips: 3,
      calls: ["session:lookup", "lookup", "session:suggestions"],
    });
    expect(await go(`https://${TWO}/pl`)).toEqual({
      status: 404,
      trips: 2,
      calls: ["session:lookup", "lookup"],
    });
    expect(await go(`https://${TWO}/`)).toEqual({
      status: 404,
      trips: 1,
      calls: ["session:batch(2)"],
    });
    expect(await go("https://unknown.example.org/")).toEqual({
      status: 404,
      trips: 2,
      calls: ["session:batch(2)", "batch(2)"],
    });
  });

  it("without replicas (the primary answers the session): 1 for each, and the suggestions", async () => {
    await seedPublic();
    const go = async (url: string) => {
      const v = await countedVisit(meter, url, { now: Date.now() });
      return { status: v.res.status, trips: v.trips, calls: at(v.calls) };
    };
    for (const slug of ["plain", "ruled"]) {
      expect(await go(`https://${TWO}/${slug}`), slug).toEqual({
        status: 301,
        trips: 1,
        calls: ["session:lookup"],
      });
    }
    expect(await go(`https://${TWO}/plaim`)).toEqual({
      status: 404,
      trips: 2,
      calls: ["session:lookup", "session:suggestions"],
    });
    expect(await go("https://unknown.example.org/")).toEqual({
      status: 404,
      trips: 1,
      calls: ["session:batch(2)"],
    });
  });
});
