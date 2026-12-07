import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { SITES_MAX } from "../../shared/tracking";
import { deleteDomainWithoutLinks } from "../../src/db/domains";
import { resetDb, seedDomain } from "./helpers/db";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * "Your sites" of Share to CLCK (docs/spec.md section 12): the admin routes, the template of
 * the same domain only, the limit, the roles, and the read of the share screen.
 */

let owner: Owner;
let a: number;
let b: number;

interface SiteBody {
  domain_id: number;
  host: string;
  template_id: number | null;
  template_name: string | null;
}

async function errorOf(res: Response): Promise<{ code: string; field?: string }> {
  return ((await res.json()) as { error: { code: string; field?: string } }).error;
}

async function makeTemplate(domainId: number, name: string): Promise<number> {
  const res = await api(`/domains/${domainId}/utm-templates`, {
    body: { name, utm: { source: "share", medium: "android" } },
    cookie: owner.cookie,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { template: { id: number } }).template.id;
}

async function addSite(domainId: number, body: Record<string, unknown>, cookie = owner.cookie) {
  return api(`/domains/${domainId}/sites`, { body, cookie });
}

async function sitesOf(domainId: number, cookie = owner.cookie): Promise<SiteBody[]> {
  const res = await api(`/domains/${domainId}/sites`, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { sites: SiteBody[] }).sites;
}

describe("Your sites", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    a = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    b = await seedDomain({ hostname: "b.example.net" });
  });

  it("adds a site with a template, changes it, and deletes it", async () => {
    const t = await makeTemplate(a, "Android share");
    const made = await addSite(a, { host: "https://WWW.Coywolf.com/news", template_id: t });
    expect(made.status).toBe(201);
    expect(made.headers.get("Cache-Control")).toBe("no-store");
    expect(((await made.json()) as { site: SiteBody }).site).toMatchObject({
      domain_id: a,
      host: "www.coywolf.com",
      template_id: t,
      template_name: "Android share",
    });
    expect((await addSite(a, { host: "coywolf.news" })).status).toBe(201);
    expect((await sitesOf(a)).map((s) => [s.host, s.template_id])).toEqual([
      ["coywolf.news", null],
      ["www.coywolf.com", t],
    ]);

    const changed = await api(`/domains/${a}/sites/www.coywolf.com`, {
      method: "PATCH",
      body: { template_id: null },
      cookie: owner.cookie,
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { site: SiteBody }).site.template_id).toBeNull();

    const gone = await api(`/domains/${a}/sites/coywolf.news`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(gone.status).toBe(204);
    expect((await sitesOf(a)).map((s) => s.host)).toEqual(["www.coywolf.com"]);
    const again = await api(`/domains/${a}/sites/coywolf.news`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(again.status).toBe(404);
  });

  it("refuses a host that is not a public site name, a CLCK domain, and a site twice", async () => {
    for (const host of ["localhost", "10.0.0.1", "example.com:8080", "printer.local", ""]) {
      const res = await addSite(a, { host });
      expect(res.status, host).toBe(400);
      expect(await errorOf(res), host).toEqual(
        expect.objectContaining({ code: "invalid_site_host", field: "host" }),
      );
    }
    const clck = await addSite(a, { host: "B.example.net" });
    expect(clck.status).toBe(400);
    expect((await errorOf(clck)).code).toBe("site_is_clck_domain");
    // A subdomain of a CLCK domain, or a parent of one, is a site like any other.
    expect((await addSite(a, { host: "example.net" })).status).toBe(201);
    const twice = await addSite(a, { host: "EXAMPLE.net" });
    expect(twice.status).toBe(409);
    expect((await errorOf(twice)).code).toBe("site_taken");
    // The same site on another domain is another row.
    expect((await addSite(b, { host: "example.net" })).status).toBe(201);
  });

  it("takes only a template of the same domain", async () => {
    const other = await makeTemplate(b, "Other domain");
    for (const template_id of [other, 999_999, -1, 1.5]) {
      const res = await addSite(a, { host: "coywolf.com", template_id });
      expect(res.status, String(template_id)).toBe(400);
      expect((await errorOf(res)).code).toBe("unknown_template");
    }
    expect(await sitesOf(a)).toEqual([]);
    expect((await addSite(a, { host: "coywolf.com" })).status).toBe(201);
    const patch = await api(`/domains/${a}/sites/coywolf.com`, {
      method: "PATCH",
      body: { template_id: other },
      cookie: owner.cookie,
    });
    expect(patch.status).toBe(400);
    expect((await errorOf(patch)).code).toBe("unknown_template");
    const missing = await api(`/domains/${a}/sites/nothing.example.org`, {
      method: "PATCH",
      body: { template_id: null },
      cookie: owner.cookie,
    });
    expect(missing.status).toBe(404);
  });

  it("refuses a field that it does not know", async () => {
    const res = await addSite(a, { host: "coywolf.com", utm: { source: "x" } });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("unknown_field");
    await addSite(a, { host: "coywolf.com" });
    const patch = await api(`/domains/${a}/sites/coywolf.com`, {
      method: "PATCH",
      body: { host: "other.com", template_id: null },
      cookie: owner.cookie,
    });
    expect(patch.status).toBe(400);
    expect((await errorOf(patch)).code).toBe("unknown_field");
  });

  it("sets the template of a site to none when the template is deleted", async () => {
    const t = await makeTemplate(a, "Gone soon");
    await addSite(a, { host: "coywolf.com", template_id: t });
    const del = await api(`/domains/${a}/utm-templates/${t}`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(del.status).toBe(204);
    expect(await sitesOf(a)).toEqual([
      expect.objectContaining({ host: "coywolf.com", template_id: null, template_name: null }),
    ]);
  });

  it(`keeps at most ${SITES_MAX} sites on a domain`, async () => {
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: SITES_MAX }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO sites (domain_id, host, template_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)",
        ).bind(a, `site${i}.example.org`, now, now),
      ),
    );
    const res = await addSite(a, { host: "one-more.example.org" });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("too_many_sites");
    expect((await addSite(b, { host: "one-more.example.org" })).status).toBe(201);
  });

  it("lets an editor change them, a viewer only read them, and hides them from others", async () => {
    await addSite(a, { host: "coywolf.com" });
    const editor = await memberSession("ed@example.com", { [a]: "editor" });
    const viewer = await memberSession("v@example.com", { [a]: "viewer" });
    const outsider = await memberSession("out@example.com", { [b]: "editor" });
    expect((await sitesOf(a, viewer.cookie)).map((s) => s.host)).toEqual(["coywolf.com"]);
    const writes: [string, string, unknown][] = [
      ["POST", `/domains/${a}/sites`, { host: "new.example.org" }],
      ["PATCH", `/domains/${a}/sites/coywolf.com`, { template_id: null }],
      ["DELETE", `/domains/${a}/sites/coywolf.com`, undefined],
    ];
    for (const [method, path, body] of writes) {
      const res = await api(path, {
        method,
        ...(body !== undefined ? { body } : {}),
        cookie: viewer.cookie,
      });
      expect(res.status, `viewer ${method} ${path}`).toBe(403);
    }
    expect((await api(`/domains/${a}/sites`, { cookie: outsider.cookie })).status).toBe(404);
    for (const [method, path, body] of writes) {
      const res = await api(path, {
        method,
        ...(body !== undefined ? { body } : {}),
        cookie: editor.cookie,
      });
      expect(res.status, `editor ${method} ${path}`).toBeLessThan(300);
    }
  });

  it("gives the share screen the sites of the domains where the user can make links", async () => {
    await addSite(a, { host: "coywolf.com" });
    await addSite(b, { host: "coywolf.news" });
    const all = async (cookie: string) => {
      const res = await api("/sites", { cookie });
      expect(res.status).toBe(200);
      return ((await res.json()) as { sites: SiteBody[] }).sites.map((s) => [s.domain_id, s.host]);
    };
    expect(await all(owner.cookie)).toEqual([
      [a, "coywolf.com"],
      [b, "coywolf.news"],
    ]);
    const mixed = await memberSession("mixed@example.com", { [a]: "viewer", [b]: "editor" });
    expect(await all(mixed.cookie)).toEqual([[b, "coywolf.news"]]);
    const viewer = await memberSession("v@example.com", { [a]: "viewer" });
    expect(await all(viewer.cookie)).toEqual([]);
    expect((await api("/sites")).status).toBe(401);
  });

  it("deletes the sites of a removed domain", async () => {
    const t = await makeTemplate(b, "B template");
    await addSite(b, { host: "coywolf.com", template_id: t });
    expect(
      await deleteDomainWithoutLinks(env.DB, b, {
        userId: owner.userId,
        now: Date.now(),
        ua: null,
      }),
    ).toBe(true);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM sites").first<number>("n");
    expect(left).toBe(0);
  });
});
