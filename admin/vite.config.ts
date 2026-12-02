import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// The admin builds to dist/admin. Nothing is written to the root of dist/, so no
// static file can take the place of a slug (scripts/check-build.mjs checks this).
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/admin/",
  plugins: [preact()],
  // The YOURLS import runs in a module Web Worker. Vite writes it as a file of
  // dist/admin/assets/ (never inline as a blob: or data: URL; scripts/check-build.mjs checks).
  worker: { format: "es" },
  build: {
    outDir: fileURLToPath(new URL("../dist/admin", import.meta.url)),
    emptyOutDir: true,
    assetsDir: "assets",
    modulePreload: { polyfill: false },
  },
});
