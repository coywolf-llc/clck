import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { HEALTH_FILTERS, HEALTH_REASONS } from "../../shared/health";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import { resetDb, seedDomain } from "./helpers/db";
import { seedClient, seedOwner, seedTokenGrant, setSwitch } from "./helpers/oauth";

const A = "https://a.example.net";
const B = "https://b.example.net";
let aId: number;
let bId: number;

/**
 * Every test of the REST API runs two times (docs/plan-phase-6.md, Task 8): with an API token,
 * as before, and with an OAuth access token of the domain's REST resource, whose grant has the
 * same scopes and whose user is the owner.
 */
let mode: "api" | "oauth" = "api";
let ownerId: number;
let appId: number;

async function token(
  domainId: number,
  scopes: Scope[],
  expiresAt: number | null = null,
): Promise<string> {
  if (mode === "api") {
    return (
      await createApiToken(env.DB, domainId, { name: "t", scopes, expiresAt, createdBy: null })
    ).token;
  }
  const grant = await seedTokenGrant({
    domainId,
    userId: ownerId,
    clientId: appId,
    scopes: scopes.join(" "),
  });
  if (expiresAt !== null) {
    await env.DB.prepare("UPDATE oauth_grants SET access_expires_at = ? WHERE id = ?")
      .bind(expiresAt, grant.id)
      .run();
  }
  return grant.accessToken;
}

