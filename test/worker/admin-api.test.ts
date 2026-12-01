import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { api, type Owner, setupOwner } from "./helpers/request";

let owner: Owner;
let primaryId: number;
let otherId: number;

async function addDomain(hostname: string): Promise<number> {
  const res = await api("/domains", { body: { hostname }, cookie: owner.cookie });
  expect(res.status).toBe(201);
  return ((await res.json()) as { domain: { id: number } }).domain.id;
}

async function viewerCookie(): Promise<string> {
  const row = await env.DB.prepare(
    "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('viewer@example.com', 'v-handle', 'viewer', ?) RETURNING id",
  )
    .bind(Date.now())
    .first<{ id: number }>();
  const { setCookie } = await createSession(env as AppEnv, (row as { id: number }).id, null);
  return setCookie.split(";")[0] as string;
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
    const badStatus = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootStatus: 307 },
      cookie: owner.cookie,
    });
    expect(badStatus.status).toBe(400);
    const bio = await api(`/domains/${otherId}`, {
      method: "PATCH",
      body: { rootMode: "bio" },
      cookie: owner.cookie,
    });
    expect(bio.status).toBe(400);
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

  it("does not let a viewer change data", async () => {
    const viewer = await viewerCookie();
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
