import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
// @ts-expect-error plain JavaScript module without types
import * as cli from "../../scripts/import-yourls.mjs";
// @ts-expect-error plain JavaScript module without types
import * as rest from "../../scripts/lib/d1-rest.mjs";
// @ts-expect-error plain JavaScript module without types
import * as wc from "../../scripts/lib/wrangler-config.mjs";
import { fingerprint } from "../../shared/importers/fingerprint";
import type { ImportWriter, LinkWriteResult } from "../../shared/importers/types";
import {
  DEFAULT_SETTINGS,
  dryRun,
  fingerprintSettings,
  writeImport,
  type YourlsSettings,
} from "../../shared/importers/yourls/index";
import { LINK_RULE_CASES } from "../fixtures/link-rules";

/**
 * The command-line importer (docs/plan-phase-2.md, Task 13). The D1 `query` API is a fake
 * `fetch` that runs each request on a real local D1 database (wrangler's local runtime), so the
 * statements and their answers are real. `--local` writes to a local D1 database, and one test
 * compares it with an import of the same dump through the Worker's admin API.
 */

// Each local D1 and each run of the CLI starts a process. A slow CI runner can take more than
// the default 5 seconds for a test (or 10 for a hook).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const HOST = "links.example.com";
const TOKEN = "setup-token-SECRET-0123456789abcdef";
const ACCOUNT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6";
const DATABASE = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const BASIC_PATH = join("test", "fixtures", "yourls", "basic.sql");
const BASIC_BYTES = new Uint8Array(readFileSync(BASIC_PATH));
const BASIC = new TextDecoder().decode(BASIC_BYTES);
/** The IP addresses of basic.sql all start with one of these (documentation ranges). */
const IP_PARTS = ["192.0.2.", "198.51.100.", "203.0.113.", "2001:db8", "2001:0db8"];
const ARGS = [
  "--file",
  BASIC_PATH,
  "--domain",
  HOST,
  "--convert",
  "36",
  "--mysql-timezone",
  "UTC",
  "--reserved",
  "rename",
];
const MIGRATIONS = readdirSync("migrations")
  .filter((f) => f.endsWith(".sql"))
  .sort();

interface Stmt {
  bind(...values: unknown[]): Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ results?: unknown[]; meta: Record<string, unknown> }>;
}
interface Db {
  prepare(sql: string): Stmt;
  batch(statements: Stmt[]): Promise<{ results: unknown[]; meta: Record<string, unknown> }[]>;
}

/** Tables in an order that respects foreign keys when rows are deleted. */
const TABLES = [
  "clicks",
  "salts",
  "daily_link_stats",
  "daily_dim_stats",
  "daily_domain_stats",
  "link_totals",
  "write_usage",
  "import_runs",
  "invite_domains",
  "invites",
  "user_domains",
  "link_tags",
  "destination_history",
  "links",
  "api_tokens",
  "settings",
  "auth_challenges",
  "auth_events",
  "trusted_browsers",
  "sessions",
  "recovery_codes",
  "totp",
  "passkeys",
  "users",
  "domains",
];

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clck-import-cli-"));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A local D1 database (the runtime of `wrangler dev`) in a folder of its own. */
async function localD1(path: string): Promise<{ db: Db; dispose: () => Promise<void> }> {
  const proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path },
    remoteBindings: false,
  });
  return { db: proxy.env.DB as unknown as Db, dispose: () => proxy.dispose() };
}

async function migrate(db: Db, upTo = "9999"): Promise<void> {
  for (const file of MIGRATIONS.filter((f) => f.slice(0, 4) <= upTo)) {
    const statements = unstable_splitSqlQuery(readFileSync(join("migrations", file), "utf8"));
    await db.batch(statements.map((sql: string) => db.prepare(sql)));
  }
}

