import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
// @ts-expect-error plain JavaScript module without types
import { ASSET_HEADERS, ASSET_HEADERS_FILE } from "../scripts/lib/asset-headers.mjs";
import { isShellNavigation } from "./src/pwa/navigation";

/**
 * Writes dist/_headers after the build: the headers of the hashed files of /admin/assets/
 * (scripts/lib/asset-headers.mjs). It is the one file of the build outside
 * dist/admin/, and Cloudflare never serves it as a file.
 */
function assetHeaders(): Plugin {
  return {
    name: "clck-asset-headers",
    apply: "build",
    closeBundle() {
      const dist = new URL("../dist/", import.meta.url);
      mkdirSync(dist, { recursive: true });
      writeFileSync(new URL(ASSET_HEADERS_FILE as string, dist), ASSET_HEADERS as string);
    },
  };
}

/**
 * Preloads the two fonts that every screen uses (the Latin files of Inter and Space Grotesk),
 * so the browser asks for them with the page, not after it has read the style sheet. Same
 * origin, so the admin CSP (`font-src 'self'`) allows them. `crossorigin` is needed on every
 * font preload, or the browser loads the font two times.
 */
function fontPreload(): Plugin {
  return {
    name: "clck-font-preload",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        return Object.keys(ctx.bundle ?? {})
          .filter((file) =>
            /^assets\/(?:inter|space-grotesk)-latin-wght-normal-[\w-]+\.woff2$/.test(file),
          )
          .sort()
          .map((file) => ({
            tag: "link",
            attrs: {
              rel: "preload",
              as: "font",
              type: "font/woff2",
              href: `/admin/${file}`,
              crossorigin: "",
            },
            injectTo: "head" as const,
          }));
      },
    },
  };
}

/** The color of the app icon and of the title bar of the installed app. */
const BRAND_COLOR = "#163592";

/**
 * The icons of the installed app (manifest `icons`). An `any` icon is the full-bleed art; a
 * `maskable` icon has the same art inside the safe zone, so a round or other mask does not cut
 * it. Never one icon with `any maskable`. The PNG files were made from clck-icon-full.svg and
 * clck-icon-maskable.svg (Chromium, at the size in the name). The apple-touch-icon of
 * index.html is the full-bleed 180 px file: iOS paints transparent corners black.
 */
const MANIFEST_ICONS = [
  { file: "clck-icon-any-192x192.png", sizes: "192x192", purpose: "any" },
  { file: "clck-icon-any-512x512.png", sizes: "512x512", purpose: "any" },
  { file: "clck-icon-maskable-192x192.png", sizes: "192x192", purpose: "maskable" },
  { file: "clck-icon-maskable-512x512.png", sizes: "512x512", purpose: "maskable" },
] as const;

/** The path of the manifest. It never changes, because a browser finds an update of it there. */
const MANIFEST_PATH = "/admin/manifest.webmanifest";

/**
 * Writes dist/admin/manifest.webmanifest, the web app manifest of the admin. The icons are
 * files of /admin/assets/ with a hash of their content in the name, as every file there has.
 * The manifest has a fixed name, and the Worker serves it (src/routes/admin-shell.ts).
 *
 * The scope is /admin/: a short link of the primary domain is never in the app, and the app
 * never opens a short link in its own window. `/login` is outside the scope too.
 */
