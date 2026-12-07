import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isShellNavigation } from "../../admin/src/pwa/navigation";

/**
 * The service worker of the installed app (docs/spec.md section 12): which navigations it
 * answers (network, and the kept shell only without a connection), and the source
 * (admin/src/pwa/sw.ts) and the options (admin/vite.config.ts) that keep it so.
 */

const ORIGIN = "https://links.example.com";

function navigation(path: string, mode: Request["mode"] = "navigate", origin = ORIGIN) {
  const url = new URL(path, origin);
  return {
    request: { mode } as Request,
    url,
    sameOrigin: url.origin === ORIGIN,
  };
}

describe("the navigation rule of the service worker", () => {
  it("takes the screens of the admin", () => {
    for (const path of [
      "/admin/",
      "/admin/links",
      "/admin/links/new",
      "/admin/links/12/stats?from=2026-01-01",
      "/admin/links/12/report",
      "/admin/account",
      "/admin/apps",
      "/admin/setup",
      "/admin/invite",
      "/admin/oauth/other",
      "/admin/apiary",
      "/admin/sw.jsx",
      "/admin/shares",
    ]) {
      expect(isShellNavigation(navigation(path)), path).toBe(true);
    }
  });

  it("never takes the API, the files of the build, the app files, the approval screen, or a share", () => {
    for (const path of [
      "/admin/api/me",
      "/admin/api",
      "/admin/assets/index-AbC123.js",
      "/admin/workers/import-worker-AbC123.js",
      "/admin/sw.js",
      "/admin/manifest.webmanifest",
      // The approval screen of an app always comes from the network, never from a cache.
      "/admin/oauth/authorize",
      "/admin/oauth/authorize?client_id=x&state=y",
      "/admin/oauth/authorize/",
      // The share target: its answer says whether the browser started the share.
      "/admin/share",
      "/admin/share?text=Look+https%3A%2F%2Fexample.com",
    ]) {
      expect(isShellNavigation(navigation(path)), path).toBe(false);
    }
  });

  it("never takes a short link, the sign-in page, or a path outside /admin/", () => {
    // The scope of the service worker is /admin/, so the browser never sends it these. The
    // rule refuses them too.
    for (const path of ["/abc", "/admin", "/administrator", "/login", "/", "/api/v1/links"]) {
      expect(isShellNavigation(navigation(path)), path).toBe(false);
    }
  });

  it("takes only navigations of this origin", () => {
    expect(isShellNavigation(navigation("/admin/links", "cors"))).toBe(false);
    expect(isShellNavigation(navigation("/admin/links", "no-cors"))).toBe(false);
    expect(isShellNavigation(navigation("/admin/links", "navigate", "https://other.example"))).toBe(
      false,
    );
  });
});

describe("the service worker (admin/src/pwa/sw.ts)", () => {
  const sw = readFileSync("admin/src/pwa/sw.ts", "utf8");
  const code = sw.replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, "");

  it("waits for the person's Update, as in the other Coywolf apps", () => {
    expect(code.match(/skipWaiting\(/g)).toHaveLength(1);
    expect(code).toContain('if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();');
    expect(code).toContain("clientsClaim();");
  });

  it("puts the navigation routes before the precache, so the precache never answers one", () => {
    const shell = code.indexOf("registerRoute(\n  isShellNavigation,");
    const other = code.indexOf('sameOrigin && request.mode === "navigate"');
    const precache = code.indexOf("precacheAndRoute(");
    expect(shell).toBeGreaterThan(0);
    expect(other).toBeGreaterThan(shell);
    expect(precache).toBeGreaterThan(other);
    expect(code).toContain("new PrecacheFallbackPlugin({ fallbackURL: SHELL_URL })");
    expect(code.match(/registerRoute\(/g)).toHaveLength(2);
    expect(code.match(/new NetworkOnly\(/g)).toHaveLength(2);
  });

  it("answers from the precache only the exact address of a build file", () => {
    // Not `/admin/` (the update check reads it from the network) and not `/admin/index`.
    expect(code).toContain(
      'precacheAndRoute(self.__WB_MANIFEST, { directoryIndex: "", cleanURLs: false });',
    );
    // No other cache: no answer of the API is ever kept.
    expect(code).not.toMatch(/CacheFirst|StaleWhileRevalidate|NetworkFirst|caches\.open/);
  });
});

describe("the service worker options (admin/vite.config.ts)", () => {
  const config = readFileSync("admin/vite.config.ts", "utf8");

  it("builds admin/src/pwa/sw.ts into one file, /admin/sw.js with the scope /admin/", () => {
    expect(config).toContain('strategies: "injectManifest"');
    expect(config).toContain('srcDir: "src/pwa"');
    expect(config).toContain('filename: "sw.ts"');
    expect(config).toContain('rollupFormat: "iife"');
    expect(config).toContain('scope: "/admin/"');
    expect(config).toContain('base: "/admin/"');
    expect(config).toContain("injectRegister: false");
  });

  it("keeps the files of the build only", () => {
    expect(config).toContain(
      'globPatterns: ["**/*.{js,css,html}", "assets/*-latin-wght-normal-*.woff2"]',
    );
  });
});
