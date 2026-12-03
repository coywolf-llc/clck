import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig, type Plugin } from "vite";
// @ts-expect-error plain JavaScript module without types
import { ASSET_HEADERS, ASSET_HEADERS_FILE } from "../scripts/lib/asset-headers.mjs";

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

// The admin builds to dist/admin. Nothing else is written to the root of dist/ but the
// `_headers` file, so no static file can take the place of a slug (scripts/check-build.mjs
// checks this).
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/admin/",
  plugins: [preact(), assetHeaders(), fontPreload()],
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