async function seedDomain(db: Db, hostname = HOST, caseSensitive = 0): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO domains (hostname, is_primary, case_sensitive, root_mode, root_status,
         not_found_mode, default_status, created_at)
       VALUES (?1, ?2, ?3, 'not_found', 302, 'page', 301, ?4) RETURNING id`,
    )
    .bind(hostname, hostname === HOST ? 1 : 0, caseSensitive, Date.now())
    .first<{ id: number }>();
  if (!row) throw new Error("seedDomain failed");
  return row.id;
}

async function rows<T = Record<string, unknown>>(db: Db, sql: string, ...params: unknown[]) {
  return (
    await db
      .prepare(sql)
      .bind(...params)
      .all<T>()
  ).results;
}

/** Every row that an import writes for a domain, without the columns that hold a time. */
async function snapshot(db: Db, domainId: number) {
  const strip = (list: Record<string, unknown>[], keys: string[]) =>
    list.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k))));
  return {
    links: strip(await rows(db, "SELECT * FROM links WHERE domain_id = ?1 ORDER BY id", domainId), [
      "created_by",
      "updated_at",
    ]),
    link_totals: await rows(
      db,
      "SELECT * FROM link_totals WHERE domain_id = ?1 ORDER BY link_id",
      domainId,
    ),
    daily_link_stats: await rows(
      db,
      "SELECT * FROM daily_link_stats WHERE domain_id = ?1 ORDER BY link_id, day",
      domainId,
    ),
    daily_dim_stats: await rows(
      db,
      "SELECT * FROM daily_dim_stats WHERE domain_id = ?1 ORDER BY link_id, day, dim, value",
      domainId,
    ),
    daily_domain_stats: await rows(
      db,
      "SELECT * FROM daily_domain_stats WHERE domain_id = ?1 ORDER BY day",
      domainId,
    ),
    settings: await rows(
      db,
      "SELECT key, value FROM settings WHERE domain_id = ?1 ORDER BY key",
      domainId,
    ),
  };
}

/** The sums of the imported numbers, which must all be the imported log rows. */
async function sums(db: Db, domainId: number) {
  return (
    await rows<{ days: number; totals: number; domain: number }>(
      db,
      `SELECT
         (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM daily_link_stats WHERE domain_id = ?1) AS days,
         (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM link_totals WHERE domain_id = ?1) AS totals,
         (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM daily_domain_stats WHERE domain_id = ?1) AS domain`,
      domainId,
    )
  )[0];
}

/** Links whose sort_clicks is not offset + clicks + imported (Q52). */
async function sortClicksErrors(db: Db): Promise<unknown[]> {
  return rows(
    db,
    `SELECT l.id FROM links l LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id
     WHERE t.link_id IS NULL OR t.sort_clicks <> l.imported_click_offset + t.clicks + t.imported`,
  );
}

interface Statement {
  sql: string;
  params: unknown[];
}
interface ApiCall {
  method: string;
  path: string;
  auth: string | null;
  statements: Statement[];
}

/**
 * A fake D1 `query` endpoint as an injectable `fetch`: each request runs as one batch on the
 * local D1, and the answer has the envelope of the Cloudflare API. `textParams` binds numbers
 * as text, `nonAtomic` commits each statement on its own, and `fail` answers 400 with its
 * message for a statement.
 */
function fakeD1Api(
  db: Db,
  o: { textParams?: boolean; nonAtomic?: boolean; fail?: (sql: string) => string | null } = {},
) {
  const calls: ApiCall[] = [];
  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const statements: Statement[] = body ? (body.batch ?? [body]) : [];
    calls.push({
      method: init.method ?? "GET",
      path: url.pathname,
      auth: new Headers(init.headers).get("Authorization"),
      statements,
    });
    const error = (status: number, message: string) =>
      Response.json(
        { success: false, errors: [{ code: 7500, message }], messages: [], result: [] },
        { status },
      );
    if (url.pathname !== `/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/query`) {
      return error(404, "No such route in the fake API");
    }
    for (const s of statements) {
      const message = o.fail?.(s.sql);
      if (message) return error(400, message);
    }
    const params = (p: unknown[] = []) =>
      o.textParams ? p.map((v) => (typeof v === "number" ? String(v) : v)) : p;
    try {
      const results = [];
      if (o.nonAtomic) {
        for (const s of statements) {
          results.push(
            await db
              .prepare(s.sql)
              .bind(...params(s.params))
              .run(),
          );
        }
      } else {
        results.push(
          ...(await db.batch(statements.map((s) => db.prepare(s.sql).bind(...params(s.params))))),
        );
      }
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: results.map((r) => ({ success: true, results: r.results ?? [], meta: r.meta })),
      });
    } catch (e) {
      return error(400, `D1_ERROR: ${(e as Error).message}`);
    }
  };
  return { fetch, calls };
}

/** The statements of every call, as one list. */
const sent = (calls: ApiCall[]) => calls.flatMap((c) => c.statements);
const writes = (calls: ApiCall[]) => sent(calls).filter((s) => !/^\s*SELECT\b/i.test(s.sql));

function fakeIo(answers: string[] = [], interactive = true) {
  const out: string[] = [];
  return {
    out,
    text: () => out.join("\n"),
    io: {
      interactive,
      print: (t = "") => out.push(String(t)),
      warn: (t: string) => out.push(String(t)),
      async typed(expected: string) {
        const answer = answers.shift() ?? null;
        out.push(`[asked to type ${expected}]`);
        return answer !== null && expected !== "" && answer === expected;
      },
      close() {},
    },
  };
}

/** A copy of wrangler.jsonc with an account, a database, and vars. */
function configWith(vars: Record<string, string> = {}): string {
  let text = readFileSync("wrangler.jsonc", "utf8");
  text = wc.setTopLevelString(text, "account_id", ACCOUNT);
  text = wc.setDatabaseId(text, DATABASE);
  for (const [k, v] of Object.entries(vars)) text = wc.setVar(text, k, v);
  const path = join(tempDir(), "wrangler.jsonc");
  writeFileSync(path, text);
  return path;
}

interface RunOptions {
  token?: string;
  answers?: string[];
  interactive?: boolean;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  configPath?: string;
  now?: () => number;
  local?: { persistPath: string };
}

async function runCli(args: string[], o: RunOptions = {}) {
  const io = fakeIo(o.answers ?? [], o.interactive ?? true);
  const code = await cli.runImport(args, {
    env: o.token ? { CLOUDFLARE_API_TOKEN: o.token } : {},
    io: io.io,
    configPath: o.configPath ?? configWith(),
    fetch:
      o.fetch ??
      (async () => {
        throw new Error("No API call is allowed here.");
      }),
    ...(o.now ? { now: o.now } : {}),
    ...(o.local ? { localPersistPath: o.local.persistPath } : {}),
    d1: { minIntervalMs: 0 },
  });
  return { code: code as number, ...io };
}

describe("command line options", () => {
  it("refuses --yes, --confirm, --timezone, --remote, and unknown options", () => {
    for (const [args, text] of [
      [["--yes"], "There is no --yes"],
      [["--confirm", HOST], "There is no --yes or --confirm"],
      [["--timezone", "UTC"], "--php-timezone"],
      [["--remote"], "Unknown option --remote"],
      [["--file"], "--file needs a value"],
      [["--keep", "a", "--keep", "b", "--prefix", "x", "--prefix", "y"], "--prefix is given twice"],
    ] as const) {
      expect(() => cli.parseImportArgs([...args]), text).toThrow(text);
    }
    expect(cli.parseImportArgs(["--keep", "a", "--keep=b", "--dry-run"])).toEqual({
      keep: ["a", "b"],
      dryRun: true,
    });
  });

  it("checks the values", () => {
    const check = (extra: string[]) => () =>
      cli.checkOptions(cli.parseImportArgs([...ARGS.slice(0, 6), ...extra]));
    expect(check(["--convert", "10"])).toThrow("--convert");
    expect(check(["--php-timezone", "Mars/Base"])).toThrow("--php-timezone");
    expect(check(["--max-rows", "0"])).toThrow("--max-rows");
    expect(check(["--reserved", "keep"])).toThrow("--reserved");
    expect(() =>
      cli.checkOptions(
        cli.parseImportArgs(["--file", "x", "--domain", "localhost", "--convert", "36"]),
      ),
    ).toThrow("--domain");
    // `localhost` is a domain of the local database of wrangler dev.
    expect(
      cli.checkOptions(
        cli.parseImportArgs(["--file", "x", "--domain", "localhost", "--convert", "36", "--local"]),
      ).host,
    ).toBe("localhost");
  });

  it("makes texts from the dump safe for the terminal, and the command to run again", () => {
    expect(cli.safe("a\u001b[31mb‮c\u0085d\te")).toBe("a?[31mb?c?d?e");
    expect(cli.againCommand(["--file", "my dump.sql", "--report", "r.csv", "--domain", HOST])).toBe(
      `npm run import:yourls -- --file 'my dump.sql' --domain ${HOST}`,
    );
  });

  it("runs on the installed Node.js with type stripping (Q57), as npm run import:yourls does", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.scripts["import:yourls"]).toBe(
      "node --experimental-strip-types scripts/import-yourls.mjs",
    );
    expect(pkg.engines.node).toBe(">=22.12");
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/import-yourls.mjs", ...ARGS, "--dry-run"],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 60_000 },
    );
    expect(res.stderr).not.toMatch(/Error|ERR_/);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`Dry run for ${HOST}. It wrote nothing.`);
  });
});

describe("the dry run", () => {
  it("makes no API call without a token, and prints the report with the time samples", async () => {
    const dir = tempDir();
    const report = join(dir, "yourls-dry-run.csv");
    const calls: string[] = [];
    const res = await runCli([...ARGS, "--dry-run", "--report", report], {
      fetch: async (input: string) => {
        calls.push(input);
        throw new Error("no call");
      },
    });
    expect(res.code).toBe(0);
    expect(calls).toEqual([]);
    const text = res.text();
    expect(text).toContain("Dates and times. Check that the UTC times are right:");
    expect(text).toMatch(
      /gh\s+2026-01-05 23:30:00\s+2026-01-05 23:30:00\s+2026-01-05T23:30:00\.000Z/,
    );
    expect(text).toContain("Keywords that are reserved paths: 2");
    expect(text).toContain(
      `It did not read ${HOST}: it assumed that the domain is not case-sensitive and has no links. The import reads both before it writes.`,
    );
    expect(text).toContain("This was a dry run. Nothing was written.");
    // The CSV report: one line for each link, through shared/csv.ts, only for the owner.
    const csv = readFileSync(report, "utf8");
    expect(csv.split("\r\n")[0]).toContain('"section","keyword","slug","action"');
    expect(csv).toContain("'=1+1");
    expect(statSync(report).mode & 0o777).toBe(0o600);
    // No IP address of the dump in the output or the report.
    for (const part of IP_PARTS) {
      expect(text).not.toContain(part);
      expect(csv).not.toContain(part);
    }
    // The report file is never overwritten.
    const again = await runCli([...ARGS, "--dry-run", "--report", report]);
    expect(again.code).toBe(1);
    expect(again.text()).toContain("exists");
  });

  it("prints the days of the Free plan only when the write budget has a limit", async () => {
    const free = await runCli([...ARGS, "--dry-run"]);
    expect(free.code).toBe(0);
    expect(free.text()).toMatch(/At 75,000 rows a day \(the Free plan/);
    // D1_WRITE_BUDGET=0 in the local wrangler.jsonc (Workers Paid plan): no days.
    const paid = await runCli([...ARGS, "--dry-run"], {
      configPath: configWith({ D1_WRITE_BUDGET: "0" }),
    });
    expect(paid.code).toBe(0);
    expect(paid.text()).toMatch(/Rows that the import writes: about [\d,]+\. D1_WRITE_BUDGET is 0/);
    expect(paid.text()).toContain("no daily limit");
    expect(paid.text()).not.toContain("the Free plan");
    expect(paid.text()).not.toContain("rows a day");
  });

  it("refuses to write without a token, before it reads the dump", async () => {
    const res = await runCli(ARGS);
    expect(res.code).toBe(1);
    expect(res.text()).toContain("Set CLOUDFLARE_API_TOKEN to your setup token first.");
    expect(res.text()).not.toContain("Reading");
  });
});

describe("import through the D1 query API", () => {
  let d1: { db: Db; dispose: () => Promise<void> };
  let domainId: number;

  beforeAll(async () => {
    d1 = await localD1(tempDir());
    await migrate(d1.db);
  });
  afterAll(async () => {
    await d1.dispose();
  });
  beforeEach(async () => {
    await d1.db.batch(TABLES.map((t) => d1.db.prepare(`DELETE FROM ${t}`)));
    domainId = await seedDomain(d1.db);
  });

  it("a dry run with a token only reads, and sees the domain's existing links", async () => {
    await d1.db.batch([
      d1.db
        .prepare(
          `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, created_at, updated_at)
           VALUES (?1, 'gh', 'https://other.example/', 301, 'pass', 1, 1)`,
        )
        .bind(domainId),
    ]);
    const api = fakeD1Api(d1.db);
    const res = await runCli([...ARGS, "--dry-run"], { token: TOKEN, fetch: api.fetch });
    expect(res.code, res.text()).toBe(0);
    expect(api.calls.length).toBeGreaterThan(0);
    expect(writes(api.calls)).toEqual([]);
    expect(res.text()).toContain("Slugs that are CLCK links already (the CLCK link stays): 1");
    expect(res.text()).toMatch(/The import can write about [\d,]+ rows today/);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    // The token goes only in the Authorization header.
    for (const c of api.calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(sent(api.calls))).not.toContain(TOKEN);
  });

  it("imports, and a second run sends the same statements and writes no new row", async () => {
    const api1 = fakeD1Api(d1.db);
    const first = await runCli(ARGS, { token: TOKEN, fetch: api1.fetch, answers: [HOST] });
    expect(first.code, first.text()).toBe(0);
    expect(first.text()).toContain("Links created: 7.");
    const after = await snapshot(d1.db, domainId);
    const total = await sums(d1.db, domainId);
    expect(total).toEqual({ days: 10, totals: 10, domain: 10 });
    expect(await sortClicksErrors(d1.db)).toEqual([]);
    expect(await rows(d1.db, "SELECT source, status, created_by FROM import_runs")).toEqual([
      { source: "cli", status: "done", created_by: null },
    ]);
    expect(
      await rows(d1.db, "SELECT user_id, type, ua_summary, target FROM auth_events ORDER BY id"),
    ).toEqual([
      { user_id: null, type: "import_started", ua_summary: "Command line", target: HOST },
      { user_id: null, type: "import_finished", ua_summary: "Command line", target: HOST },
    ]);
    // `import_started` is written before the first data row.
    const order = writes(api1.calls).map((s) => s.sql);
    const started = order.findIndex((sql) => sql.includes("INSERT INTO auth_events"));
    const firstLink = order.findIndex((sql) => sql.includes("INSERT INTO links"));
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(firstLink);
    // The import rows count in write_usage, as the Worker counts them.
    const usage = await rows<{ import_rows: number }>(d1.db, "SELECT import_rows FROM write_usage");
    expect(usage[0]?.import_rows).toBeGreaterThan(0);

    const api2 = fakeD1Api(d1.db);
    const second = await runCli(ARGS, { token: TOKEN, fetch: api2.fetch, answers: [HOST] });
    expect(second.code, second.text()).toBe(0);
    expect(second.text()).toContain("Links created: 0. Already imported: 7.");
    expect(sent(api2.calls).map((s) => s.sql)).toEqual(sent(api1.calls).map((s) => s.sql));
    expect(await snapshot(d1.db, domainId)).toEqual(after);
    // No IP address of the dump in any request or output.
    const everything = JSON.stringify([api1.calls, api2.calls]) + first.text() + second.text();
    for (const part of IP_PARTS) expect(everything).not.toContain(part);
  });

  it("removes the numbers of another import first, with the audit event", async () => {
    const first = await runCli(ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(first.code, first.text()).toBe(0);
    // Other settings: another fingerprint, so the numbers of the first import go first.
    const second = await runCli([...ARGS, "--all-dims"], {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(second.code, second.text()).toBe(0);
    expect(second.text()).toContain(
      `${HOST} holds the imported clicks of another import (another file, or other settings). They are removed first`,
    );
    expect(await rows(d1.db, "SELECT status FROM import_runs ORDER BY id")).toEqual([
      { status: "cleared" },
      { status: "done" },
    ]);
    expect(await rows(d1.db, "SELECT user_id, type, target FROM auth_events ORDER BY id")).toEqual(
      [
        "import_started",
        "import_finished",
        "import_started",
        "import_cleared",
        "import_finished",
      ].map((type) => ({ user_id: null, type, target: HOST })),
    );
    expect(await sums(d1.db, domainId)).toEqual({ days: 10, totals: 10, domain: 10 });
    expect(
      await rows(
        d1.db,
        "SELECT DISTINCT dim FROM daily_dim_stats WHERE domain_id = ?1 ORDER BY dim",
        domainId,
      ),
    ).toEqual(["browser", "country", "device", "os", "referrer_host"].map((dim) => ({ dim })));
    expect(await sortClicksErrors(d1.db)).toEqual([]);
  });

  it("stops at a wrong typed name, and without a terminal, before any write", async () => {
    for (const o of [{ answers: ["clck.io"] }, { answers: [HOST], interactive: false }]) {
      const api = fakeD1Api(d1.db);
      const res = await runCli(ARGS, { token: TOKEN, fetch: api.fetch, ...o });
      expect(res.code).toBe(1);
      expect(res.text()).toMatch(/The name did not match|Run this command in a terminal/);
      expect(res.text()).toContain("Nothing was written.");
      expect(writes(api.calls)).toEqual([]);
    }
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM links")).toEqual([]);
  });

  it("writes nothing while another import of the domain is open (Q131, Phase 5)", async () => {
    // A CSV import that is not finished, of another file.
    await d1.db
      .prepare(
        `INSERT INTO import_runs (domain_id, kind, source, status, fingerprint, settings,
           links_total, links_done, created_at, updated_at)
         VALUES (?1, 'csv', 'admin', 'paused', ?2, '{}', 40, 12, 0, 0)`,
      )
      .bind(domainId, "c".repeat(64))
      .run();
    const before = await rows(d1.db, "SELECT * FROM import_runs");
    const api = fakeD1Api(d1.db);
    const res = await runCli(ARGS, { token: TOKEN, fetch: api.fetch, answers: [HOST] });
    expect(res.code, res.text()).toBe(1);
    expect(res.text()).toContain(`Another import of ${HOST} is open (run`);
    expect(res.text()).toContain("csv, 12 of 40 links");
    expect(res.text()).toContain("Nothing was written.");
    expect(res.text()).not.toContain("[asked to type");
    expect(writes(api.calls)).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual(before);
    expect(await rows(d1.db, "SELECT * FROM auth_events")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM links")).toEqual([]);
  });

  it("stops at the write budget, prints the command for tomorrow, and goes on the next day", async () => {
    // 5,050 - 5,000 for the admin = 50 rows a day, with no click limit.
    const configPath = configWith({ D1_WRITE_BUDGET: "5050", MAX_CLICKS_PER_DAY: "0" });
    const day0 = Date.UTC(2026, 11, 1, 15, 0, 0);
    let now = day0;
    const first = await runCli(ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
      configPath,
      now: () => now,
    });
    expect(first.code, first.text()).toBe(2);
    expect(first.text()).toContain("Today's limit is reached.");
    expect(first.text()).toContain("after 2026-12-02T00:00:00.000Z (00:00 UTC)");
    expect(first.text()).toContain(`npm run import:yourls -- ${ARGS.join(" ")}`);
    expect(await rows(d1.db, "SELECT status FROM import_runs")).toEqual([{ status: "paused" }]);
    let codes = [first.code];
    for (let day = 1; day <= 5 && codes[codes.length - 1] !== 0; day++) {
      now = day0 + day * 86_400_000;
      const next = await runCli(ARGS, {
        token: TOKEN,
        fetch: fakeD1Api(d1.db).fetch,
        answers: [HOST],
        configPath,
        now: () => now,
      });
      codes = [...codes, next.code];
      if (next.code === 0) expect(next.text()).toContain("goes on where it stopped");
    }
    expect(codes[codes.length - 1]).toBe(0);
    expect(await rows(d1.db, "SELECT status FROM import_runs")).toEqual([{ status: "done" }]);
    expect(await sums(d1.db, domainId)).toEqual({ days: 10, totals: 10, domain: 10 });
    expect(await sortClicksErrors(d1.db)).toEqual([]);
    // No day went over its budget.
    const usage = await rows<{ import_rows: number }>(d1.db, "SELECT import_rows FROM write_usage");
    for (const u of usage) expect(u.import_rows).toBeLessThanOrEqual(50);
  });

  it("keeps the run's own limit (--max-rows)", async () => {
    // 7 new links write 39 rows, the click totals 20 more.
    const res = await runCli([...ARGS, "--max-rows", "45"], {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(res.code, res.text()).toBe(2);
    expect(res.text()).toContain("This import writes at most 45 rows a day.");
    const [run] = await rows<{ settings: string }>(d1.db, "SELECT settings FROM import_runs");
    expect(JSON.parse(run?.settings ?? "{}").maxRowsPerDay).toBe(45);
    const usage = await rows<{ import_rows: number }>(d1.db, "SELECT import_rows FROM write_usage");
    expect(usage[0]?.import_rows).toBe(39);
  });

  it("has no daily limit on the Workers Paid plan (D1_WRITE_BUDGET=0)", async () => {
    const configPath = configWith({ D1_WRITE_BUDGET: "0" });
    // Far more rows today than any Free budget allows.
    await d1.db
      .prepare(
        "INSERT INTO write_usage (day, click_rows, import_rows, cron_rows) VALUES (?1, ?2, ?3, ?4)",
      )
      .bind(Math.floor(Date.now() / 86_400_000), 500_000, 10_000_000, 900_000)
      .run();
    const res = await runCli(ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
      configPath,
    });
    expect(res.code, res.text()).toBe(0);
    expect(res.text()).toContain("D1_WRITE_BUDGET is 0 (Workers Paid plan)");
    expect(await sums(d1.db, domainId)).toEqual({ days: 10, totals: 10, domain: 10 });
  });

  it("prints the limits and where they come from, before the typed name", async () => {
    const configPath = configWith({ D1_WRITE_BUDGET: "80000", MAX_CLICKS_PER_DAY: "500" });
    // The rows of the API writers (Q79) are used rows too.
    await d1.db
      .prepare("INSERT INTO write_usage (day, api_rows) VALUES (?1, ?2)")
      .bind(Math.floor(Date.now() / 86_400_000), 1234)
      .run();
    const res = await runCli(ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
      configPath,
    });
    expect(res.code, res.text()).toBe(0);
    const text = res.text();
    const limits = text.indexOf(
      "These limits come from wrangler.jsonc on this computer: D1_WRITE_BUDGET=80000, MAX_CLICKS_PER_DAY=500.",
    );
    expect(limits).toBeGreaterThan(-1);
    expect(limits).toBeLessThan(text.indexOf(`[asked to type ${HOST}]`));
    expect(text).toContain("Clicks, imports, the daily job, and the APIs used 1,234.");
    // The fake API has no Worker: the command says that it could not compare.
    expect(text).toContain("The command could not read the vars of the deployed Worker");
  });

  it("compares the limits with the deployed Worker, and writes nothing when they differ", async () => {
    const settingsPath = `/client/v4/accounts/${ACCOUNT}/workers/scripts/clck/settings`;
    const withWorker = (vars: Record<string, string>) => {
      const api = fakeD1Api(d1.db);
      const seen: { method: string; auth: string | null }[] = [];
      const fetch = async (input: string, init: RequestInit = {}) => {
        if (new URL(input).pathname !== settingsPath) return api.fetch(input, init);
        seen.push({
          method: init.method ?? "GET",
          auth: new Headers(init.headers).get("Authorization"),
        });
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: {
            bindings: [
              { type: "d1", name: "DB", id: DATABASE },
              { type: "secret_text", name: "SESSION_SECRET" },
              ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
            ],
          },
        });
      };
      return { api, fetch, seen };
    };
    // The local file has the Free plan defaults. The Worker runs with other numbers.
    const other = withWorker({ D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" });
    const stopped = await runCli(ARGS, { token: TOKEN, fetch: other.fetch, answers: [HOST] });
    expect(stopped.code, stopped.text()).toBe(1);
    expect(stopped.text()).toContain(
      "The deployed Worker has D1_WRITE_BUDGET=0, MAX_CLICKS_PER_DAY=0",
    );
    expect(stopped.text()).toContain("Nothing was written.");
    expect(stopped.text()).not.toContain("[asked to type");
    expect(writes(other.api.calls)).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    // The read is one GET with the token in the header. It is not printed.
    expect(other.seen).toEqual([{ method: "GET", auth: `Bearer ${TOKEN}` }]);
    expect(stopped.text()).not.toContain(TOKEN);
    // A dry run only warns.
    const dry = await runCli([...ARGS, "--dry-run"], { token: TOKEN, fetch: other.fetch });
    expect(dry.code, dry.text()).toBe(0);
    expect(dry.text()).toContain("The deployed Worker has D1_WRITE_BUDGET=0, MAX_CLICKS_PER_DAY=0");

    // The same numbers (a var that the Worker does not have is its default): the import runs.
    const same = withWorker({ D1_WRITE_BUDGET: "90000" });
    const done = await runCli(ARGS, { token: TOKEN, fetch: same.fetch, answers: [HOST] });
    expect(done.code, done.text()).toBe(0);
    expect(done.text()).toContain("The deployed Worker has the same limits.");
  });

  it("stops at a D1 error with a clear message, without the token, and goes on in the next run", async () => {
    const api = fakeD1Api(d1.db, {
      fail: (sql) =>
        sql.includes("INSERT INTO daily_link_stats")
          ? `D1_ERROR: the token ${TOKEN} was refused: SQLITE_ERROR`
          : null,
    });
    const res = await runCli(ARGS, { token: TOKEN, fetch: api.fetch, answers: [HOST] });
    expect(res.code).toBe(1);
    expect(res.text()).toContain("D1 refused a statement: D1_ERROR: the token [token] was refused");
    expect(res.text()).toContain("Nothing of that batch was written.");
    expect(res.text()).not.toContain(TOKEN);
    // The links are written, the totals are not, and the run is open.
    expect(await rows(d1.db, "SELECT status FROM import_runs")).toEqual([{ status: "running" }]);
    expect(await rows(d1.db, "SELECT * FROM daily_link_stats")).toEqual([]);
    const next = await runCli(ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(next.code, next.text()).toBe(0);
    expect(next.text()).toContain("goes on where it stopped");
    expect(await sums(d1.db, domainId)).toEqual({ days: 10, totals: 10, domain: 10 });
  });

  it("keeps the token out of every output and error", async () => {
    const outputs: string[] = [];
    for (const fetch of [
      fakeD1Api(d1.db).fetch,
      async () =>
        Response.json(
          { success: false, errors: [{ code: 10000, message: `Authentication error ${TOKEN}` }] },
          { status: 403 },
        ),
      async () =>
        Response.json(
          { success: false, errors: [{ code: 1000, message: `Invalid token ${TOKEN}` }] },
          { status: 401 },
        ),
      async () => new Response(`<html>${TOKEN}</html>`, { status: 502 }),
      async () => {
        throw new Error(`socket closed ${TOKEN}`);
      },
    ]) {
      const res = await runCli(ARGS, { token: TOKEN, fetch, answers: [HOST] });
      outputs.push(res.text());
    }
    for (const text of outputs) expect(text).not.toContain(TOKEN);
    expect(outputs[1]).toContain("needs the permission D1 Edit");
    expect(outputs[2]).toContain("Cloudflare does not accept the token");
    expect(outputs[4]).toContain("Could not reach the Cloudflare API.");
  });

  it("writes nothing when the API binds numbers as text, or does not roll back a batch", async () => {
    const text = fakeD1Api(d1.db, { textParams: true });
    const a = await runCli(ARGS, { token: TOKEN, fetch: text.fetch, answers: [HOST] });
    expect(a.code).toBe(1);
    expect(a.text()).toContain("did not bind a number as a number");
    expect(text.calls).toHaveLength(1);

    const loose = fakeD1Api(d1.db, { nonAtomic: true });
    const b = await runCli(ARGS, { token: TOKEN, fetch: loose.fetch, answers: [HOST] });
    expect(b.code).toBe(1);
    expect(b.text()).toContain("did not roll back a batch");
    expect(await rows(d1.db, "SELECT * FROM settings")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM auth_events")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM write_usage")).toEqual([]);
  });

  it("checks the rollback of a batch on the real D1 batch, and leaves no row", async () => {
    expect(await rest.checkBatchRollback(d1.db, "x")).toBe(true);
    expect(await rest.checkParamTypes(d1.db)).toBe(true);
    expect(await rows(d1.db, "SELECT * FROM settings")).toEqual([]);
  });

  it("needs case collision choices on a domain that is not case-sensitive", async () => {
    const dump = join(tempDir(), "collisions.sql");
    writeFileSync(
      dump,
      `${BASIC}\nINSERT INTO \`yourls_url\` VALUES ('GH','https://gh2.example/','GH','2026-01-04 18:00:00','192.0.2.200',0);\n`,
    );
    const args = [...ARGS.slice(2), "--file", dump];
    const blocked = await runCli(args, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(blocked.code).toBe(1);
    expect(blocked.text()).toContain("Pass --keep <keyword> for each group");
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    const chosen = await runCli([...args, "--keep", "GH", "--others", "rename"], {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(chosen.code, chosen.text()).toBe(0);
    const slugs = await rows<{ slug: string; destination: string }>(
      d1.db,
      "SELECT slug, destination FROM links WHERE slug LIKE 'gh%' ORDER BY slug",
    );
    expect(slugs).toEqual([
      { slug: "gh", destination: "https://gh2.example/" },
      { slug: "gh-1", destination: "https://github.example/" },
    ]);
  });
});

