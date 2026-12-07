import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { buildProblems } from "../../scripts/check-build.mjs";
// @ts-expect-error plain JavaScript module without types
import { ASSET_HEADERS, ASSET_HEADERS_FILE } from "../../scripts/lib/asset-headers.mjs";

/**
 * The check of every `npm run build` (scripts/check-build.mjs): what the build may write to
 * dist/, and the cache headers of the hashed files of /admin/assets/.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WORKER = "import-worker-AbC123.js";

const MANIFEST_LINK = '<link rel="manifest" href="/admin/manifest.webmanifest">';

/** The icons of a manifest that passes: `any` and `maskable`, 192 and 512 px, hashed. */
const ICONS = [
  ["any", "192x192", "clck-icon-any-192x192-AbCd1234.png"],
  ["any", "512x512", "clck-icon-any-512x512-AbCd1234.png"],
  ["maskable", "192x192", "clck-icon-maskable-192x192-AbCd1234.png"],
  ["maskable", "512x512", "clck-icon-maskable-512x512-AbCd1234.png"],
] as const;

/** The share target of "Share to CLCK". */
const SHARE_TARGET = {
  action: "/admin/share",
  method: "POST",
  enctype: "application/x-www-form-urlencoded",
  params: { title: "title", text: "text", url: "url" },
};

/** A manifest that passes, with `change` applied. */
function manifest(change: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "/admin/",
    name: "CLCK",
    start_url: "/admin/",
    scope: "/admin/",
    display: "standalone",
    icons: ICONS.map(([purpose, sizes, file]) => ({
      src: `/admin/assets/${file}`,
      sizes,
      type: "image/png",
      purpose,
    })),
    shortcuts: [{ name: "New link", url: "/admin/links/new" }],
    share_target: SHARE_TARGET,
    ...change,
  });
}

/** The parts of a built sw.js (admin/src/pwa/sw.ts, minified) that the check reads. */
function serviceWorker(precache: string[] = ["index.html", "assets/index-AbC123.js"]): string {
  const entries = precache.map((url) => `{"revision":null,"url":"${url}"}`).join(",");
  return (
    "X=`/admin/index.html`;function Z({request:e,url:t,sameOrigin:n}){return n&&" +
    "e.mode===`navigate`&&" +
    "/^\\/admin\\/(?!(?:api|assets|workers|oauth\\/authorize)(?:\\/|$))/.test(t.pathname)}" +
    "self.addEventListener(`message`,e=>{e.data?.type===`SKIP_WAITING`&&self.skipWaiting()});" +
    "R(Z,new Y({plugins:[new J({fallbackURL:X})]}));" +
    `Q([${entries}],{directoryIndex:\`\`,cleanURLs:!1});`
  );
}

/** A small build that passes, in a temporary folder. `change` edits it before the check. */
function problemsOf(change: (dist: string) => void = () => {}): string[] {
  const dist = mkdtempSync(join(tmpdir(), "clck-dist-"));
  dirs.push(dist);
  mkdirSync(join(dist, "admin/assets"), { recursive: true });
  mkdirSync(join(dist, "admin/workers"), { recursive: true });
  writeFileSync(join(dist, "admin/index.html"), `<!doctype html>${MANIFEST_LINK}`);
  writeFileSync(
    join(dist, "admin/assets/index-AbC123.js"),
    `new Worker(new URL("/admin/workers/${WORKER}", import.meta.url), { type: "module" });`,
  );
  for (const [, , file] of ICONS) writeFileSync(join(dist, "admin/assets", file), "png");
  writeFileSync(join(dist, "admin/workers", WORKER), "self.onmessage = () => {};");
  writeFileSync(join(dist, "admin/sw.js"), serviceWorker());
  writeFileSync(join(dist, "admin/manifest.webmanifest"), manifest());
  writeFileSync(join(dist, ASSET_HEADERS_FILE as string), ASSET_HEADERS as string);
  change(dist);
  return buildProblems(pathToFileURL(`${dist}/`)) as string[];
}

