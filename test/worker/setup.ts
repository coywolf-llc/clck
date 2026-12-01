import { applyD1Migrations, env } from "cloudflare:test";

// Applies the migrations to the local test database before the tests in each file.
await applyD1Migrations(
  env.DB,
  (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS,
);

type D1Migration = { name: string; queries: string[] };