describe("the link rules through the CLI", () => {
  it("gives the result of the link rules table for each link (link-rules.test.ts)", async () => {
    const { db, dispose } = await localD1(tempDir());
    try {
      await migrate(db);
      const plain = await seedDomain(db);
      const cs = await seedDomain(db, "cs.example.net", 1);
      const runs: Record<number, number> = {};
      for (const id of [plain, cs]) {
        const run = await db
          .prepare(
            `INSERT INTO import_runs (domain_id, kind, source, status, fingerprint, settings,
               created_at, updated_at)
             VALUES (?1, 'yourls', 'cli', 'running', ?2, '{}', 1, 1) RETURNING id`,
          )
          .bind(id, String(id).repeat(64).slice(0, 64))
          .first<{ id: number }>();
        runs[id] = run?.id ?? 0;
      }
      for (const c of LINK_RULE_CASES) {
        const domainId = c.caseSensitive ? cs : plain;
        const step = {
          db,
          config: { d1WriteBudget: 90_000, maxClicksPerDay: 7_500 },
          now: Date.now(),
          domainId,
          runId: runs[domainId],
        };
        const [result] = (await cli.writeCheckedLinks(
          step,
          [
            {
              ...c.input,
              title: c.input.title ?? null,
              created_at: Date.UTC(2026, 0, 1),
              imported_click_offset: 0,
            },
          ],
          1,
          Boolean(c.caseSensitive),
        )) as (LinkWriteResult & { code?: string; field?: string })[];
        if (c.expect.ok) {
          expect(result?.status, c.name).toMatch(/^(created|matched)$/);
          const [stored] = await rows(
            db,
            "SELECT * FROM links WHERE domain_id = ?1 AND id = ?2",
            domainId,
            result?.id ?? 0,
          );
          const want = c.expect.link;
          if (want.slug !== undefined) expect(stored?.slug, c.name).toBe(want.slug);
          if (want.destination !== undefined) {
            expect(stored?.destination, c.name).toBe(want.destination);
          }
          if (want.title !== undefined) expect(stored?.title, c.name).toBe(want.title);
          if (want.note !== undefined) expect(stored?.note, c.name).toBe(want.note);
          if (want.utm !== undefined) {
            expect(stored?.utm_source, c.name).toBe(want.utm.source);
            expect(stored?.utm_medium, c.name).toBe(want.utm.medium);
            expect(
              stored?.utm_extra === null ? {} : JSON.parse(String(stored?.utm_extra)),
              c.name,
            ).toEqual(want.utm.extra);
          }
          expect(stored?.source, c.name).toBe("yourls-import");
        } else {
          expect(result, c.name).toMatchObject({
            status: "refused",
            code: c.expect.code,
            field: c.expect.field,
          });
        }
      }
    } finally {
      await dispose();
    }
  });
});