describe("the check of the admin build", () => {
  it("passes a build with admin/ and the _headers file", () => {
    expect(problemsOf()).toEqual([]);
  });

  it("gives the hashed files nosniff and no long cache (Cloudflare adds it to a 404 too)", () => {
    expect(ASSET_HEADERS_FILE).toBe("_headers");
    expect(ASSET_HEADERS).toBe("/admin/assets/*\n  X-Content-Type-Options: nosniff\n");
    expect(ASSET_HEADERS).not.toMatch(/cache-control/i);
    // One rule only: its path does not match the admin shell or a worker file.
    const paths = (ASSET_HEADERS as string).split("\n").filter((line) => /^\S/.test(line));
    expect(paths).toEqual(["/admin/assets/*"]);
    // The build writes the same text, and only /admin/assets/ is served without the Worker.
    const config = readFileSync("admin/vite.config.ts", "utf8");
    expect(config).toContain(
      "writeFileSync(new URL(ASSET_HEADERS_FILE as string, dist), ASSET_HEADERS",
    );
    expect(readFileSync("wrangler.jsonc", "utf8")).toContain(
      '"run_worker_first": ["/*", "!/admin/assets/*"]',
    );
  });

  it("fails without the _headers file, and with another text in it", () => {
    expect(problemsOf((dist) => rmSync(join(dist, "_headers")))).toEqual([
      "dist/_headers is missing.",
    ]);
    const CACHE = "  Cache-Control: public, max-age=31536000, immutable\n";
    for (const text of [
      // A long cache, which Cloudflare would add to a 404 of a missing file too.
      `${ASSET_HEADERS}${CACHE}`,
      `/admin/assets/*\n${CACHE}  X-Content-Type-Options: nosniff\n`,
      // Without nosniff.
      (ASSET_HEADERS as string).replace("  X-Content-Type-Options: nosniff\n", ""),
      // An extra rule, another path, an extra header.
      `${ASSET_HEADERS}/*\n${CACHE}`,
      (ASSET_HEADERS as string).replace("/admin/assets/*", "/admin/*"),
      `${ASSET_HEADERS}  X-Frame-Options: DENY\n`,
      "",
    ]) {
      expect(problemsOf((dist) => writeFileSync(join(dist, "_headers"), text))).toEqual([
        "dist/_headers must be exactly the text of scripts/lib/asset-headers.mjs.",
      ]);
    }
  });

  it("fails for any other file or folder at the root of dist/", () => {
    for (const name of ["_redirects", "robots.txt", "spring", "index.html"]) {
      expect(problemsOf((dist) => writeFileSync(join(dist, name), "x"))).toEqual([
        `dist/ must hold only admin/ and _headers. Found: ${name}`,
      ]);
    }
    expect(problemsOf((dist) => mkdirSync(join(dist, "assets")))[0]).toContain("Found: assets");
  });

  it("still fails for a worker file outside workers/ and for an extra file in admin/", () => {
    expect(
      problemsOf((dist) => writeFileSync(join(dist, "admin/assets/import-worker-x.js"), "")),
    ).toContain("dist/admin/assets/import-worker-x.js: a worker file outside workers/.");
    expect(problemsOf((dist) => writeFileSync(join(dist, "admin/_headers"), ""))[0]).toContain(
      "dist/admin/ must hold assets/, index.html, manifest.webmanifest, sw.js, and workers/.",
    );
  });
});

