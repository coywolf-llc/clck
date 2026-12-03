import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

let owner: Owner;
let primaryId: number;
let otherId: number;

async function addDomain(hostname: string): Promise<number> {
  const res = await api("/domains", { body: { hostname }, cookie: owner.cookie });
  expect(res.status).toBe(201);
  return ((await res.json()) as { domain: { id: number } }).domain.id;
}

describe("admin API", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    otherId = await addDomain("Two.Example.NET");
  });

  it("needs a session", async () => {
    expect((await api("/domains")).status).toBe(401);
    expect((await api(`/domains/${primaryId}/links`)).status).toBe(401);
    expect(
      (await api(`/domains/${primaryId}/links`, { body: { destination: "https://example.com/" } }))
        .status,
    ).toBe(401);
  });

  it("adds a domain by hostname, in lowercase, one time", async () => {
    const list = (await (await api("/domains", { cookie: owner.cookie })).json()) as {
      domains: { hostname: string }[];
    };
    expect(list.domains.map((d) => d.hostname)).toEqual(["links.example.com", "two.example.net"]);
    const again = await api("/domains", {
      body: { hostname: "two.example.net" },
      cookie: owner.cookie,
    });
    expect(again.status).toBe(409);
    for (const bad of ["", "not a host", "localhost", "-bad.example", "a..b"]) {
      expect(
        (await api("/domains", { body: { hostname: bad }, cookie: owner.cookie })).status,
      ).toBe(400);
    }
  });

  it("checks domain settings", async () => {
    const noUrl = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "redirect" },
      cookie: owner.cookie,
    });
    expect(noUrl.status).toBe(400);
    const badUrl = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "redirect", rootUrl: "javascript:x" },
      cookie: owner.cookie,
    });
    expect(badUrl.status).toBe(400);
    // A user name or a password before the host: refused, as for the destination of a link.
    // The browser would show `bank.example` and go to `evil.example`.
    for (const rootUrl of [
      "https://bank.example@evil.example/",
      "https://user:pass@evil.example/path",
      "http://:secret@evil.example/",
    ]) {
      const userInfo = await api(`/domains/${otherId}`, {
        method: "PATCH",
        body: { rootMode: "redirect", rootUrl },
        cookie: owner.cookie,
      });
      expect(userInfo.status, rootUrl).toBe(400);
      expect(await userInfo.json()).toMatchObject({
        error: { code: "invalid_root_url", field: "rootUrl" },
      });
    }
    const stored = await env.DB.prepare("SELECT root_mode, root_url FROM domains WHERE id = ?")
      .bind(otherId)
      .first();
    expect(stored).toEqual({ root_mode: "not_found", root_url: null });
    const badStatus = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootStatus: 307 },
      cookie: owner.cookie,
    });
    expect(badStatus.status).toBe(400);
    // The link-in-bio page as the root needs a published page (Phase 4, test/worker/bio.test.ts).
    const bio = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "bio" },
      cookie: owner.cookie,
    });
    expect(bio.status).toBe(409);
    const ok = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "redirect", rootUrl: "https://example.com/", rootStatus: 301 },
      cookie: owner.cookie,
    });
    expect(ok.status).toBe(200);
    const root = await exports.default.fetch("https://two.example.net/", { redirect: "manual" });
    expect(root.status).toBe(301);
    expect(root.headers.get("Location")).toBe("https://example.com/");
  });

  it("keeps a stored root URL with user info, and refuses a changed one", async () => {
    // A URL from before the rule (a row written past the app), on a domain whose root is not
    // a redirect. The admin form sends the stored URL back with each save.
    const legacy = "https://user@legacy.example/";
    await env.DB.prepare("UPDATE domains SET root_url = ? WHERE id = ?")
      .bind(legacy, otherId)
      .run();
    const read = () =>
      env.DB.prepare(
        "SELECT root_mode, root_url, root_status, default_status FROM domains WHERE id = ?",
      )
        .bind(otherId)
        .first();
    const saved = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "not_found", rootUrl: legacy, rootStatus: 301, defaultStatus: 301 },
      cookie: owner.cookie,
    });
    expect(saved.status).toBe(200);
    expect(await read()).toEqual({
      root_mode: "not_found",
      root_url: legacy,
      root_status: 301,
      default_status: 301,
    });
    // A different URL with user info, and the stored URL with any change: refused, and
    // nothing is stored.
    for (const rootUrl of [
      "https://other@legacy.example/",
      "https://user@legacy.example/path",
      ` ${legacy}`,
    ]) {
      const changed = await api(`/domains/${otherId}`, {
        method: "PATCH",
        body: { rootMode: "not_found", rootUrl, defaultStatus: 302 },
        cookie: owner.cookie,
      });
      expect(changed.status, rootUrl).toBe(400);
      expect(await changed.json()).toMatchObject({
        error: { code: "invalid_root_url", field: "rootUrl" },
      });
    }
    expect(await read()).toMatchObject({ root_url: legacy, default_status: 301 });
    // A domain without a stored URL gets no pass for the same text.
    const fresh = await api(`/domains/${primaryId}`, {
      method: "PATCH",
      body: { rootUrl: legacy },
      cookie: owner.cookie,
    });
    expect(fresh.status).toBe(400);
  });

  it("changes slug case only while the domain has no links", async () => {
    const ok = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { caseSensitive: true },
      cookie: owner.cookie,
    });
    expect(ok.status).toBe(200);
    await api(`/domains/${otherId}/links`, {
      body: { destination: "https://example.com/" },
      cookie: owner.cookie,
    });
    const no = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { caseSensitive: false },
      cookie: owner.cookie,
    });
    expect(no.status).toBe(409);
  });

  it("gives the right reason in the slug check", async () => {
    await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/", slug: "taken" },
      cookie: owner.cookie,
    });
    const check = async (slug: string) =>
      (await (
        await api(`/domains/${primaryId}/slug-check?slug=${encodeURIComponent(slug)}`, {
          cookie: owner.cookie,
        })
      ).json()) as {
        available: boolean;
        reason?: string;
      };
    expect(await check("free")).toMatchObject({ available: true });
    expect(await check("taken")).toMatchObject({ reason: "taken" });
    expect(await check("Admin")).toMatchObject({ reason: "reserved" });
    expect(await check("a b")).toMatchObject({ reason: "invalid" });
  });

  it("never shows links of domain A in the list of domain B", async () => {
    await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/a", slug: "only-a" },
      cookie: owner.cookie,
    });
    const b = (await (await api(`/domains/${otherId}/links`, { cookie: owner.cookie })).json()) as {
      links: unknown[];
    };
    expect(b.links).toHaveLength(0);
    const a = (await (
      await api(`/domains/${primaryId}/links`, { cookie: owner.cookie })
    ).json()) as { links: { slug: string; short_url: string }[] };
    expect(a.links.map((l) => l.slug)).toEqual(["only-a"]);
    expect(a.links[0]?.short_url).toBe("https://links.example.com/only-a");
  });

  it("shows all domains read-only", async () => {
    await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/a", slug: "a1" },
      cookie: owner.cookie,
    });
    await api(`/domains/${otherId}/links`, {
      body: { destination: "https://example.com/b", slug: "b1" },
      cookie: owner.cookie,
    });
    const all = (await (await api("/links?scope=all", { cookie: owner.cookie })).json()) as {
      links: { slug: string; domain: string }[];
    };
    expect(all.links.map((l) => `${l.domain}/${l.slug}`).sort()).toEqual([
      "links.example.com/a1",
      "two.example.net/b1",
    ]);
    const change = await api("/links?scope=all", {
      body: { destination: "https://example.com/" },
      cookie: owner.cookie,
    });
    expect([404, 405]).toContain(change.status);
  });

  it("suggests UTM values from the active domain only", async () => {
    await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/", utm: { source: "Newsletter" } },
      cookie: owner.cookie,
    });
    await api(`/domains/${otherId}/links`, {
      body: { destination: "https://example.com/", utm: { source: "twitter" } },
      cookie: owner.cookie,
    });
    const res = (await (
      await api(`/domains/${primaryId}/utm-values?field=source`, { cookie: owner.cookie })
    ).json()) as { values: string[] };
    expect(res.values).toEqual(["newsletter"]);
  });

  it("makes a token that is shown one time, lists it without the secret, and revokes it", async () => {
    const made = await api(`/domains/${otherId}/tokens`, {
      body: { name: "EmDash", scopes: ["links:write", "stats:read"], expiresInDays: 30 },
      cookie: owner.cookie,
    });
    expect(made.status).toBe(201);
    const { token, id } = (await made.json()) as { token: string; id: number };
    expect(token).toMatch(/^clck_[A-Za-z0-9]{40}$/);
    const list = await (await api(`/domains/${otherId}/tokens`, { cookie: owner.cookie })).text();
    expect(list).not.toContain(token);
    expect(list).toContain(token.slice(0, 10));
    const use = await exports.default.fetch("https://two.example.net/api/v1/links", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ destination: "https://example.com/" }),
    });
    expect(use.status).toBe(201);
    expect(
      (await api(`/domains/${otherId}/tokens/${id}`, { method: "DELETE", cookie: owner.cookie }))
        .status,
    ).toBe(204);
    const after = await exports.default.fetch("https://two.example.net/api/v1/links", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(after.status).toBe(401);
  });

  it("needs a fresh session to make a token, and writes an audit row for a new and a revoked token (P1)", async () => {
    // A token can copy every link of its domain, as a webhook can. An old session that
    // someone found open must not make one.
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const stale = old.setCookie.split(";")[0] as string;
    const body = { name: "  EmDash  ", scopes: ["links:read"], expiresInDays: null };
    const refused = await api(`/domains/${otherId}/tokens`, { body, cookie: stale });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      "reauth_required",
    );
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first("n")).toBe(0);
    const audit = () =>
      env.DB.prepare(
        "SELECT type, target, user_id FROM auth_events WHERE type LIKE 'api_token_%' ORDER BY id",
      ).all<{ type: string; target: string; user_id: number }>();
    expect((await audit()).results).toEqual([]);
    // A body that is not valid writes no audit row.
    const bad = await api(`/domains/${otherId}/tokens`, {
      body: { ...body, scopes: [] },
      cookie: owner.cookie,
    });
    expect(bad.status).toBe(400);
    expect((await audit()).results).toEqual([]);

    const made = await api(`/domains/${otherId}/tokens`, { body, cookie: owner.cookie });
    expect(made.status).toBe(201);
    const { token, id, prefix } = (await made.json()) as {
      token: string;
      id: number;
      prefix: string;
    };
    const created = { type: "api_token_created", target: "EmDash on two.example.net" };
    expect((await audit()).results).toEqual([{ ...created, user_id: owner.userId }]);

    // The list and a revoke only show or take away access: the old session can do both.
    expect((await api(`/domains/${otherId}/tokens`, { cookie: stale })).status).toBe(200);
    // A token of another domain, or one that does not exist: 404 and no audit row.
    for (const path of [`/domains/${primaryId}/tokens/${id}`, `/domains/${otherId}/tokens/999`]) {
      expect((await api(path, { method: "DELETE", cookie: stale })).status).toBe(404);
    }
    expect((await audit()).results).toHaveLength(1);
    expect(
      (await api(`/domains/${otherId}/tokens/${id}`, { method: "DELETE", cookie: stale })).status,
    ).toBe(204);
    expect((await audit()).results).toEqual([
      { ...created, user_id: owner.userId },
      { type: "api_token_removed", target: "EmDash on two.example.net", user_id: owner.userId },
    ]);
    // No audit row has the token, its hash, or its prefix.
    const all = JSON.stringify((await env.DB.prepare("SELECT * FROM auth_events").all()).results);
    expect(all).not.toContain(token);
    expect(all).not.toContain(prefix);
    expect(all).not.toContain(token.slice(5, 15));
  });

  it("does not let a viewer change data", async () => {
    const viewer = (await memberSession("viewer@example.com", { [primaryId]: "viewer" })).cookie;
    expect((await api(`/domains/${primaryId}/links`, { cookie: viewer })).status).toBe(200);
    expect(
      (
        await api(`/domains/${primaryId}/links`, {
          body: { destination: "https://example.com/" },
          cookie: viewer,
        })
      ).status,
    ).toBe(403);
    expect(
      (await api("/domains", { body: { hostname: "x.example" }, cookie: viewer })).status,
    ).toBe(403);
    expect((await api(`/domains/${primaryId}/tokens`, { cookie: viewer })).status).toBe(403);
  });

  it("edits and deletes a link", async () => {
    const made = await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/1", slug: "edit-me" },
      cookie: owner.cookie,
    });
    const id = ((await made.json()) as { link: { id: number } }).link.id;
    const patched = await api(`/domains/${primaryId}/links/${id}`, {
      method: "PATCH",
      body: { title: "New" },
      cookie: owner.cookie,
    });
    expect(((await patched.json()) as { link: { title: string } }).link.title).toBe("New");
    expect(
      (await api(`/domains/${otherId}/links/${id}`, { method: "DELETE", cookie: owner.cookie }))
        .status,
    ).toBe(404);
    expect(
      (await api(`/domains/${primaryId}/links/${id}`, { method: "DELETE", cookie: owner.cookie }))
        .status,
    ).toBe(204);
  });

  it("answers 400 for a bad cursor in the all-domains list", async () => {
    for (const cursor of ["!!!", "abc", "%00"]) {
      const res = await api(`/links?scope=all&cursor=${cursor}`, { cookie: owner.cookie });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_cursor" } });
    }
  });

  describe("the slug-prefix read of the command palette (Q89)", () => {
    const make = async (domainId: number, slug: string) => {
      const res = await api(`/domains/${domainId}/links`, {
        body: { destination: `https://example.com/${slug}`, slug, title: `Title ${slug}` },
        cookie: owner.cookie,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { link: { id: number } }).link.id;
    };
    const jump = async (domainId: number, q: string, cookie = owner.cookie) => {
      const res = await api(`/domains/${domainId}/links/jump?q=${encodeURIComponent(q)}`, {
        cookie,
      });
      return {
        status: res.status,
        body: (await res.json()) as {
          links: { id: number; slug: string; short_url: string; title: string | null }[];
        },
      };
    };

    it("lists up to 8 links whose slug starts with the text, in slug order", async () => {
      for (const slug of ["spring-b", "spring-a", "summer", "spr"]) await make(primaryId, slug);
      for (let i = 0; i < 10; i++) await make(primaryId, `sale-${i}`);
      const { status, body } = await jump(primaryId, "spr");
      expect(status).toBe(200);
      expect(body.links.map((l) => l.slug)).toEqual(["spr", "spring-a", "spring-b"]);
      expect(body.links[1]).toMatchObject({
        short_url: "https://links.example.com/spring-a",
        title: "Title spring-a",
      });
      expect(Object.keys(body.links[0] ?? {}).sort()).toEqual(
        ["channel", "destination", "id", "short_url", "slug", "title"].sort(),
      );
      expect((await jump(primaryId, "sale-")).body.links).toHaveLength(8);
      expect((await jump(primaryId, "x")).body.links).toEqual([]);
    });

    it("never has a link of another domain or a deleted link", async () => {
      await make(otherId, "only-two");
      const gone = await make(primaryId, "only-gone");
      await make(primaryId, "only-one");
      expect(
        (
          await api(`/domains/${primaryId}/links/${gone}`, {
            method: "DELETE",
            cookie: owner.cookie,
          })
        ).status,
      ).toBe(204);
      expect((await jump(primaryId, "only")).body.links.map((l) => l.slug)).toEqual(["only-one"]);
      expect((await jump(otherId, "only")).body.links.map((l) => l.slug)).toEqual(["only-two"]);
    });

    it("makes the text lowercase on a domain that is not case-sensitive", async () => {
      await make(primaryId, "Launch-Day");
      expect((await jump(primaryId, "LAUNCH")).body.links.map((l) => l.slug)).toEqual([
        "launch-day",
      ]);
    });

    it("reads nothing for text that no slug starts with, and refuses an empty text", async () => {
      await make(primaryId, "ab");
      for (const q of ["a b", "https://example.com/", "%", "a".repeat(101)]) {
        expect(await jump(primaryId, q)).toEqual({ status: 200, body: { links: [] } });
      }
      expect((await jump(primaryId, "")).status).toBe(400);
    });

    it("answers members of the domain only, viewers too", async () => {
      await make(primaryId, "team");
      const viewer = (await memberSession("viewer@example.com", { [primaryId]: "viewer" })).cookie;
      expect((await jump(primaryId, "te", viewer)).body.links.map((l) => l.slug)).toEqual(["team"]);
      expect((await jump(otherId, "te", viewer)).status).toBe(404);
      expect((await api(`/domains/${primaryId}/links/jump?q=te`)).status).toBe(401);
    });
  });

  it("refuses a link change with slug or external_key", async () => {
    const made = await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/a", slug: "fixed" },
      cookie: owner.cookie,
    });
    const { link } = (await made.json()) as { link: { id: number } };
    const res = await api(`/domains/${primaryId}/links/${link.id}`, {
      method: "PATCH",
      body: { slug: "renamed" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(400);
  });
});