describe("--local and the admin API", () => {
  /** A module of the Worker, loaded by Vitest. tsconfig.worker.json checks its types. */
  async function workerModule<T>(path: string): Promise<T> {
    return (await import(/* @vite-ignore */ path)) as T;
  }

  /** Imports basic.sql through the admin API, the way the import screen does. */
  async function importThroughAdmin(db: Db, domainId: number, now: number) {
    const { handleRequest } = await workerModule<{
      handleRequest: (r: Request, env: unknown, ctx: unknown) => Promise<Response>;
    }>("../../src/app.ts");
    const { createSession } = await workerModule<{
      createSession: (
        env: unknown,
        userId: number,
        ua: string | null,
      ) => Promise<{ setCookie: string }>;
    }>("../../src/auth/sessions.ts");
    const env = {
      DB: db,
      PRIMARY_DOMAIN: HOST,
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
      D1_WRITE_BUDGET: "90000",
      MAX_CLICKS_PER_DAY: "7500",
    };
    const user = await db
      .prepare(
        "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('owner@example.com', 'handle-owner', 'owner', ?1) RETURNING id",
      )
      .bind(now)
      .first<{ id: number }>();
    const { setCookie } = await createSession(env, user?.id ?? 0, null);
    const cookie = setCookie.split(";")[0] as string;
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await handleRequest(
        new Request(`https://${HOST}/admin/api/domains/${domainId}/import${path}`, {
          method,
          headers: {
            Origin: `https://${HOST}`,
            Cookie: cookie,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} },
      );
      if (res.status >= 300)
        throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    };
    const page = await call<{ links: { slug: string }[] }>("GET", "/links?after=");
    expect(page.links).toEqual([]);
    const s: YourlsSettings = {
      ...DEFAULT_SETTINGS,
      mysqlTimeZone: "UTC",
      choices: { reserved: "rename", invalid: "skip" },
    };
    const context = { caseSensitive: false, existing: new Map(), now };
    const dry = await dryRun(() => [BASIC], s, context);
    const fp = await fingerprint([BASIC_BYTES], fingerprintSettings(s, context));
    const c = dry.report.counts;
    const { run } = await call<{ run: { id: number; totalsDone: number } }>("POST", "/runs", {
      kind: "yourls",
      fingerprint: fp,
      settings: { ...s, maxRowsPerDay: 0 },
      report: dry.report,
      linksTotal: c.create + c.rename + c.match,
      totalsTotal: c.dayRows + c.dimRows,
    });
    const writer: ImportWriter = {
      writeLinks: async (batch) =>
        (
          await call<{ results: LinkWriteResult[] }>("POST", `/runs/${run.id}/links`, {
            start: batch.start,
            links: batch.links,
          })
        ).results,
      writeTotals: async (batch) => {
        await call("POST", `/runs/${run.id}/totals`, {
          start: batch.start,
          days: batch.days,
          dims: batch.dims,
        });
      },
    };
    await writeImport(dry, writer, { skipTotalsRows: run.totalsDone });
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const step: { done: boolean; cursor: string | null } = await call(
        "POST",
        `/runs/${run.id}/finish`,
        { cursor },
      );
      if (step.done) return fp;
      cursor = step.cursor;
    }
    throw new Error("finish did not end");
  }

  /** Every row of both databases, without the columns that name the user, the source, or a time. */
  async function compareable(db: Db, domainId: number) {
    const runs = await rows(
      db,
      "SELECT * FROM import_runs WHERE domain_id = ?1 ORDER BY id",
      domainId,
    );
    return {
      ...(await snapshot(db, domainId)),
      import_runs: runs.map(
        ({ source: _s, created_by: _b, created_at: _c, updated_at: _u, ...r }) => ({
          ...r,
          settings: JSON.parse(String(r.settings)),
          report: JSON.parse(String(r.report)),
        }),
      ),
      events: await rows(
        db,
        "SELECT type, target FROM auth_events WHERE type LIKE 'import_%' ORDER BY id",
      ),
      usage: await rows(
        db,
        "SELECT click_rows, import_rows, cron_rows FROM write_usage ORDER BY day",
      ),
    };
  }

  it("writes the same rows in every table as the import through the admin API", async () => {
    const now = Date.now();
    // The admin API, in the Worker's code, on one local D1.
    const admin = await localD1(tempDir());
    await migrate(admin.db);
    const adminDomain = await seedDomain(admin.db);
    const adminFingerprint = await importThroughAdmin(admin.db, adminDomain, now);

    // --local, on another local D1. The CLI opens it itself, as with `wrangler dev`.
    const localPath = tempDir();
    const prepare = await localD1(localPath);
    await migrate(prepare.db);
    const cliDomain = await seedDomain(prepare.db);
    await prepare.dispose();
    const res = await runCli([...ARGS, "--local"], {
      answers: [HOST],
      configPath: "wrangler.jsonc",
      now: () => now,
      local: { persistPath: localPath },
    });
    expect(res.code, res.text()).toBe(0);
    expect(res.text()).toContain("in the local database of wrangler dev");

    const local = await localD1(localPath);
    try {
      const a = await compareable(admin.db, adminDomain);
      const b = await compareable(local.db, cliDomain);
      expect(b).toEqual(a);
      expect(b.links.length).toBe(7);
      expect(b.settings).toContainEqual({ key: "import_fingerprint", value: adminFingerprint });
      expect(await rows(local.db, "SELECT source, created_by FROM import_runs")).toEqual([
        { source: "cli", created_by: null },
      ]);
      expect(await rows(admin.db, "SELECT source FROM import_runs")).toEqual([{ source: "admin" }]);
      expect(await sortClicksErrors(local.db)).toEqual([]);
    } finally {
      await local.dispose();
      await admin.dispose();
    }
  });

  it("says to apply the migrations when the local database has no tables", async () => {
    const empty = tempDir();
    const res = await runCli([...ARGS, "--local"], {
      answers: [HOST],
      configPath: "wrangler.jsonc",
      local: { persistPath: empty },
    });
    expect(res.code).toBe(1);
    expect(res.text()).toContain("Run npm run db:migrate:local first.");
    expect(existsSync(empty)).toBe(true);
  });

  it("stops with the command to run when the database is at an older version (review finding C4)", async () => {
    // A database with the migrations of Phase 2 only: `write_usage` has no `api_rows`.
    const path = tempDir();
    const old = await localD1(path);
    try {
      await migrate(old.db, "0007");
      await seedDomain(old.db);
      // The D1 API: the first read stops the run, and nothing is written.
      const api = fakeD1Api(old.db);
      const remote = await runCli(ARGS, { token: TOKEN, fetch: api.fetch, answers: [HOST] });
      expect(remote.code).toBe(1);
      expect(remote.text()).toContain("Run npm run deploy first.");
      expect(remote.text()).not.toContain("no such column");
      expect(writes(api.calls)).toEqual([]);
      expect(await rows(old.db, "SELECT * FROM import_runs")).toEqual([]);
    } finally {
      await old.dispose();
    }
    // The local database.
    const local = await runCli([...ARGS, "--local"], {
      answers: [HOST],
      configPath: "wrangler.jsonc",
      local: { persistPath: path },
    });
    expect(local.code).toBe(1);
    expect(local.text()).toContain("Run npm run db:migrate:local first.");
    expect(local.text()).not.toContain("no such column");
  });
});