describe("the check of the files of the installed app", () => {
  const MUST_HOLD =
    "dist/admin/ must hold assets/, index.html, manifest.webmanifest, sw.js, and workers/.";

  it("fails without sw.js or the manifest, and with a file of Workbox next to sw.js", () => {
    expect(problemsOf((dist) => rmSync(join(dist, "admin/sw.js")))[0]).toContain(MUST_HOLD);
    expect(problemsOf((dist) => rmSync(join(dist, "admin/manifest.webmanifest")))[0]).toContain(
      MUST_HOLD,
    );
    // inlineWorkboxRuntime: no workbox-*.js, and the page registers the service worker itself.
    for (const name of ["workbox-AbC123.js", "registerSW.js", "sw.js.map"]) {
      expect(problemsOf((dist) => writeFileSync(join(dist, "admin", name), ""))[0]).toContain(
        MUST_HOLD,
      );
    }
  });

  it("fails when the shell has no link to the manifest", () => {
    expect(
      problemsOf((dist) => writeFileSync(join(dist, "admin/index.html"), "<!doctype html>")),
    ).toEqual(["dist/admin/index.html: no link to /admin/manifest.webmanifest."]);
  });

  it("fails for a service worker that loads a script or keeps other files", () => {
    const sw = (dist: string, text: string) => writeFileSync(join(dist, "admin/sw.js"), text);
    expect(
      problemsOf((dist) => sw(dist, `importScripts("workbox-AbC123.js");${serviceWorker()}`)),
    ).toEqual(["dist/admin/sw.js: uses importScripts()"]);
    for (const url of ["/admin/api/me", "https://cdn.example/x.js", "manifest.webmanifest"]) {
      expect(
        problemsOf((dist) => sw(dist, serviceWorker(["index.html", url]))),
        url,
      ).toEqual([`dist/admin/sw.js: a precache entry outside the build files: ${url}`]);
    }
    expect(problemsOf((dist) => sw(dist, serviceWorker(["assets/index-AbC123.js"])))).toEqual([
      "dist/admin/sw.js: index.html is not in the precache.",
    ]);
    // The import worker file may be kept.
    expect(
      problemsOf((dist) => sw(dist, serviceWorker(["index.html", `workers/${WORKER}`]))),
    ).toEqual([]);
  });

  it("fails for a service worker that takes over without the person's Update", () => {
    expect(
      problemsOf((dist) =>
        writeFileSync(
          join(dist, "admin/sw.js"),
          `self.addEventListener("install",()=>self.skipWaiting());${serviceWorker()}`,
        ),
      ),
    ).toEqual(["dist/admin/sw.js: must call skipWaiting() only for the SKIP_WAITING message."]);
  });

  it("fails for a service worker without the navigation rule of the admin", () => {
    expect(
      problemsOf((dist) =>
        writeFileSync(
          join(dist, "admin/sw.js"),
          serviceWorker().replace("X=`/admin/index.html`;", ""),
        ),
      ),
    ).toEqual(["dist/admin/sw.js: the navigation rule of admin/src/pwa/navigation.ts is missing."]);
  });

  it("fails for a precache that answers more than the exact address of a file", () => {
    for (const options of [
      "{}",
      "{directoryIndex:``}",
      "{directoryIndex:`index.html`,cleanURLs:!1}",
    ]) {
      expect(
        problemsOf((dist) =>
          writeFileSync(
            join(dist, "admin/sw.js"),
            serviceWorker().replace("{directoryIndex:``,cleanURLs:!1}", options),
          ),
        ),
        options,
      ).toEqual([
        "dist/admin/sw.js: the precache must answer exact addresses only (directoryIndex, cleanURLs).",
      ]);
    }
  });

  it("fails for a service worker whose precache route comes before the navigation route", () => {
    const precache = /Q\(\[[^\]]*\],\{directoryIndex:``,cleanURLs:!1\}\);/;
    const sw = serviceWorker();
    const call = sw.match(precache)?.[0] ?? "";
    expect(call).not.toBe("");
    expect(
      problemsOf((dist) => writeFileSync(join(dist, "admin/sw.js"), call + sw.replace(call, ""))),
    ).toEqual(["dist/admin/sw.js: the navigation route must come before the precache."]);
  });

  it("fails for a manifest with another scope, an icon that is not hashed, or any maskable", () => {
    const write = (dist: string, change: Record<string, unknown>) =>
      writeFileSync(join(dist, "admin/manifest.webmanifest"), manifest(change));
    expect(problemsOf((dist) => write(dist, { scope: "/" }))).toEqual([
      "dist/admin/manifest.webmanifest: scope must be /admin/.",
    ]);
    expect(problemsOf((dist) => write(dist, { start_url: "/" }))).toEqual([
      "dist/admin/manifest.webmanifest: start_url must be /admin/.",
    ]);
    expect(problemsOf((dist) => write(dist, { display: "browser" }))).toEqual([
      "dist/admin/manifest.webmanifest: display must be standalone.",
    ]);
    expect(
      problemsOf((dist) => writeFileSync(join(dist, "admin/manifest.webmanifest"), "{ not json")),
    ).toEqual(["dist/admin/manifest.webmanifest: not JSON."]);
    const icons = ICONS.map(([purpose, sizes, file]) => ({
      src: `/admin/assets/${file}`,
      sizes,
      purpose,
    }));
    const unhashed = [{ ...icons[0], src: "/admin/icon-192.png" }, ...icons.slice(1)];
    expect(problemsOf((dist) => write(dist, { icons: unhashed }))).toEqual([
      "dist/admin/manifest.webmanifest: an icon that is not a hashed file of /admin/assets/: /admin/icon-192.png",
    ]);
    const both = [...icons, { ...icons[0], purpose: "any maskable" }];
    expect(problemsOf((dist) => write(dist, { icons: both }))).toEqual([
      'dist/admin/manifest.webmanifest: icon purpose must be "any" or "maskable": any maskable',
    ]);
    expect(problemsOf((dist) => write(dist, { icons: icons.slice(1) }))).toEqual([
      "dist/admin/manifest.webmanifest: no any 192x192 icon.",
    ]);
    expect(problemsOf((dist) => rmSync(join(dist, "admin/assets", ICONS[3][2])))).toEqual([
      `dist/admin/manifest.webmanifest: a missing icon: /admin/assets/${ICONS[3][2]}`,
    ]);
    expect(problemsOf((dist) => write(dist, { shortcuts: [{ name: "x", url: "/abc" }] }))).toEqual([
      "dist/admin/manifest.webmanifest: a shortcut outside /admin/: /abc",
    ]);
    const shareProblem =
      "dist/admin/manifest.webmanifest: share_target must be a form POST to /admin/share with the params title, text, and url.";
    for (const share_target of [
      undefined,
      { ...SHARE_TARGET, action: "/share" },
      { ...SHARE_TARGET, method: "GET" },
      { ...SHARE_TARGET, enctype: "multipart/form-data" },
      { ...SHARE_TARGET, params: { url: "url" } },
    ]) {
      expect(problemsOf((dist) => write(dist, { share_target }))).toEqual([shareProblem]);
    }
  });
});