function pwaManifest(): Plugin {
  const refs = new Map<string, string>();
  return {
    name: "clck-pwa-manifest",
    apply: "build",
    buildStart() {
      refs.clear();
      for (const icon of MANIFEST_ICONS) {
        const source = readFileSync(new URL(`./src/assets/${icon.file}`, import.meta.url));
        refs.set(icon.file, this.emitFile({ type: "asset", name: icon.file, source }));
      }
    },
    generateBundle() {
      const manifest = {
        id: "/admin/",
        name: "CLCK",
        short_name: "CLCK",
        description: "Make and manage short links, and read their reports.",
        start_url: "/admin/",
        scope: "/admin/",
        display: "standalone",
        theme_color: BRAND_COLOR,
        background_color: BRAND_COLOR,
        lang: "en",
        dir: "ltr",
        categories: ["productivity", "utilities"],
        prefer_related_applications: false,
        launch_handler: { client_mode: "navigate-existing" },
        handle_links: "preferred",
        icons: MANIFEST_ICONS.map((icon) => ({
          src: `/admin/${this.getFileName(refs.get(icon.file) as string)}`,
          sizes: icon.sizes,
          type: "image/png",
          purpose: icon.purpose,
        })),
        shortcuts: [
          { name: "New link", url: "/admin/links/new", description: "Make a short link." },
        ],
      };
      this.emitFile({
        type: "asset",
        fileName: "manifest.webmanifest",
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
    transformIndexHtml: {
      order: "post",
      handler: () => [
        { tag: "link", attrs: { rel: "manifest", href: MANIFEST_PATH }, injectTo: "head" as const },
      ],
    },
  };
}

// The admin builds to dist/admin. Nothing else is written to the root of dist/ but the
// `_headers` file, so no static file can take the place of a slug (scripts/check-build.mjs
// checks this).
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/admin/",
  plugins: [
    preact(),
    assetHeaders(),
    fontPreload(),
    pwaManifest(),
    // The service worker of the installed app (docs/spec.md section 12, "Install the admin
    // as an app"), as in the other Coywolf apps: vite-plugin-pwa, `registerType: "prompt"`,
    // and `clientsClaim` without `skipWaiting`. A new service worker waits until the person
    // selects "Update" (admin/src/pwa/UpdatePrompt.tsx), so an open tab keeps the files of its
    // own build. scripts/check-build.mjs checks the output.
    VitePWA({
      registerType: "prompt",
      // UpdatePrompt registers it, through `virtual:pwa-register/preact`.
      injectRegister: false,
      // pwaManifest() writes the manifest, with hashed icons.
      manifest: false,
      filename: "sw.js",
      scope: "/admin/",
      workbox: {
        clientsClaim: true,
        // One file: no workbox-*.js next to sw.js, and no importScripts().
        inlineWorkboxRuntime: true,
        cleanupOutdatedCaches: true,
        // The files of the build only, never an answer of the API. The fonts have many files,
        // one for each set of characters: only the Latin files, which every screen uses, are
        // kept. The import worker file (workers/) is a .js file too.
        globPatterns: ["**/*.{js,css,html}", "assets/*-latin-wght-normal-*.woff2"],
        // The plugin's default is "index.html": the kept shell would answer every navigation.
        navigateFallback: null,
        // Without this, Workbox answers /admin/ with the kept index.html.
        directoryIndex: null,
        // The navigation request starts while the service worker starts.
        navigationPreload: true,
        runtimeCaching: [
          {
            // A navigation of the admin: the network, and the kept shell only without a
            // connection (admin/src/pwa/navigation.ts).
            urlPattern: isShellNavigation,
            handler: "NetworkOnly",
            options: { precacheFallback: { fallbackURL: "/admin/index.html" } },
          },
        ],
      },
    }),
  ],
  // The YOURLS import runs in a module Web Worker. Vite writes it as a file (never inline as
  // a blob: or data: URL) of dist/admin/workers/, not of assets/: files of /admin/assets/
  // are served without the Worker, and a worker file needs the headers that the Worker
  // adds (its own CSP, src/routes/admin-shell.ts). scripts/check-build.mjs checks all of it.
  worker: {
    format: "es",
    rollupOptions: { output: { entryFileNames: "workers/[name]-[hash].js" } },
  },
  build: {
    outDir: fileURLToPath(new URL("../dist/admin", import.meta.url)),
    emptyOutDir: true,
    assetsDir: "assets",
    modulePreload: { polyfill: false },
  },
});