function call(
  base: string,
  path: string,
  tok: string | null,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (tok) headers.set("Authorization", `Bearer ${tok}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return exports.default.fetch(`${base}/api/v1${path}`, { ...init, headers, redirect: "manual" });
}

const post = (base: string, tok: string, body: unknown) =>
  call(base, "/links", tok, { method: "POST", body: JSON.stringify(body) });

describe.each(["api", "oauth"] as const)("REST API with an %s token", (kind) => {
  beforeEach(async () => {
    mode = kind;
    await resetDb();
    aId = await seedDomain({ hostname: "a.example.net" });
    bId = await seedDomain({ hostname: "b.example.net" });
    if (kind === "oauth") {
      ownerId = await seedOwner();
      appId = await seedClient({ name: "App", members: 1 });
      await setSwitch(0, "oauth", true);
    }
  });

  it("gives 403 to a token of another domain (spec section 17)", async () => {
    const tokA = await token(aId, ["links:read", "links:write"]);
    expect((await call(B, "/links", tokA)).status).toBe(403);
    expect((await post(B, tokA, { destination: "https://example.com/" })).status).toBe(403);
    expect((await call(A, "/links", tokA)).status).toBe(200);
  });

  it("lists a page of 100 links with their tags", async () => {
    // A page of 100 links needs more than 100 values for the tag read. D1 allows 100 bound
    // parameters for one statement, so the link IDs go in as one JSON parameter.
    await env.DB.prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 100)
       INSERT INTO links (domain_id, slug, destination, status_code, query_mode, created_at, updated_at)
       SELECT ?1, 'p' || i, 'https://example.com/' || i, 301, 'pass', i, i FROM seq`,
    )
      .bind(aId)
      .run();
    await env.DB.prepare(
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, 'news' FROM links WHERE domain_id = ?1`,
    )
      .bind(aId)
      .run();
    const tok = await token(aId, ["links:read"]);
    const res = await call(A, "/links?limit=100", tok);
    expect(res.status).toBe(200);
    const page = (await res.json()) as { links: { tags: string[] }[] };
    expect(page.links).toHaveLength(100);
    expect(page.links.every((l) => l.tags.join(",") === "news")).toBe(true);
  });

  it("gives 401 for a missing, wrong, or expired token, and 403 without the scope", async () => {
    expect((await call(A, "/links", null)).status).toBe(401);
    expect((await call(A, "/links", "clck_wrong")).status).toBe(401);
    const expired = await token(aId, ["links:read"], Date.now() - 1000);
    expect((await call(A, "/links", expired)).status).toBe(401);
    const readOnly = await token(aId, ["links:read"]);
    expect((await post(A, readOnly, { destination: "https://example.com/" })).status).toBe(403);
  });

  it("makes, reads, changes, and deletes a link", async () => {
    const tok = await token(aId, ["links:read", "links:write"]);
    const made = await post(A, tok, {
      destination: "https://example.com/post",
      slug: "post",
      title: "A post",
      tags: ["Blog"],
      utm: { source: "Newsletter" },
    });
    expect(made.status).toBe(201);
    const { links } = (await made.json()) as {
      links: {
        id: number;
        short_url: string;
        utm: { source: string };
        source: string;
        tags: string[];
      }[];
    };
    const link = links[0] as (typeof links)[number];
    expect(link.short_url).toBe("https://a.example.net/post");
    expect(link.utm.source).toBe("newsletter");
    expect(link.source).toBe("api");
    expect(link.tags).toEqual(["blog"]);

    expect((await call(A, `/links/${link.id}`, tok)).status).toBe(200);
    const patched = await call(A, `/links/${link.id}`, tok, {
      method: "PATCH",
      body: JSON.stringify({ destination: "https://example.com/new" }),
    });
    expect(patched.status).toBe(200);
    const history = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM destination_history WHERE link_id = ?",
    )
      .bind(link.id)
      .first<number>("n");
    expect(history).toBe(1);

    expect((await call(A, `/links/${link.id}`, tok, { method: "DELETE" })).status).toBe(204);
    expect((await call(A, `/links/${link.id}`, tok)).status).toBe(404);
    const short = await exports.default.fetch("https://a.example.net/post", { redirect: "manual" });
    expect(short.status).toBe(404);
  });

  it("returns the same link for the same external_key (spec section 17)", async () => {
    const tok = await token(aId, ["links:write"]);
    // EmDash uses an API token. An app (OAuth) cannot use an EmDash key (review R4).
    const key = kind === "api" ? "emdash:site:1" : "app:site:1";
    const body = { destination: "https://example.com/p", external_key: key };
    const first = await post(A, tok, body);
    const again = await post(A, tok, { ...body, destination: "https://example.com/other" });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    const one = ((await first.json()) as { links: { id: number; source: string }[] }).links[0];
    const two = ((await again.json()) as { links: { id: number; destination: string }[] }).links[0];
    expect(two?.id).toBe(one?.id);
    expect(two?.destination).toBe("https://example.com/p");
    expect(one?.source).toBe(kind === "api" ? "emdash" : "api");
  });

  it("refuses reserved paths as slugs, in any case (spec section 17)", async () => {
    const tok = await token(aId, ["links:write"]);
    for (const r of RESERVED_SEGMENTS) {
      const res = await post(A, tok, {
        destination: "https://example.com/",
        slug: r.toUpperCase(),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "slug_reserved" } });
    }
  });

  it("does not show links of another domain", async () => {
    const tokA = await token(aId, ["links:read", "links:write"]);
    const tokB = await token(bId, ["links:read", "links:write"]);
    const made = await post(A, tokA, { destination: "https://example.com/", slug: "only-a" });
    const id = ((await made.json()) as { links: { id: number }[] }).links[0]?.id;
    expect((await call(B, `/links/${id}`, tokB)).status).toBe(404);
    const list = (await (await call(B, "/links", tokB)).json()) as { links: unknown[] };
    expect(list.links).toHaveLength(0);
  });

  it("serves an OpenAPI 3.1 document with every route", async () => {
    const res = await call(A, "/openapi.json", null);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths["/links"] ?? {}).sort()).toEqual(["get", "post"]);
    expect(Object.keys(doc.paths["/links/{id}"] ?? {}).sort()).toEqual(["delete", "get", "patch"]);
    expect(Object.keys(doc.paths["/links/{id}/stats"] ?? {})).toEqual(["get"]);
    expect(Object.keys(doc.paths["/stats"] ?? {})).toEqual(["get"]);
    expect(JSON.stringify(doc.paths["/stats"])).toContain("stats:read");
    expect(Object.keys(doc.paths["/utm-templates"] ?? {})).toEqual(["get"]);
    expect(JSON.stringify(doc.paths["/utm-templates"])).toContain("Scope: links:read");
  });

  it("filters links by the health of their destination, and gives the stored result (Task 8)", async () => {
    const tokA = await token(aId, ["links:read", "links:write"]);
    const made: Record<string, number> = {};
    for (const s of ["ok", "failing", "broken", "unknown", "never"]) {
      const res = await post(A, tokA, { destination: `https://${s}.example.org/`, slug: s });
      expect(res.status).toBe(201);
      made[s] = ((await res.json()) as { links: { id: number }[] }).links[0]?.id as number;
    }
    // A broken link of domain B: never in a list of domain A.
    const tokB = await token(bId, ["links:read", "links:write"]);
    const other = await post(B, tokB, { destination: "https://b-broken.example.org/", slug: "bb" });
    const otherId = ((await other.json()) as { links: { id: number }[] }).links[0]?.id as number;
    const at = Date.UTC(2025, 11, 1, 6, 47);
    await env.DB.batch([
      ...(["ok", "failing", "broken", "unknown"] as const).map((st) =>
        env.DB.prepare(
          "UPDATE links SET health_status = ?, health_code = ?, health_hops = 1, health_checked_at = ? WHERE id = ?",
        ).bind(st, st === "unknown" ? 403 : st === "ok" ? 200 : 404, at, made[st] as number),
      ),
      env.DB.prepare("UPDATE links SET health_status = 'broken' WHERE id = ?").bind(otherId),
    ]);
    const list = async (q: string) => {
      const res = await call(A, `/links${q}`, tokA);
      expect(res.status, q).toBe(200);
      return ((await res.json()) as { links: { slug: string; health: unknown }[] }).links;
    };
    for (const st of ["ok", "failing", "broken", "unknown"]) {
      expect(
        (await list(`?health=${st}`)).map((l) => l.slug),
        st,
      ).toEqual([st]);
    }
    expect((await list("?health=unchecked")).map((l) => l.slug)).toEqual(["never"]);
    const broken = (await list("?health=broken"))[0];
    expect(broken?.health).toEqual({
      status: "broken",
      code: 404,
      hops: 1,
      reason: null,
      checked_at: new Date(at).toISOString(),
    });
    expect((await list("?health=unchecked"))[0]?.health).toEqual({
      status: null,
      code: null,
      hops: null,
      reason: null,
      checked_at: null,
    });
    const bad = await call(A, "/links?health=dead", tokA);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_health");
    // Section 17: a token of domain A gets 403 on domain B, also with the filter.
    expect((await call(B, "/links?health=broken", tokA)).status).toBe(403);
    // The OpenAPI document has the filter and the field.
    const doc = (await (await call(A, "/openapi.json", null)).json()) as {
      paths: {
        "/links": { get: { parameters: { name: string; schema: { enum?: unknown[] } }[] } };
      };
      components: {
        schemas: {
          Link: { properties: { health: { properties: { reason: { enum: unknown[] } } } } };
        };
      };
    };
    const param = doc.paths["/links"].get.parameters.find((p) => p.name === "health");
    expect(param?.schema.enum).toEqual([...HEALTH_FILTERS]);
    expect(doc.components.schemas.Link.properties.health.properties.reason.enum).toEqual([
      ...HEALTH_REASONS,
      null,
    ]);
  });

  describe("GET /utm-templates", () => {
    beforeEach(async () => {
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at)
           VALUES (?, 'bluesky', 'Bluesky', 'bluesky', 'social', 'bs', 0, ?)`,
        ).bind(aId, now),
        env.DB.prepare(
          `INSERT INTO utm_templates (domain_id, name, source, campaign, extra, channels,
             created_at, updated_at)
           VALUES (?, 'Article launch', 'emdash', '{slug}', '{"promo":"x"}',
             '["bluesky","gone"]', ?, ?)`,
        ).bind(aId, now, now),
        env.DB.prepare(
          `INSERT INTO utm_templates (domain_id, name, created_at, updated_at)
           VALUES (?, 'Only B', ?, ?)`,
        ).bind(bId, now, now),
      ]);
    });

    it("lists the templates and the channels of the token's domain with links:read (Q80)", async () => {
      const tok = await token(aId, ["links:read"]);
      const res = await call(A, "/utm-templates", tok);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        templates: { name: string; utm: unknown; channels: string[] }[];
        channels: { key: string }[];
      };
      expect(body.templates).toHaveLength(1);
      expect(body.templates[0]).toMatchObject({
        name: "Article launch",
        utm: {
          source: "emdash",
          medium: null,
          campaign: "{slug}",
          term: null,
          content: null,
          extra: { promo: "x" },
        },
        // A key whose channel is gone is dropped.
        channels: ["bluesky"],
      });
      expect(body.channels).toEqual([
        {
          key: "bluesky",
          name: "Bluesky",
          source: "bluesky",
          medium: "social",
          suffix: "bs",
          position: 0,
          created_at: expect.any(String),
        },
      ]);
    });

    it("gives 403 to a token of another domain (spec section 17)", async () => {
      const tokA = await token(aId, ["links:read", "links:write", "stats:read"]);
      const res = await call(B, "/utm-templates", tokA);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "wrong_domain" } });
      // Domain B's own token sees only domain B.
      const tokB = await token(bId, ["links:read"]);
      const own = (await (await call(B, "/utm-templates", tokB)).json()) as {
        templates: { name: string }[];
        channels: unknown[];
      };
      expect(own.templates.map((t) => t.name)).toEqual(["Only B"]);
      expect(own.channels).toEqual([]);
    });

    it("gives 403 to a token with only stats:read or only links:write, and 401 without a token", async () => {
      for (const scopes of [
        ["stats:read"],
        ["links:write"],
        ["links:write", "stats:read"],
      ] as Scope[][]) {
        const res = await call(A, "/utm-templates", await token(aId, scopes));
        expect(res.status, scopes.join(" ")).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: "missing_scope" } });
      }
      expect((await call(A, "/utm-templates", null)).status).toBe(401);
    });
  });

  it("answers 400 for a body that is not JSON", async () => {
    const tok = await token(aId, ["links:write"]);
    const res = await call(A, "/links", tok, { method: "POST", body: "nope" });
    expect(res.status).toBe(400);
  });

  it("changes only the UTM fields in a PATCH, and refuses slug and external_key", async () => {
    const tok = await token(aId, ["links:read", "links:write"]);
    const made = (await (
      await post(A, tok, {
        destination: "https://example.com/p",
        slug: "p1",
        utm: { source: "news", medium: "email", extra: { promo: "x" } },
      })
    ).json()) as { links: { id: number }[] };
    const id = made.links[0]?.id;
    const patch = (body: unknown) =>
      call(A, `/links/${id}`, tok, { method: "PATCH", body: JSON.stringify(body) });
    const res = await patch({ utm: { campaign: "spring" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { link: { utm: unknown } }).link.utm).toEqual({
      source: "news",
      medium: "email",
      campaign: "spring",
      term: null,
      content: null,
      extra: { promo: "x" },
    });
    for (const body of [{ slug: "renamed" }, { external_key: "k" }]) {
      const refused = await patch(body);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "field_not_changeable" } });
    }
    const after = (await (await call(A, `/links/${id}`, tok)).json()) as {
      link: { slug: string; external_key: string | null };
    };
    expect(after.link).toMatchObject({ slug: "p1", external_key: null });
  });

  it("says how PATCH changes UTM values in the OpenAPI document", async () => {
    const doc = (await (await call(A, "/openapi.json", null)).json()) as {
      paths: Record<string, { patch?: { description: string } }>;
    };
    expect(doc.paths["/links/{id}"]?.patch?.description).toMatch(/only the fields that you send/);
  });

  it("describes the redirect rules and the state filter in the OpenAPI document (Phase 4)", async () => {
    const doc = (await (await call(A, "/openapi.json", null)).json()) as {
      components: {
        schemas: Record<string, { properties: Record<string, { writeOnly?: boolean }> }>;
      };
      paths: Record<string, { get?: { parameters: { name: string }[] } }>;
    };
    const input = doc.components.schemas.LinkInput?.properties ?? {};
    for (const f of [
      "expires_at",
      "max_clicks",
      "password",
      "preview",
      "path_passthrough",
      "targeting",
    ]) {
      expect(input, f).toHaveProperty(f);
    }
    expect(input.password?.writeOnly).toBe(true);
    const link = doc.components.schemas.Link?.properties ?? {};
    for (const f of ["has_password", "counted_clicks", "active", "inactive_reason", "targeting"]) {
      expect(link, f).toHaveProperty(f);
    }
    expect(link).not.toHaveProperty("password");
    expect(link).not.toHaveProperty("password_hash");
    expect(doc.components.schemas).toHaveProperty("Targeting");
    expect(doc.paths["/links"]?.get?.parameters.map((p) => p.name)).toContain("state");
  });
});
