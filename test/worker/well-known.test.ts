import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { isReservedSlug, RESERVED_PATHS } from "../../shared/reserved";
import { slugProblem } from "../../shared/slug";
import { createApiToken } from "../../src/auth/api-tokens";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { api, type Owner, setupOwner } from "./helpers/request";

/**
 * `/.well-known/*` (docs/plan-phase-6.md, Task 1, "Step 2b" and Q151): a reserved path on
 * every domain. Every path under it is the plain 404 (the metadata documents come in
 * Task 5), never the not-found behavior of the domain, and `.well-known` is never a slug.
 */

const PRIMARY = "https://links.example.com";
const OTHER = "https://two.example.net";
const FORMS = [".well-known", ".Well-Known", ".WELL-KNOWN"];

const get = (url: string, init?: RequestInit) =>
  exports.default.fetch(url, { redirect: "manual", ...init });

async function expectPlainNotFound(res: Response, label: string): Promise<void> {
  expect(res.status, label).toBe(404);
  expect(res.headers.get("Location"), label).toBeNull();
  expect(res.headers.get("Content-Type"), label).toBe("text/plain; charset=utf-8");
  expect(res.headers.get("Cache-Control"), label).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options"), label).toBe("nosniff");
  expect(res.headers.get("Set-Cookie"), label).toBeNull();
  expect(res.headers.get("Access-Control-Allow-Origin"), label).toBeNull();
}

describe("/.well-known/* routing", () => {
  let otherId: number;

  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    // The not-found mode `redirect_root` would answer 302 for a path that is not a link.
    otherId = await seedDomain({
      hostname: "two.example.net",
      root_mode: "redirect",
      root_url: "https://example.com/home",
      not_found_mode: "redirect_root",
    });
  });

  it("answers the plain 404 for every path, never the not-found behavior of the domain", async () => {
    for (const base of [PRIMARY, OTHER]) {
      for (const path of [
        "/.well-known",
        "/.well-known/",
        "/.well-known/anything",
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/api/mcp",
        "/.well-known/openid-configuration",
        "/.well-known/a/b/c?x=1",
      ]) {
        for (const method of ["GET", "HEAD"]) {
          await expectPlainNotFound(await get(`${base}${path}`, { method }), `${method} ${path}`);
        }
      }
    }
  });

  it("is never a link, also for a link that has the slug from before the update", async () => {
    // A link that was made before `.well-known` was reserved. The check migration stops the
    // update while such a link is live; here the row is written after the migrations.
    await seedLink(otherId, ".well-known", "https://example.com/old");
    await expectPlainNotFound(await get(`${OTHER}/.well-known`), "the old link");
  });

  it("redirects another case to the lowercase path", async () => {
    for (const [base, path] of [
      [OTHER, "/.Well-Known/x?y=1"],
      [PRIMARY, "/.WELL-KNOWN/oauth-authorization-server"],
      [OTHER, "/.well-Known"],
    ] as const) {
      const res = await get(`${base}${path}`);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("Location"), path).toBe(path.toLowerCase());
    }
  });

  it("refuses methods other than GET and HEAD with 405", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await get(`${OTHER}/.well-known/oauth-authorization-server`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
    }
  });

  it("answers the plain 404 on an unknown host, for every method", async () => {
    for (const method of ["GET", "HEAD", "POST"]) {
      await expectPlainNotFound(
        await get("https://unknown.example.org/.well-known/oauth-authorization-server", {
          method,
        }),
        method,
      );
    }
    expect((await get("https://unknown.example.org/.Well-Known/x")).status).toBe(404);
  });

  it("is in both reserved lists", () => {
    for (const form of FORMS) {
      expect(isReservedSlug(form), form).toBe(true);
      expect(slugProblem(form), form).toBe("reserved");
    }
    expect(RESERVED_PATHS).toContain("/.well-known");
    // Only the exact segment: other slugs with dots stay valid.
    for (const slug of ["well-known", ".well-known-1", "x.well-known", ".well"]) {
      expect(slugProblem(slug), slug).toBeNull();
    }
  });
});

describe("`.well-known` as a slug (spec section 17)", () => {
  let owner: Owner;
  let primaryId: number;
  let token: string;

  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    token = (
      await createApiToken(env.DB, primaryId, {
        name: "t",
        scopes: ["links:read", "links:write"],
        expiresAt: null,
        createdBy: null,
      })
    ).token;
  });

  const linkCount = async () =>
    (await env.DB.prepare("SELECT count(*) AS n FROM links").first<number>("n")) ?? 0;

  it("is refused in the admin API, and the slug check names it reserved", async () => {
    for (const slug of FORMS) {
      const res = await api(`/domains/${primaryId}/links`, {
        body: { destination: "https://example.com/", slug },
        cookie: owner.cookie,
      });
      expect(res.status, slug).toBe(400);
      expect(await res.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
      const check = await api(`/domains/${primaryId}/slug-check?slug=${encodeURIComponent(slug)}`, {
        cookie: owner.cookie,
      });
      expect(await check.json(), slug).toMatchObject({ available: false, reason: "reserved" });
    }
    expect(await linkCount()).toBe(0);
  });

  it("is refused by POST /links and by bulk create", async () => {
    const call = (path: string, body: unknown) =>
      get(`${PRIMARY}/api/v1${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const slug of FORMS) {
      const one = await call("/links", { destination: "https://example.com/", slug });
      expect(one.status, slug).toBe(400);
      expect(await one.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
      const bulk = await call("/links/bulk", {
        links: [
          { destination: "https://example.com/a", slug: "fine" },
          { destination: "https://example.com/b", slug },
        ],
      });
      expect(bulk.status, slug).toBe(400);
      expect(await bulk.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
    }
    expect(await linkCount()).toBe(0);
  });

  it("is refused by YOURLS shorturl", async () => {
    for (const keyword of FORMS) {
      const q = new URLSearchParams({
        action: "shorturl",
        signature: token,
        url: "https://example.com/y",
        keyword,
        format: "json",
      });
      const res = await get(`${PRIMARY}/yourls-api.php?${q}`);
      expect(res.status, keyword).toBe(400);
      expect(await res.json(), keyword).toMatchObject({ status: "fail", code: "error:keyword" });
    }
    expect(await linkCount()).toBe(0);
  });
});
