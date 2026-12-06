import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { isReservedSlug, RESERVED_SEGMENTS } from "../../shared/reserved";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import { adminOrigin, isLocalMode, primaryUrl } from "../../src/http/host";
import { editDistance, nearSlugs } from "../../src/routes/not-found";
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
    for (const path of [
      "/login",
      "/admin",
      "/admin/x?y=1",
      "/admin/api/me",
      "/admin/templates",
      "/admin/bio",
      // The report views (Phase 5, Task 8 and Task 9).
      "/admin/links/1/report",
      "/admin/links/1/report?from=2026-11-01&to=2026-11-30",
      "/admin/report",
      // The approval screen of an app and the Apps screen (Phase 6, Tasks 12 and 13).
      "/admin/oauth/authorize",
      "/admin/oauth/authorize?response_type=code&client_id=clck_app_x&state=a%26b",
      "/admin/apps",
    ]) {
      it(`redirects ${path} to the primary domain`, async () => {
        const res = await get(`${OTHER}${path}`);
        expect(res.status).toBe(302);
        expect(res.headers.get("Location")).toBe(`${PRIMARY}${path}`);
      });
    }
  });

  describe("admin shell", () => {
    it("serves the shell with security headers on the primary domain", async () => {
      for (const path of [
        "/login",
        "/admin",
        "/admin/links/new",
        "/admin/import",
        "/admin/templates",
        "/admin/bio",
        "/admin/links/1/report",
        "/admin/report",
        "/admin/oauth/authorize?response_type=code&client_id=clck_app_x",
        "/admin/apps",
      ]) {
        const res = await get(`${PRIMARY}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
        expect(await res.text()).toContain('<div id="app">');
        const csp = res.headers.get("Content-Security-Policy") ?? "";
        expect(csp).toContain("script-src 'self'");
        // The import screen's Web Worker is a same-origin file, never a blob: URL (Task 12).
        expect(csp).toContain("worker-src 'self'");
        expect(csp).not.toMatch(/worker-src[^;]*(blob|data):/);
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).not.toMatch(/https?:/);
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("Permissions-Policy")).toContain("publickey-credentials-get=(self)");
      }
    });

    it("serves the approval screen of an app so that no page can frame it or hold its window", async () => {
      // docs/plan-phase-6.md, "The approval screen" (Q172, Q181): clickjacking needs a frame,
      // and a handle to the window would let another site watch or move it.
      const res = await get(
        `${PRIMARY}/admin/oauth/authorize?response_type=code&client_id=clck_app_x&state=s`,
      );
      expect(res.status).toBe(200);
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
      expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
      // No cookie is set or read by the shell, and no CORS header is sent.
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      // Another case of the path is the reserved-path redirect to the lowercase path.
      const upper = await get(`${PRIMARY}/Admin/OAuth/Authorize?state=s`);
      expect(upper.status).toBe(302);
    });

    it("serves the import Web Worker through the Worker, with its own CSP (S2)", async () => {
      // A worker takes its CSP from its own response, not from the page. The file reads
      // raw dump bytes (IP columns too), so it may load and send nothing.
      const path = "/admin/workers/import-worker-Test_0-1.js";
      for (const method of ["GET", "HEAD"]) {
        const res = await get(`${PRIMARY}${path}`, { method });
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
        expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'");
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
        expect(await res.text()).toBe(
          method === "GET" ? "self.onmessage = (e) => self.postMessage(e.data);\n" : "",
        );
      }
      // Only a worker file of the build: no other name, no other folder, no path tricks.
      for (const bad of [
        "/admin/workers/other.js",
        "/admin/workers/import-worker-nope.js",
        "/admin/workers/import-worker-Test_0-1.js/x",
        "/admin/workers/import-worker-..%2Findex.js",
        "/admin/workers/",
      ]) {
        const res = await get(`${PRIMARY}${bad}`);
        expect(res.headers.get("Content-Type") ?? "", bad).not.toMatch(/javascript/);
      }
      expect((await get(`${PRIMARY}/admin/workers/import-worker-nope.js`)).status).toBe(404);
      expect((await get(`${PRIMARY}${path}`, { method: "POST" })).status).toBe(405);
      // The file is not in /admin/assets/, the only folder that is served without the Worker.
      expect((await get(`${PRIMARY}/admin/assets/import-worker-Test_0-1.js`)).status).toBe(404);
      // Another domain has no admin files.
      expect((await get(`${OTHER}${path}`)).status).toBe(302);
    });

    it("serves the service worker and the manifest of the installed app, with their own headers", async () => {
      const files = [
        {
          path: "/admin/sw.js",
          type: "text/javascript; charset=utf-8",
          csp: "default-src 'none'; connect-src 'self'",
          body: 'self.addEventListener("message", () => {});\n',
        },
        {
          path: "/admin/manifest.webmanifest",
          type: "application/manifest+json; charset=utf-8",
          csp: null,
          body: '{"id":"/admin/","name":"CLCK","start_url":"/admin/","scope":"/admin/","display":"standalone"}\n',
        },
      ];
      for (const file of files) {
        for (const method of ["GET", "HEAD"]) {
          const res = await get(`${PRIMARY}${file.path}`, { method });
          expect(res.status, `${method} ${file.path}`).toBe(200);
          expect(res.headers.get("Content-Type")).toBe(file.type);
          expect(res.headers.get("Content-Security-Policy")).toBe(file.csp);
          expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
          expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
          // A browser asks the Worker at each update check: a deploy or a rollback is seen.
          expect(res.headers.get("Cache-Control")).toBe("no-cache");
          expect(res.headers.get("Set-Cookie")).toBeNull();
          expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
          expect(await res.text()).toBe(method === "GET" ? file.body : "");
        }
        // The update check of the browser: an unchanged file gets 304 with no body.
        const etag = (await get(`${PRIMARY}${file.path}`)).headers.get("ETag");
        expect(etag, file.path).toBeTruthy();
        const same = await get(`${PRIMARY}${file.path}`, {
          headers: { "If-None-Match": etag ?? "" },
        });
        expect(same.status).toBe(304);
        expect(same.headers.get("Content-Type")).toBe(file.type);
        expect(same.headers.get("Cache-Control")).toBe("no-cache");
        expect(same.headers.get("ETag")).toBe(etag);
        expect(await same.text()).toBe("");
        for (const [method, tag] of [
          ["HEAD", etag ?? ""],
          ["GET", `W/${etag}`],
        ] as const) {
          const res = await get(`${PRIMARY}${file.path}`, {
            method,
            headers: { "If-None-Match": tag },
          });
          expect(res.status, `${method} ${tag}`).toBe(304);
          expect(await res.text()).toBe("");
        }
        const changed = await get(`${PRIMARY}${file.path}`, {
          headers: { "If-None-Match": '"another"' },
        });
        expect(changed.status).toBe(200);
        expect(await changed.text()).toBe(file.body);
        expect((await get(`${PRIMARY}${file.path}`, { method: "POST" })).status).toBe(405);
        // Another domain has no admin files: the admin is on the primary domain only.
        const other = await get(`${OTHER}${file.path}`);
        expect(other.status).toBe(302);
        expect(other.headers.get("Location")).toBe(`${PRIMARY}${file.path}`);
        expect((await get(`https://unknown.example.org${file.path}`)).status).toBe(404);
      }
      // Exact paths only: every other path of /admin/ is the shell, as before.
      for (const path of [
        "/admin/sw.js/x",
        "/admin/sw.json",
        "/admin/manifest.json",
        "/admin/manifest.webmanifest/x",
        "/login/sw.js",
      ]) {
        const res = await get(`${PRIMARY}${path}`);
        expect(res.status, path).toBe(200);
        expect(res.headers.get("Content-Type"), path).toBe("text/html; charset=utf-8");
      }
      // The service worker is in /admin/: its scope can never hold a short link.
      expect((await get(`${PRIMARY}/sw.js`)).headers.get("Content-Type") ?? "").not.toMatch(
        /javascript/,
      );
    });

    it("answers a build without the service worker or the manifest with 404, never the shell", async () => {
      const noFiles = {
        ...(env as unknown as AppEnv),
        ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
      } as unknown as AppEnv;
      for (const path of ["/admin/sw.js", "/admin/manifest.webmanifest"]) {
        const res = await handleRequest(
          new Request(`${PRIMARY}${path}`),
          noFiles,
          createExecutionContext(),
        );
        expect(res.status, path).toBe(404);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      }
    });

    it("answers a missing file of /admin/assets/ that reaches the Worker with 404 and no-store", async () => {
      // On Cloudflare a request for this folder never reaches the Worker (the
      // `!/admin/assets/*` pattern): Cloudflare answers a missing file itself. This is the
      // guard for a request that does reach the Worker (a changed run_worker_first, tests):
      // a browser must not keep it.
      for (const origin of [PRIMARY, OTHER, "https://unknown.example.org"]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await get(`${origin}/admin/assets/index-Missing0.js`, { method });
          expect(res.status, `${method} ${origin}`).toBe(404);
          expect(res.headers.get("Cache-Control")).toBe("no-store");
          expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
          expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
        }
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

    it("follows each root mode: redirect, bio, and not_found (Phase 4)", async () => {
      await resetDb();
      const id = await seedDomain({
        hostname: "two.example.net",
        root_url: "https://example.com/home",
        root_status: 302,
        not_found_mode: "redirect_root",
      });
      await env.DB.prepare(
        `INSERT INTO bio_pages (domain_id, title, published, created_at, updated_at)
         VALUES (?, 'Our links', 1, 1, 1)`,
      )
        .bind(id)
        .run();
      const mode = (m: string) =>
        env.DB.prepare("UPDATE domains SET root_mode = ? WHERE id = ?").bind(m, id).run();
      await mode("redirect");
      const redirect = await get(`${OTHER}/`);
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("Location")).toBe("https://example.com/home");
      await mode("bio");
      const bio = await get(`${OTHER}/`);
      expect(bio.status).toBe(200);
      expect(bio.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(await bio.text()).toContain('<h1 dir="auto">Our links</h1>');
      await mode("not_found");
      const notFound = await get(`${OTHER}/`);
      expect(notFound.status).toBe(404);
      expect(notFound.headers.get("Location")).toBeNull();
      // Without a published page, bio is the 404 page too, never the redirect to the root.
      await mode("bio");
      await env.DB.prepare("UPDATE bio_pages SET published = 0 WHERE domain_id = ?").bind(id).run();
      const unpublished = await get(`${OTHER}/`);
      expect(unpublished.status).toBe(404);
      expect(unpublished.headers.get("Location")).toBeNull();
    });
  });

  describe("not found", () => {
    async function domainIds(): Promise<{ domainId: number; primaryId: number }> {
      const id = (hostname: string) =>
        env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
          .bind(hostname)
          .first<number>("id") as Promise<number>;
      return { domainId: await id("two.example.net"), primaryId: await id("links.example.com") };
    }

    it("suggests the slug that a typo is near, on the same domain only", async () => {
      const { domainId, primaryId } = await domainIds();
      await seedLink(domainId, "launch", "https://example.com/a");
      await seedLink(domainId, "launch-2026", "https://example.com/b");
      await seedLink(domainId, "launhc", "https://example.com/c", { deleted_at: 1 });
      await seedLink(primaryId, "launcx", "https://example.com/d");
      const res = await get(`${OTHER}/laucnh`);
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain("Similar links");
      expect(html).toContain('<a href="/launch">/launch</a>');
      expect(html).not.toContain("launch-2026");
      expect(html).not.toContain("launhc");
      expect(html).not.toContain("launcx");
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    });

    it("does not suggest a link that no longer redirects, or the requested slug itself (Q125)", async () => {
      const { domainId } = await domainIds();
      const now = Date.now();
      await seedLink(domainId, "launch", "https://example.com/a", { expires_at: now - 1 });
      await seedLink(domainId, "launcj", "https://example.com/b", {
        max_clicks: 5,
        counted_clicks: 5,
      });
      await seedLink(domainId, "launck", "https://example.com/c", { expires_at: now + 3_600_000 });
      await seedLink(domainId, "launcl", "https://example.com/d", {
        max_clicks: 5,
        counted_clicks: 4,
      });
      // The expired link itself gets the not-found behavior, and is not suggested.
      const html = await (await get(`${OTHER}/launch`)).text();
      expect(html).toContain('<a href="/launck">/launck</a>');
      expect(html).toContain('<a href="/launcl">/launcl</a>');
      expect(html).not.toContain('href="/launch"');
      expect(html).not.toContain("launcj");
      // A link that is there but does not redirect for this request does not point to itself:
      // a bot gets the not-found behavior for a limited link.
      const bot = await get(`${OTHER}/launcl`, { headers: { "User-Agent": "curl/8.7.1" } });
      expect(bot.status).toBe(404);
      const page = await bot.text();
      expect(page).toContain('<a href="/launck">/launck</a>');
      expect(page).not.toContain('href="/launcl"');
    });

    it("does not list slugs that only share a prefix", async () => {
      const { domainId } = await domainIds();
      await seedLink(domainId, "launch-2026", "https://example.com/a");
      await seedLink(domainId, "launch-notes", "https://example.com/b");
      for (const path of ["/lau", "/launch", "/launch-", "/launch-zzzz"]) {
        const html = await (await get(`${OTHER}${path}`)).text();
        expect(html).not.toContain("Similar links");
        expect(html).not.toContain("launch-2026");
        expect(html).not.toContain("launch-notes");
      }
    });

    it("lists a slug for a 3-character request only when it is near", async () => {
      const { domainId } = await domainIds();
      await seedLink(domainId, "laud", "https://example.com/a");
      await seedLink(domainId, "launch", "https://example.com/b");
      const html = await (await get(`${OTHER}/lau`)).text();
      expect(html).toContain('<a href="/laud">/laud</a>');
      expect(html).not.toContain("launch");
    });

    it("shows at most 5 near slugs, best match first, compared in lowercase", () => {
      const candidates = ["launchab", "launcha", "launch", "LAUNCHB", "launchcd", "launchef"];
      expect(nearSlugs("Launch", candidates)).toEqual([
        "launch",
        "LAUNCHB",
        "launcha",
        "launchab",
        "launchcd",
      ]);
      expect(nearSlugs("launch", ["launch-2026", "lau"])).toEqual([]);
      expect(editDistance("laucnh", "launch", 2)).toBe(2);
      expect(editDistance("kitten", "sitting", 2)).toBe(3);
      expect(editDistance("abc", "abc", 2)).toBe(0);
    });

    it("shows no list for a request shorter than 3 characters", async () => {
      const { domainId } = await domainIds();
      await seedLink(domainId, "lab", "https://example.com/a");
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

    it("refuses methods other than GET, HEAD, and POST on link paths", async () => {
      const { domainId } = await domainIds();
      await seedLink(domainId, "abc", "https://example.com/abc");
      for (const method of ["PUT", "DELETE", "PATCH"]) {
        const res = await get(`${OTHER}/abc`, { method });
        expect(res.status, method).toBe(405);
        expect(res.headers.get("Allow")).toBe("GET, HEAD");
      }
      // POST is the password form (Phase 4): a link without a password gets 405 as before, and
      // a path that is not a link gets the not-found behavior of the domain.
      const post = await get(`${OTHER}/abc`, {
        method: "POST",
        headers: { Origin: OTHER, "Content-Type": "application/x-www-form-urlencoded" },
        body: "password=a-long-password",
      });
      expect(post.status).toBe(405);
      expect(post.headers.get("Allow")).toBe("GET, HEAD");
      expect((await get(`${OTHER}/nothing-here`, { method: "POST" })).status).toBe(404);
      expect((await get("https://unknown.example.org/abc", { method: "POST" })).status).toBe(404);
    });

    it("never looks up /login~ and /admin~ as links (Phase 4)", async () => {
      for (const path of ["/login~", "/admin~", "/LOGIN~", "/api~", "/_health~"]) {
        const res = await get(`${OTHER}${path}`);
        expect(res.status, path).toBe(404);
        expect(await res.text()).toContain("Link not found");
      }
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
