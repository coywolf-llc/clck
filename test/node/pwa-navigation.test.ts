import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isShellNavigation } from "../../admin/src/pwa/navigation";

/**
 * The service worker of the installed app (docs/spec.md section 12): which navigations it
 * answers (network, and the kept shell only without a connection), and the options of
 * admin/vite.config.ts that keep it so.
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
    ]) {
      expect(isShellNavigation(navigation(path)), path).toBe(true);
    }
  });

  it("never takes the API, the files of the build, the app files, or the approval screen", () => {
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

  it("uses no name from outside the function (Workbox writes its source into sw.js)", () => {
    const source = isShellNavigation.toString();
    const body = source.slice(source.indexOf("{"));
    // Only its arguments, literals, and the methods of the regular expression.
    const names = new Set(body.match(/\b[A-Za-z_$][\w$]*\b/g));
    for (const name of [
      "request",
      "url",
      "sameOrigin",
      "mode",
      "navigate",
      "test",
      "pathname",
      "return",
      "admin",
      "api",
      "assets",
      "workers",
      "oauth",
      "authorize",
      "sw",
      "js",
      "manifest",
      "webmanifest",
    ]) {
      names.delete(name);
    }
    expect([...names]).toEqual([]);
  });
});

describe("the service worker options (admin/vite.config.ts)", () => {
  const config = readFileSync("admin/vite.config.ts", "utf8");

  it("waits for the person's Update, as in the other Coywolf apps", () => {
    expect(config).toContain('registerType: "prompt"');
    expect(config).toContain("clientsClaim: true");
    expect(config).not.toMatch(/skipWaiting\s*:/);
    expect(config).toContain("injectRegister: false");
  });

  it("answers navigations from the network, and keeps no answer of the API", () => {
    // The plugin's default would answer every navigation with the kept shell.
    expect(config).toContain("navigateFallback: null");
    expect(config).toContain("directoryIndex: null");
    expect(config).toContain("urlPattern: isShellNavigation");
    expect(config).toContain('handler: "NetworkOnly"');
    expect(config).toContain('precacheFallback: { fallbackURL: "/admin/index.html" }');
    // One runtime rule only: no cache strategy for any other request.
    expect(config.match(/urlPattern:/g)).toHaveLength(1);
    expect(config).not.toMatch(/CacheFirst|StaleWhileRevalidate|NetworkFirst/);
    expect(config).toContain(
      'globPatterns: ["**/*.{js,css,html}", "assets/*-latin-wght-normal-*.woff2"]',
    );
  });

  it("keeps the service worker in /admin/, in one file", () => {
    expect(config).toContain('scope: "/admin/"');
    expect(config).toContain('filename: "sw.js"');
    expect(config).toContain("inlineWorkboxRuntime: true");
    expect(config).toContain('base: "/admin/"');
  });
});
