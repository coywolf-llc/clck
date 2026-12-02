import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

// The admin builds to dist/admin. Nothing is written to the root of dist/, so no
// static file can take the place of a slug (scripts/check-build.mjs checks this).
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/admin/",
  plugins: [preact()],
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
