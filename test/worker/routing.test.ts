import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { isReservedSlug, RESERVED_SEGMENTS } from "../../shared/reserved";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import { adminOrigin, isLocalMode, primaryUrl } from "../../src/http/host";
import { resetDb, seedDomain, seedLink } from "./helpers/db";

const PRIMARY = "https://links.example.com";
const OTHER = "https://two.example.net";

const get = (url: string, init?: RequestInit) =>
  exports.default.fetch(url, { redirect: "manual", ...init });

describe("routing", () => {
  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    await seedDomain({ hostname: "two.example.net" });
  });

  describe("unknown host", () => {
    for (const path of ["/", "/abc", "/login", "/admin", "/api/v1/links", "/yourls-api.php"]) {
      it(`returns 404 for ${path}`, async () => {
        const res = await get(`https://unknown.example.org${path}`);
        expect(res.status).toBe(404);
      });
    }

    it("still answers /_health", async () => {
      expect((await get("https://unknown.example.org/_health")).status).toBe(200);
    });
  });

  describe("sign-in and admin on other domains (spec section 17)", () => {
    for (const path of ["/login", "/admin", "/admin/x?y=1", "/admin/api/me"]) {
      it(`redirects ${path} to the primary domain`, async () => {
        const res = await get(`${OTHER}${path}`);
        expect(res.status).toBe(302);
        expect(res.headers.get("Location")).toBe(`${PRIMARY}${path}`);
      });
    }
  });

  describe("admin shell", () => {
    it("serves the shell with security headers on the primary domain", async () => {
      for (const path of ["/login", "/admin", "/admin/links/new"]) {
        const res = await get(`${PRIMARY}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
        expect(await res.text()).toContain('<div id="app">');
        const csp = res.headers.get("Content-Security-Policy") ?? "";
        expect(csp).toContain("script-src 'self'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).not.toMatch(/https?:/);
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("Permissions-Policy")).toContain("publickey-credentials-get=(self)");
      }
    });

    it("serves the shell before a primary domain row exists (first run)", async () => {
      await resetDb();
      expect((await get(`${PRIMARY}/admin/setup`)).status).toBe(200);
    });

    it("refuses other methods on the shell", async () => {
      expect((await get(`${PRIMARY}/admin`, { method: "POST" })).status).toBe(405);
    });
  });

  describe("reserved paths in another case", () => {
    it("redirects to the lowercase path", async () => {
      const res = await get(`${PRIMARY}/Admin/links?q=1`);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/admin/links?q=1");
      expect((await get(`${OTHER}/LOGIN`)).headers.get("Location")).toBe("/login");
    });
  });

  describe("root (spec section 17)", () => {
    it("redirects with the configured status and URL", async () => {
      for (const status of [301, 302] as const) {
        await resetDb();
        await seedDomain({
          hostname: "two.example.net",
          root_mode: "redirect",
          root_url: "https://example.com/home",
          root_status: status,
        });
        const res = await get(`${OTHER}/`);
        expect(res.status).toBe(status);
        expect(res.headers.get("Location")).toBe("https://example.com/home");
        expect(res.headers.get("Cache-Control")).toBeNull();
      }
    });

    it("shows the 404 page when the root mode is not_found, even with redirect_root", async () => {
      await resetDb();
      await seedDomain({ hostname: "two.example.net", not_found_mode: "redirect_root" });
      const res = await get(`${OTHER}/`);
      expect(res.status).toBe(404);
    });
  });

  describe("not found", () => {
    it("shows a 404 page with similar slugs on the same domain", async () => {
      const domainId = (await env.DB.prepare(
        "SELECT id FROM domains WHERE hostname = 'two.example.net'",
      ).first<number>("id")) as number;
      const primaryId = (await env.DB.prepare(
        "SELECT id FROM domains WHERE hostname = 'links.example.com'",
      ).first<number>("id")) as number;
      await seedLink(domainId, "launch-2026", "https://example.com/a");
      await seedLink(domainId, "launch-notes", "https://example.com/b");
      await seedLink(domainId, "lau-deleted", "https://example.com/c", { deleted_at: 1 });
      await seedLink(primaryId, "launch-other", "https://example.com/d");
      const res = await get(`${OTHER}/lau`);
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain("/launch-2026");
      expect(html).toContain("/launch-notes");
      expect(html).not.toContain("lau-deleted");
      expect(html).not.toContain("launch-other");
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    });

    it("shows no list for a request shorter than 3 characters", async () => {
      const res = await get(`${OTHER}/la`);
      expect(await res.text()).not.toContain("Similar links");
    });

    it("escapes nothing it does not show: a bad slug gets a plain 404 page", async () => {
      const res = await get(`${OTHER}/%3Cscript%3E`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("<script>");
    });

    it("redirects to the root when the domain says redirect_root", async () => {
      await resetDb();
      await seedDomain({ hostname: "two.example.net", not_found_mode: "redirect_root" });
      const res = await get(`${OTHER}/nothing-here`);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/");
    });

    it("refuses methods other than GET and HEAD on link paths", async () => {
      expect((await get(`${OTHER}/abc`, { method: "POST" })).status).toBe(405);
    });
  });

  describe("reserved files", () => {
    it("serves robots.txt", async () => {
      const res = await get(`${OTHER}/robots.txt`);
      expect(res.status).toBe(200);
      const text = await res.text();
      for (const path of ["/admin", "/login", "/api", "/yourls-api.php"]) {
        expect(text).toContain(`Disallow: ${path}\n`);
      }
    });

    it("returns 404 for favicon.ico", async () => {
      expect((await get(`${OTHER}/favicon.ico`)).status).toBe(404);
    });
  });
});

describe("reserved list", () => {
  it("reports every entry as reserved, in lower, upper, and mixed case", () => {
    for (const r of RESERVED_SEGMENTS) {
      expect(isReservedSlug(r)).toBe(true);
      expect(isReservedSlug(r.toUpperCase())).toBe(true);
      expect(isReservedSlug(r.replace(/^./, (c) => c.toUpperCase()))).toBe(true);
    }
    expect(isReservedSlug("")).toBe(true);
    expect(isReservedSlug("admins")).toBe(false);
  });
});

describe("local mode", () => {
  const localEnv = { ...env, PRIMARY_DOMAIN: "localhost" } as AppEnv;
  const prodEnv = env as AppEnv;

  it("is on only for localhost names", () => {
    expect(isLocalMode(localEnv)).toBe(true);
    expect(isLocalMode({ ...env, PRIMARY_DOMAIN: "dev.localhost" } as AppEnv)).toBe(true);
    expect(isLocalMode(prodEnv)).toBe(false);
    expect(isLocalMode({ ...env, PRIMARY_DOMAIN: "localhost.example.com" } as AppEnv)).toBe(false);
  });

  it("uses the request origin for the admin only in local mode", () => {
    expect(adminOrigin(localEnv, new URL("http://localhost:8787/admin"))).toBe(
      "http://localhost:8787",
    );
    expect(adminOrigin(prodEnv, new URL("http://links.example.com:8787/admin"))).toBe(PRIMARY);
  });

  it("redirects other local domains to the primary with the same port", async () => {
    await resetDb();
    await seedDomain({ hostname: "two.localhost" });
    expect(primaryUrl(localEnv, new URL("http://two.localhost:8787/login?a=1"))).toBe(
      "http://localhost:8787/login?a=1",
    );
    const res = await handleRequest(
      new Request("http://two.localhost:8787/admin"),
      localEnv,
      createExecutionContext(),
    );
    expect(res.headers.get("Location")).toBe("http://localhost:8787/admin");
  });
});
