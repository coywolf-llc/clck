import { existsSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import preact from "@preact/preset-vite";
import { defineConfig } from "vitest/config";

// Test-only values. They are not used anywhere else. PRIMARY_DOMAIN is set here too,
// so that a local .dev.vars (PRIMARY_DOMAIN=localhost) does not change the tests.
const testSecrets = {
  PRIMARY_DOMAIN: "links.example.com",
  SESSION_SECRET: "test-session-secret-0123456789abcdef",
  ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
  SETUP_TOKEN: "test-setup-token",
};

export default defineConfig(async () => {
  const migrations = existsSync("./migrations") ? await readD1Migrations("./migrations") : [];
  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                bindings: { ...testSecrets, TEST_MIGRATIONS: migrations },
                // A stand-in for the built admin, so tests do not need `npm run build`.
                assets: { directory: "./test/fixtures/dist", binding: "ASSETS" },
              },
            }),
          ],
          test: {
            name: "worker",
            include: ["test/worker/**/*.test.ts"],
            setupFiles: ["./test/worker/setup.ts"],
          },
        },
        {
          test: {
            name: "node",
            include: ["test/node/**/*.test.ts"],
            environment: "node",
          },
        },
        {
          plugins: [preact()],
          test: {
            name: "admin",
            include: ["admin/test/**/*.test.tsx"],
            environment: "happy-dom",
            environmentOptions: { happyDOM: { url: "https://links.example.com/" } },
          },
        },
      ],
    },
  };
});
