import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
// @ts-expect-error plain JavaScript module without types
import * as cli from "../../scripts/import-csv.mjs";
// @ts-expect-error plain JavaScript module without types
import * as stopCli from "../../scripts/import-stop.mjs";
// @ts-expect-error plain JavaScript module without types
import * as yourlsCli from "../../scripts/import-yourls.mjs";
// @ts-expect-error plain JavaScript module without types
import * as lib from "../../scripts/lib/import-run.mjs";
// @ts-expect-error plain JavaScript module without types
import * as wc from "../../scripts/lib/wrangler-config.mjs";
import {
  type BitlySettings,
  dryRun as bitlyDryRun,
  fingerprintSettings as bitlyFingerprintSettings,
} from "../../shared/importers/bitly/index";
import {
  type CsvSettings,
  dryRun as csvDryRun,
  fingerprintSettings as csvFingerprintSettings,
  writeLinksImport,
} from "../../shared/importers/csv/index";
import { type LinksDryRun, linksRunReport } from "../../shared/importers/csv/report";
import { decodeUtf8 } from "../../shared/importers/csv-reader";
import { fingerprint } from "../../shared/importers/fingerprint";
import type { ExistingLink, ImportContext, LinkWriteResult } from "../../shared/importers/types";
import { isReservedSlug } from "../../shared/reserved";

/**
 * The command-line import of a CSV file or a Bitly export, and `npm run import:stop`
 * (docs/plan-phase-5.md, Task 7, Q147). As in test/node/import-cli.test.ts, the D1 `query` API
 * is a fake `fetch` that runs each request on a real local D1 database (wrangler's local
 * runtime), so the statements and their answers are real. `--local` writes to a local D1
 * database, and one test compares it, table by table, with an import of the same file through
 * the Worker's admin API.
 */

// Each local D1 and each run of the CLI starts a process. A slow CI runner can take more than
// the default 5 seconds for a test (or 10 for a hook).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const HOST = "links.example.com";
const TOKEN = "setup-token-SECRET-0123456789abcdef";
const ACCOUNT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6";
const DATABASE = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const GENERIC = join("test", "fixtures", "csv", "generic.csv");
const BITLY = join("test", "fixtures", "bitly", "current.csv");
/** The IP addresses of the fixtures all start with one of these (documentation ranges). */
const IP_PARTS = ["192.0.2.", "198.51.100.", "203.0.113.", "2001:db8"];
/** generic.csv: rename the reserved slug, and `Mixed` keeps the slug of its case collision. */
const CSV_ARGS = [
  "--file",
  GENERIC,
  "--domain",
  HOST,
  "--format",
  "csv",
  "--reserved",
  "rename",
  "--keep-first",
];
const YOURLS_ARGS = [
  "--file",
  join("test", "fixtures", "yourls", "basic.sql"),
  "--domain",
  HOST,
  "--convert",
  "36",
  "--mysql-timezone",
  "UTC",
];
const MIGRATIONS = readdirSync("migrations")
  .filter((f) => f.endsWith(".sql"))
  .sort();

/** Characters that must never reach the terminal from a file. */
const ESC = String.fromCodePoint(0x1b);
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const LRI = String.fromCodePoint(0x2066);
const LSEP = String.fromCodePoint(0x2028);
const ALM = String.fromCodePoint(0x061c);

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
  "daily_link_stats",
  "daily_dim_stats",
  "daily_domain_stats",
  "link_totals",
  "write_usage",
  "import_runs",
  "link_tags",
  "destination_history",
  "links",
  "settings",
  "auth_events",
  "sessions",
  "users",
  "domains",
];

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clck-import-csv-cli-"));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A file in a folder of its own. */
function file(name: string, content: string | Uint8Array): string {
  const path = join(tempDir(), name);
  writeFileSync(path, content);
  return path;
}

async function localD1(path: string): Promise<{ db: Db; dispose: () => Promise<void> }> {
  const proxy = await getPlatformProxy({
    configPath: "wrangler.jsonc",
    persist: { path },
    remoteBindings: false,
  });
  return { db: proxy.env.DB as unknown as Db, dispose: () => proxy.dispose() };
}

async function migrate(db: Db, upTo = "9999"): Promise<void> {
  for (const f of MIGRATIONS.filter((m) => m.slice(0, 4) <= upTo)) {
    const statements = unstable_splitSqlQuery(readFileSync(join("migrations", f), "utf8"));
    await db.batch(statements.map((sql: string) => db.prepare(sql)));
  }
}

async function seedDomain(db: Db, hostname = HOST): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO domains (hostname, is_primary, case_sensitive, root_mode, root_status,
         not_found_mode, default_status, created_at)
       VALUES (?1, ?2, 0, 'not_found', 302, 'page', 301, ?3) RETURNING id`,
    )
    .bind(hostname, hostname === HOST ? 1 : 0, Date.now())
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

/** An open run of the domain, as another import left it. */
async function openRun(
  db: Db,
  domainId: number,
  kind: string,
  fp: string,
  status = "paused",
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO import_runs (domain_id, kind, source, status, fingerprint, settings,
         links_total, links_done, created_at, updated_at)
       VALUES (?1, ?2, 'admin', ?3, ?4, '{}', 40, 12, 0, 0) RETURNING id`,
    )
    .bind(domainId, kind, status, fp)
    .first<{ id: number }>();
  return row?.id ?? 0;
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
 * local D1, and the answer has the envelope of the Cloudflare API.
 */
function fakeD1Api(db: Db) {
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
    try {
      const results = await db.batch(
        statements.map((s) => db.prepare(s.sql).bind(...(s.params ?? []))),
      );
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
  return file("wrangler.jsonc", text);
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

type Command = (argv: string[], deps: Record<string, unknown>) => Promise<number>;

async function runWith(command: Command, args: string[], o: RunOptions = {}) {
  const io = fakeIo(o.answers ?? [], o.interactive ?? true);
  const code = await command(args, {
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
  return { code, ...io };
}
const runCsv = (args: string[], o?: RunOptions) => runWith(cli.runImport, args, o);
const runStop = (args: string[], o?: RunOptions) => runWith(stopCli.runStop, args, o);
const runYourls = (args: string[], o?: RunOptions) => runWith(yourlsCli.runImport, args, o);

/** Every link of a domain with what an import sets, by slug. */
async function linkRows(db: Db, domainId: number) {
  return rows(
    db,
    `SELECT l.slug, l.destination, l.source, l.import_kind, l.imported_click_offset AS offset,
       l.deleted_at IS NOT NULL AS deleted,
       (SELECT group_concat(t.tag, ' ') FROM (SELECT tag FROM link_tags
          WHERE domain_id = l.domain_id AND link_id = l.id ORDER BY tag) t) AS tags
     FROM links l WHERE l.domain_id = ?1 ORDER BY l.slug`,
    domainId,
  );
}

/** The slugs of the links that a batch sent (the JSON of the link statements). */
function sentSlugs(calls: ApiCall[]): string[] {
  const out: string[] = [];
  for (const s of sent(calls)) {
    if (!s.sql.includes("INSERT INTO links")) continue;
    for (const p of s.params) {
      if (typeof p !== "string" || !p.startsWith("[")) continue;
      for (const item of JSON.parse(p) as { slug?: unknown }[]) {
        if (typeof item?.slug === "string") out.push(item.slug);
      }
    }
  }
  return out;
}

/** The admin API of the Worker on a database, as the import screen calls it. */
async function adminApi(db: Db, now = Date.now()) {
  const load = async <T>(path: string): Promise<T> => (await import(/* @vite-ignore */ path)) as T;
  const { handleRequest } = await load<{
    handleRequest: (r: Request, env: unknown, ctx: unknown) => Promise<Response>;
  }>("../../src/app.ts");
  const { createSession } = await load<{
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
  return async <T>(method: string, path: string, body?: unknown) => {
    const res = await handleRequest(
      new Request(`https://${HOST}/admin/api${path}`, {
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
    return { status: res.status, body: (await res.json()) as T };
  };
}

type Api = Awaited<ReturnType<typeof adminApi>>;
type LinksSettings = { kind: "csv"; s: CsvSettings } | { kind: "bitly"; s: BitlySettings };

/**
 * The dry run and the fingerprint of a file the way the admin makes them
 * (admin/src/import/engine.ts): the domain's links and YOURLS numbers from the admin API.
 */
async function adminDryRun(api: Api, domainId: number, bytes: Uint8Array, settings: LinksSettings) {
  const existing = new Map<string, ExistingLink>();
  let after = "";
  for (;;) {
    const page = await api<{ links: (ExistingLink & { slug: string })[]; next: string | null }>(
      "GET",
      `/domains/${domainId}/import/links?after=${encodeURIComponent(after)}`,
    );
    for (const { slug, ...link } of page.body.links) existing.set(slug, link);
    if (!page.body.next) break;
    after = page.body.next;
  }
  const state = await api<{ yourls: { nextId: string; convert: 36 | 62 } | null }>(
    "GET",
    `/domains/${domainId}/import/runs`,
  );
  const r = state.body.yourls;
  const context: ImportContext = {
    caseSensitive: false,
    existing,
    now: Date.now(),
    hostname: HOST,
    reservation: r ? { nextId: BigInt(r.nextId), convert: r.convert } : null,
  };
  const input = () => decodeUtf8([bytes]);
  let dry: LinksDryRun;
  let fp: string;
  if (settings.kind === "csv") {
    dry = await csvDryRun(input, settings.s, context);
    fp = await fingerprint([bytes], csvFingerprintSettings(settings.s, context));
  } else {
    dry = await bitlyDryRun(input, settings.s, context);
    fp = await fingerprint([bytes], bitlyFingerprintSettings(settings.s, context));
  }
  return { dry, fp };
}

/** Starts a run in the admin API, as "Start import" does. */
async function adminStart(
  api: Api,
  domainId: number,
  settings: LinksSettings,
  dry: LinksDryRun,
  fp: string,
) {
  return api<{ run: { id: number }; resumed: boolean }>(
    "POST",
    `/domains/${domainId}/import/runs`,
    {
      kind: settings.kind,
      fingerprint: fp,
      settings: { ...settings.s, maxRowsPerDay: 0 },
      report: linksRunReport(dry.report),
      linksTotal: dry.links.length,
      totalsTotal: 0,
    },
  );
}

/** A whole import through the admin API: the start, the batches, and `finish`. */
async function importThroughAdmin(db: Db, domainId: number, path: string, settings: LinksSettings) {
  const api = await adminApi(db);
  const bytes = new Uint8Array(readFileSync(path));
  const { dry, fp } = await adminDryRun(api, domainId, bytes, settings);
  const started = await adminStart(api, domainId, settings, dry, fp);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const runId = started.body.run.id;
  await writeLinksImport(dry, {
    writeLinks: async (batch) => {
      const r = await api<{ results: LinkWriteResult[] }>(
        "POST",
        `/domains/${domainId}/import/runs/${runId}/links`,
        { start: batch.start, links: batch.links },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.results;
    },
    writeTotals: async () => {
      throw new Error("no totals");
    },
  });
  const done = await api<{ done: boolean }>(
    "POST",
    `/domains/${domainId}/import/runs/${runId}/finish`,
    { cursor: null },
  );
  expect(done.body.done).toBe(true);
}

/**
 * Every table of the database, for a compare of two imports. The tables of the admin's sign-in
 * (users, sessions, and their kin) are left out. A time is only "set" or null, but the date of
 * a link is kept (it comes from the file), or "run start" for a link that got the time of its
 * run. The audit log keeps its type and target: the admin writes the user and the browser, the
 * command line null and "Command line".
 */
async function everyTable(db: Db) {
  const skip = new Set(["users", "sessions", "trusted_browsers", "auth_challenges", "passkeys"]);
  const names = (
    await rows<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name",
    )
  )
    .map((r) => r.name)
    .filter((t) => !skip.has(t));
  const runStarts = new Set(
    (await rows<{ created_at: number }>(db, "SELECT created_at FROM import_runs")).map(
      (r) => r.created_at,
    ),
  );
  const out: Record<string, unknown[]> = {};
  for (const table of names) {
    // Some tables have no rowid: the rows are sorted by their text.
    const list = await rows(db, `SELECT * FROM ${table}`);
    out[table] = list
      .map((row) => {
        const r: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (table === "auth_events" && (k === "user_id" || k === "ua_summary")) continue;
          if (table === "import_runs" && (k === "source" || k === "created_by")) continue;
          if (table === "links" && k === "created_by") continue;
          if (table === "import_runs" && (k === "settings" || k === "report")) {
            r[k] = JSON.parse(String(v));
          } else if (table === "links" && k === "created_at") {
            r[k] = runStarts.has(v as number) ? "run start" : v;
          } else if (k.endsWith("_at")) {
            r[k] = v === null ? null : "set";
          } else {
            r[k] = v;
          }
        }
        return r;
      })
      .sort((x, y) => {
        const a = JSON.stringify(x);
        const b = JSON.stringify(y);
        return a < b ? -1 : a > b ? 1 : 0;
      });
  }
  return out;
}

describe("command line options", () => {
  const base = ["--file", "x.csv", "--domain", HOST];
  const check = (extra: string[]) => () =>
    cli.checkOptions(cli.parseImportArgs([...base, ...extra]));

  it("refuses --yes, --confirm, unknown options, and the options of the other format", () => {
    for (const [args, text] of [
      [["--yes"], "There is no --yes"],
      [["--confirm", HOST], "There is no --yes or --confirm"],
      [["--remote"], "Unknown option --remote"],
      [["--timezone", "UTC"], "--time-zone"],
      [["--clicks"], "--clicks needs a value"],
      [["--format", "csv", "--format", "bitly"], "--format is given twice"],
      [["--add-tags=yes"], "--add-tags takes no value"],
    ] as const) {
      expect(() => cli.parseImportArgs([...args]), text).toThrow(text);
    }
    expect(check([])).toThrow("--format is csv or bitly");
    expect(check(["--format", "yourls"])).toThrow("npm run import:yourls");
    expect(check(["--format", "csv", "--bitly-host", "bit.ly"])).toThrow(
      "--bitly-host is for --format bitly only.",
    );
    expect(check(["--format", "csv", "--bitly-deleted", "skip"])).toThrow(
      "--bitly-deleted is for --format bitly only.",
    );
    expect(check(["--format", "bitly", "--time-zone", "UTC"])).toThrow(
      "--time-zone is for --format csv only. A Bitly date is a day with no time",
    );
    expect(check(["--format", "bitly", "--add-tags"])).toThrow(
      "--add-tags is for --format csv only.",
    );
    expect(check(["--format", "csv", "--clicks", "all"])).toThrow(
      "--clicks is import, keep, or reset.",
    );
    expect(check(["--format", "csv", "--time-zone", "Mars/Base"])).toThrow("--time-zone is not");
    expect(check(["--format", "bitly", "--bitly-host", "https://bit.ly/x"])).toThrow(
      "--bitly-host is a short domain",
    );
    expect(check(["--format", "bitly", "--bitly-dates", "ymd"])).toThrow(
      "--bitly-dates is mdy or dmy.",
    );
    expect(check(["--format", "bitly", "--bitly-deleted", "keep"])).toThrow(
      "--bitly-deleted is tombstone or skip.",
    );
    expect(check(["--format", "csv", "--max-rows", "0"])).toThrow("--max-rows");
    expect(check(["--format", "csv", "--others", "keep"])).toThrow("--others is skip or rename.");
    expect(() =>
      cli.checkOptions(
        cli.parseImportArgs(["--file", "x", "--domain", "localhost", "--format", "csv"]),
      ),
    ).toThrow("--domain");
  });

  it("has the defaults of the admin", () => {
    expect(check(["--format", "csv"])()).toMatchObject({
      host: HOST,
      format: "csv",
      clicks: null,
      reserved: "skip",
      invalid: "skip",
      others: "skip",
      keepFirst: false,
      timeZone: "UTC",
      addTags: false,
      maxRows: 0,
    });
    expect(
      check(["--format", "bitly", "--bitly-host", " Go.Example.COM ", "--clicks", "keep"])(),
    ).toMatchObject({
      format: "bitly",
      clicks: "keep",
      bitlyHost: "go.example.com",
      bitlyDates: "mdy",
      bitlyDeleted: "tombstone",
    });
    // `localhost` is a domain of the local database of wrangler dev.
    expect(
      cli.checkOptions(
        cli.parseImportArgs(["--file", "x", "--domain", "localhost", "--format", "csv", "--local"]),
      ).host,
    ).toBe("localhost");
  });

  it("reads the case collision picks of --collisions", () => {
    const picks = cli.readPicks(file("picks.json", '{"Promo": "Promo", "__proto__": "X"}'));
    expect([...picks]).toEqual([
      ["promo", "Promo"],
      ["__proto__", "X"],
    ]);
    for (const [content, text] of [
      ["not json", "is not a JSON object"],
      ['["promo"]', "is not a JSON object"],
      ['{"promo": 1}', "is not a JSON object"],
      ['{"Promo": "Promo", "promo": "promo"}', "names the slug promo two times"],
    ]) {
      expect(() => cli.readPicks(file("picks.json", content as string))).toThrow(text);
    }
    expect(() => cli.readPicks(join(tempDir(), "none.json"))).toThrow("is not a file");
  });

  it("makes texts from a file safe for the terminal, and the command to run again", () => {
    expect(lib.safe(`a${ESC}[31mb${RLO}c${ZWSP}d${LRI}e${LSEP}f${ALM}g\th`)).toBe(
      "a?[31mb?c?d?e?f?g?h",
    );
    // Characters that are drawn as nothing, and that are not format characters (Phase 5
    // review, S3): each one becomes a visible `?`, so no text of a file hides in the output.
    const hidden: [string, number][] = [
      ["Hangul filler", 0x3164],
      ["Hangul choseong filler", 0x115f],
      ["Hangul jungseong filler", 0x1160],
      ["halfwidth Hangul filler", 0xffa0],
      ["combining grapheme joiner", 0x034f],
      ["Khmer vowel inherent aq", 0x17b4],
      ["Khmer vowel inherent aa", 0x17b5],
      ["Braille blank", 0x2800],
      ["variation selector 16", 0xfe0f],
      ["variation selector 17", 0xe0100],
      ["tag letter", 0xe0041],
      ["Mongolian vowel separator", 0x180e],
      ["soft hyphen", 0x00ad],
      ["zero width space", 0x200b],
      ["word joiner", 0x2060],
    ];
    for (const [name, code] of hidden) {
      expect(lib.safe(`a${String.fromCodePoint(code)}b`), name).toBe("a?b");
    }
    // Text that is drawn stays: letters of every script, Hangul, Braille with dots, and marks.
    for (const shown of ["abc", "é", "한글", "ខ្មែរ", "⠁⠃", "日本語", "e\u0301", "👍"]) {
      expect(lib.safe(shown), shown).toBe(shown);
    }
    expect(
      cli.commandAgain(["--file", "my links.csv", "--report", "r.csv", "--domain", HOST]),
    ).toBe(`npm run import:csv -- --file 'my links.csv' --domain ${HOST}`);
  });

  it("runs on the installed Node.js with type stripping (Q57), as npm run does", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.scripts["import:csv"]).toBe(
      "node --experimental-strip-types scripts/import-csv.mjs",
    );
    expect(pkg.scripts["import:stop"]).toBe(
      "node --experimental-strip-types scripts/import-stop.mjs",
    );
    const node = (args: string[]) =>
      spawnSync(process.execPath, ["--experimental-strip-types", ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
        timeout: 60_000,
      });
    const dry = node(["scripts/import-csv.mjs", ...CSV_ARGS, "--dry-run"]);
    expect(dry.stderr).not.toMatch(/Error|ERR_/);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`Dry run for ${HOST}. It wrote nothing.`);
    const help = node(["scripts/import-stop.mjs", "--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: npm run import:stop -- --domain <host>");
    const noToken = node(["scripts/import-stop.mjs", "--domain", HOST]);
    expect(noToken.status).toBe(1);
    expect(noToken.stderr).toContain("Set CLOUDFLARE_API_TOKEN to your setup token first.");
  });
});

describe("the dry run", () => {
  it("makes no API call without a token, and saves the report", async () => {
    const report = join(tempDir(), "csv-dry-run.csv");
    const calls: string[] = [];
    const res = await runCsv([...CSV_ARGS, "--dry-run", "--report", report], {
      fetch: async (input: string) => {
        calls.push(input);
        throw new Error("no call");
      },
    });
    expect(res.code, res.text()).toBe(0);
    expect(calls).toEqual([]);
    const text = res.text();
    expect(text).toContain(
      "Columns that are not read (none of their cells leaves this computer): IP.",
    );
    expect(text).toContain("Line 5: ADMIN: Create with a new slug as admin-1.");
    expect(text).toContain("mixed: Mixed, mixed: Mixed keeps the slug, the others: skip");
    expect(text).toContain("The links that exist are checked when the import writes");
    expect(text).toContain("This was a dry run. Nothing was written.");
    // The CSV report: one line for each link, through shared/csv.ts, only for the owner.
    const csv = readFileSync(report, "utf8");
    expect(csv.split("\r\n")[0]).toContain('"section","line","key","part","slug","action"');
    expect(csv).toContain("'=HYPERLINK");
    expect(statSync(report).mode & 0o777).toBe(0o600);
    // No IP address of the file in the output or the report.
    for (const part of IP_PARTS) {
      expect(text).not.toContain(part);
      expect(csv).not.toContain(part);
    }
    // The report file is never overwritten.
    const again = await runCsv([...CSV_ARGS, "--dry-run", "--report", report]);
    expect(again.code).toBe(1);
    expect(again.text()).toContain("exists");
  });

  it("estimates the Safe Browsing checks with the plan values of wrangler.jsonc (I5)", async () => {
    const lines = ["slug,destination"];
    for (let i = 0; i < 60; i++) lines.push(`p${i},https://a${i}.example.com/p/q?x=${i}`);
    const args = [
      "--file",
      file("plan.csv", `${lines.join("\n")}\n`),
      "--domain",
      HOST,
      "--format",
      "csv",
      "--dry-run",
    ];
    // The Free values (the defaults of wrangler.jsonc): a share of 40 hashes a day.
    const free = await runCsv(args);
    expect(free.code, free.text()).toBe(0);
    expect(free.text()).toMatch(
      /For the 60 new links of this file, that takes about \d\d days with the Free plan values\./,
    );
    // The Paid values (no write budget): one checks run, and no daily limit.
    const paid = await runCsv(args, {
      configPath: configWith({ D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" }),
    });
    expect(paid.code, paid.text()).toBe(0);
    expect(paid.text()).toContain(
      "For the 60 new links of this file, that takes about 1 checks run with the Paid plan values (one run a day).",
    );
    expect(paid.text()).toContain("the import has no daily limit");
    expect(paid.text()).not.toContain("Free plan values");
  });

  it("prints no control, bidirectional, or zero-width character of the file", async () => {
    const path = file(
      "odd.csv",
      [
        "slug,destination,created_at,clicks",
        `a${ESC}[2Jb,https://example.com/a,,`,
        `c${RLO}d,https://example.com/c,,`,
        `ok,https://example.com/ok,x${LRI}y${ZWSP}z,1${ALM}2`,
        "",
      ].join("\n"),
    );
    const res = await runCsv(["--file", path, "--domain", HOST, "--format", "csv", "--dry-run"]);
    expect(res.code, res.text()).toBe(0);
    const text = res.text();
    for (const c of [ESC, RLO, LRI, ZWSP, ALM]) expect(text).not.toContain(c);
    expect(text).toContain("Line 2: a?[2Jb: Skip.");
    expect(text).toContain("Line 4: ok: x?y?z");
  });

  it("stops at a file that breaks a rule of its format, with the line", async () => {
    const broken = await runCsv([
      "--file",
      join("test", "fixtures", "csv", "broken-quote.csv"),
      "--domain",
      HOST,
      "--format",
      "csv",
      "--dry-run",
    ]);
    expect(broken.code).toBe(1);
    expect(broken.text()).toContain("Line 3 has text after the closing quote of a cell.");
    expect(broken.text()).toContain("Nothing was written.");
    const utf16 = file("utf16.csv", new Uint8Array([0xff, 0xfe, 0x73, 0x00]));
    const res = await runCsv(["--file", utf16, "--domain", HOST, "--format", "csv", "--dry-run"]);
    expect(res.code).toBe(1);
    expect(res.text()).toContain("The file is UTF-16, not UTF-8.");
    const notBitly = await runCsv([
      "--file",
      GENERIC,
      "--domain",
      HOST,
      "--format",
      "bitly",
      "--dry-run",
    ]);
    expect(notBitly.code).toBe(1);
    expect(notBitly.text()).toContain("This file is not a Bitly export");
  });

  it("Bitly: names the short domains of the file, and reads the one of --bitly-host", async () => {
    const args = ["--file", BITLY, "--domain", HOST, "--format", "bitly", "--dry-run"];
    const none = await runCsv(args);
    expect(none.code, none.text()).toBe(0);
    expect(none.text()).toContain("No link of the file is on the short domain of this import.");
    expect(none.text()).toContain("Pass it with --bitly-host.");
    expect(none.text()).toContain("The short domains of the file: brand.example, bit.ly.");
    const brand = await runCsv([...args, "--bitly-host", "brand.example", "--keep-first"]);
    expect(brand.code, brand.text()).toBe(0);
    const text = brand.text();
    expect(text).toContain("Short domain of the links: brand.example.");
    expect(text).toContain(
      "Columns that are read: Link, Custom Link, Date Created, Title, Destination URL, Engagements, Status.",
    );
    expect(text).toContain("Of them, links deleted at Bitly, made as deleted links: 2");
    expect(text).toContain("Dates. The file shows the order of the days: month first.");
    expect(text).toContain("Old addresses that will go to another destination: 1");
    expect(text).toContain("promo: Promo, promo: Promo keeps the slug, the others: skip");
    expect(text).not.toContain("The import cannot start");
  });

  it("refuses to write without a token, before it reads the file", async () => {
    const res = await runCsv(CSV_ARGS);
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

  it("a dry run with a token only reads, and sees the domain's links", async () => {
    await d1.db
      .prepare(
        `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, created_at, updated_at)
         VALUES (?1, 'launch', 'https://other.example/', 301, 'pass', 1, 1)`,
      )
      .bind(domainId)
      .run();
    const api = fakeD1Api(d1.db);
    const res = await runCsv([...CSV_ARGS, "--dry-run"], { token: TOKEN, fetch: api.fetch });
    expect(res.code, res.text()).toBe(0);
    expect(api.calls.length).toBeGreaterThan(0);
    expect(writes(api.calls)).toEqual([]);
    expect(res.text()).toContain("Line 2: launch: Keep the CLCK link. Another CLCK link");
    expect(res.text()).toMatch(/The import can write about [\d,]+ rows today/);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    for (const c of api.calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(sent(api.calls))).not.toContain(TOKEN);
  });

  it("imports with the audit row first, and a second run writes no link", async () => {
    const api1 = fakeD1Api(d1.db);
    const first = await runCsv(CSV_ARGS, { token: TOKEN, fetch: api1.fetch, answers: [HOST] });
    expect(first.code, first.text()).toBe(0);
    expect(first.text()).toContain("Links created: 6.");
    const links = await linkRows(d1.db, domainId);
    expect(links).toEqual([
      expect.objectContaining({ slug: "admin-1", offset: 5, tags: null }),
      expect.objectContaining({ slug: "launch", offset: 12, tags: "day-one launch news" }),
      expect.objectContaining({
        slug: "mixed",
        offset: 1,
        destination: "https://example.com/upper",
      }),
      expect.objectContaining({ slug: "nodate", offset: 0 }),
      expect.objectContaining({ slug: "spaced", offset: 0 }),
      expect.objectContaining({ slug: "timed", offset: 42 }),
    ]);
    for (const l of links) expect(l).toMatchObject({ source: "csv-import", import_kind: "csv" });
    const [run] = await rows<{ kind: string; source: string; status: string; settings: string }>(
      d1.db,
      "SELECT kind, source, status, settings FROM import_runs",
    );
    expect(run).toMatchObject({ kind: "csv", source: "cli", status: "done" });
    expect(JSON.parse(run?.settings ?? "")).toEqual({
      timeZone: "UTC",
      clicks: "import",
      addTags: false,
      choices: {
        reserved: "rename",
        invalid: "skip",
        caseCollisions: { mixed: { keep: "Mixed", others: "skip" } },
      },
      maxRowsPerDay: 0,
    });
    expect(
      await rows(d1.db, "SELECT user_id, type, ua_summary, target FROM auth_events ORDER BY id"),
    ).toEqual([
      { user_id: null, type: "import_started", ua_summary: "Command line", target: HOST },
      { user_id: null, type: "import_finished", ua_summary: "Command line", target: HOST },
    ]);
    // The audit row, then the run row, then the first link.
    const order = writes(api1.calls).map((s) => s.sql);
    const event = order.findIndex((sql) => sql.includes("INSERT INTO auth_events"));
    const started = order.findIndex((sql) => sql.includes("INSERT INTO import_runs"));
    const link = order.findIndex((sql) => sql.includes("INSERT INTO links"));
    expect(event).toBeGreaterThan(-1);
    expect(event).toBeLessThan(started);
    expect(started).toBeLessThan(link);
    // A link-only run writes no daily totals and holds no import (Q131).
    for (const t of ["daily_link_stats", "daily_dim_stats", "daily_domain_stats", "clicks"]) {
      expect(await rows(d1.db, `SELECT * FROM ${t}`), t).toEqual([]);
    }
    expect(await rows(d1.db, "SELECT key FROM settings WHERE domain_id = ?1", domainId)).toEqual(
      [],
    );

    const before = {
      links: await rows(d1.db, "SELECT * FROM links ORDER BY id"),
      tags: await rows(d1.db, "SELECT * FROM link_tags ORDER BY link_id, tag"),
      totals: await rows(d1.db, "SELECT * FROM link_totals ORDER BY link_id"),
    };
    const api2 = fakeD1Api(d1.db);
    const second = await runCsv(CSV_ARGS, { token: TOKEN, fetch: api2.fetch, answers: [HOST] });
    expect(second.code, second.text()).toBe(0);
    expect(second.text()).toContain("Links created: 0. Already imported: 6.");
    expect({
      links: await rows(d1.db, "SELECT * FROM links ORDER BY id"),
      tags: await rows(d1.db, "SELECT * FROM link_tags ORDER BY link_id, tag"),
      totals: await rows(d1.db, "SELECT * FROM link_totals ORDER BY link_id"),
    }).toEqual(before);
    // No IP address of the file in any request or output.
    const everything = JSON.stringify([api1.calls, api2.calls]) + first.text() + second.text();
    for (const part of IP_PARTS) expect(everything).not.toContain(part);
  });

  it("stops at a wrong or empty typed name, and without a terminal, before any write", async () => {
    for (const o of [{ answers: ["clck.io"] }, { answers: [""] }, { interactive: false }]) {
      const api = fakeD1Api(d1.db);
      const res = await runCsv(CSV_ARGS, { token: TOKEN, fetch: api.fetch, ...o });
      expect(res.code).toBe(1);
      expect(res.text()).toMatch(/The name did not match|Run this command in a terminal/);
      expect(res.text()).toContain("Nothing was written.");
      expect(writes(api.calls)).toEqual([]);
    }
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM auth_events")).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM links")).toEqual([]);
  });

  it("writes nothing while another import is open, and names npm run import:stop (Q131)", async () => {
    const stop = `npm run import:stop -- --domain ${HOST}`;
    await openRun(d1.db, domainId, "yourls", "y".repeat(64));
    const before = await rows(d1.db, "SELECT * FROM import_runs");
    const api = fakeD1Api(d1.db);
    const res = await runCsv(CSV_ARGS, { token: TOKEN, fetch: api.fetch, answers: [HOST] });
    expect(res.code, res.text()).toBe(1);
    expect(res.text()).toContain(`Another import of ${HOST} is open (run`);
    expect(res.text()).toContain("yourls, 12 of 40 links, 0 of 0 click total rows, paused");
    expect(res.text()).toContain(stop);
    expect(res.text()).not.toContain("[asked to type");
    expect(writes(api.calls)).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual(before);
    expect(await rows(d1.db, "SELECT * FROM auth_events")).toEqual([]);
    // The dry run says so too.
    const dry = await runCsv([...CSV_ARGS, "--dry-run"], { token: TOKEN, fetch: api.fetch });
    expect(dry.code).toBe(0);
    expect(dry.text()).toContain("This import cannot start until it is finished or stopped");

    // The YOURLS command, with a CSV import open.
    await d1.db.prepare("DELETE FROM import_runs").run();
    await openRun(d1.db, domainId, "csv", "c".repeat(64));
    const yourls = fakeD1Api(d1.db);
    const y = await runYourls(YOURLS_ARGS, { token: TOKEN, fetch: yourls.fetch, answers: [HOST] });
    expect(y.code, y.text()).toBe(1);
    expect(y.text()).toContain("csv, 12 of 40 links, paused");
    expect(y.text()).toContain(stop);
    expect(writes(yourls.calls)).toEqual([]);
    expect(await rows(d1.db, "SELECT * FROM links")).toEqual([]);
  });

  it("goes on with a run that the admin started, with the same file and settings", async () => {
    const api = await adminApi(d1.db);
    const settings: LinksSettings = {
      kind: "csv",
      s: {
        timeZone: "UTC",
        clicks: "import",
        addTags: false,
        choices: {
          reserved: "rename",
          invalid: "skip",
          caseCollisions: { mixed: { keep: "Mixed", others: "skip" } },
        },
      },
    };
    const { dry, fp } = await adminDryRun(
      api,
      domainId,
      new Uint8Array(readFileSync(GENERIC)),
      settings,
    );
    const started = await adminStart(api, domainId, settings, dry, fp);
    expect(started.status).toBe(201);
    const res = await runCsv(CSV_ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(res.code, res.text()).toBe(0);
    expect(res.text()).toContain(
      `An import of this file with these settings is open (run ${started.body.run.id})`,
    );
    expect(await rows(d1.db, "SELECT id, source, status, fingerprint FROM import_runs")).toEqual([
      { id: started.body.run.id, source: "admin", status: "done", fingerprint: fp },
    ]);
    expect(await rows(d1.db, "SELECT type FROM auth_events ORDER BY id")).toEqual([
      { type: "import_started" },
      { type: "import_finished" },
    ]);
  });

  it("stops at the write budget, prints the command, and goes on the next day, also in the admin", async () => {
    // 250 links: 3 batches of 502, 502, and 252 rows. 5,600 - 5,000 for the admin = 600 rows a day.
    const lines = ["slug,destination"];
    for (let i = 0; i < 250; i++) lines.push(`l${i},https://example.com/${i}`);
    const path = file("many.csv", `${lines.join("\n")}\n`);
    const args = ["--file", path, "--domain", HOST, "--format", "csv"];
    const configPath = configWith({ D1_WRITE_BUDGET: "5600", MAX_CLICKS_PER_DAY: "0" });
    const day0 = Date.UTC(2026, 11, 1, 15, 0, 0);
    let now = day0;
    const first = await runCsv(args, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
      configPath,
      now: () => now,
    });
    expect(first.code, first.text()).toBe(2);
    expect(first.text()).toContain("Today's limit is reached.");
    expect(first.text()).toContain("after 2026-12-02T00:00:00.000Z (00:00 UTC)");
    expect(first.text()).toContain(`npm run import:csv -- ${args.join(" ")}`);
    const [paused] = await rows<{ id: number; status: string; links_done: number }>(
      d1.db,
      "SELECT id, status, links_done FROM import_runs",
    );
    expect(paused).toMatchObject({ status: "paused", links_done: 100 });

    // The admin finds the same run for the same file and settings (the same fingerprint).
    const admin = await adminApi(d1.db);
    const settings: LinksSettings = {
      kind: "csv",
      s: {
        timeZone: "UTC",
        clicks: "keep",
        addTags: false,
        choices: { reserved: "skip", invalid: "skip" },
      },
    };
    const { dry, fp } = await adminDryRun(
      admin,
      domainId,
      new Uint8Array(readFileSync(path)),
      settings,
    );
    const resumed = await adminStart(admin, domainId, settings, dry, fp);
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ resumed: true, run: { id: paused?.id } });
    // Another setting is another import: the admin refuses it while this one is open (Q131).
    const other: LinksSettings = { kind: "csv", s: { ...settings.s, clicks: "import" } };
    const otherDry = await adminDryRun(admin, domainId, new Uint8Array(readFileSync(path)), other);
    const refused = await adminStart(admin, domainId, other, otherDry.dry, otherDry.fp);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: "import_open" }, run: { id: paused?.id } });

    let codes = [first.code];
    for (let day = 1; day <= 5 && codes[codes.length - 1] !== 0; day++) {
      now = day0 + day * 86_400_000;
      const next = await runCsv(args, {
        token: TOKEN,
        fetch: fakeD1Api(d1.db).fetch,
        answers: [HOST],
        configPath,
        now: () => now,
      });
      codes = [...codes, next.code];
      expect(next.text()).toContain("goes on where it stopped");
    }
    expect(codes).toEqual([2, 2, 0]);
    expect(await rows(d1.db, "SELECT id, status FROM import_runs")).toEqual([
      { id: paused?.id, status: "done" },
    ]);
    expect((await rows(d1.db, "SELECT id FROM links")).length).toBe(250);
    // No day went over its budget.
    const usage = await rows<{ import_rows: number }>(d1.db, "SELECT import_rows FROM write_usage");
    expect(usage.length).toBe(3);
    for (const u of usage) expect(u.import_rows).toBeLessThanOrEqual(600);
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
      for (const command of [runCsv, runStop]) {
        const args = command === runCsv ? CSV_ARGS : ["--domain", HOST];
        const res = await command(args, { token: TOKEN, fetch, answers: [HOST] });
        outputs.push(res.text());
      }
    }
    for (const text of outputs) expect(text).not.toContain(TOKEN);
    expect(outputs[2]).toContain("needs the permission D1 Edit");
    expect(outputs[4]).toContain("Cloudflare does not accept the token");
    expect(outputs[8]).toContain("Could not reach the Cloudflare API.");
  });

  it("--clicks reset lists the links that go to 0, asks for the name again, and writes its audit row first", async () => {
    const first = await runCsv(CSV_ARGS, {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(first.code, first.text()).toBe(0);
    // A link of an earlier CSV import that is not in the file keeps its number.
    await d1.db
      .prepare(
        `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, source,
           import_kind, imported_click_offset, created_at, updated_at)
         VALUES (?1, 'other', 'https://example.com/other', 301, 'pass', 'csv-import', 'csv', 77, 1, 1)`,
      )
      .bind(domainId)
      .run();
    const events = await rows(d1.db, "SELECT * FROM auth_events ORDER BY id");
    const runs = await rows(d1.db, "SELECT * FROM import_runs ORDER BY id");
    const args = [...CSV_ARGS, "--clicks", "reset"];

    for (const answers of [[HOST, "clck.io"], [HOST, ""], ["clck.io"]]) {
      const api = fakeD1Api(d1.db);
      const no = await runCsv(args, { token: TOKEN, fetch: api.fetch, answers });
      expect(no.code).toBe(1);
      expect(no.text()).toContain("The name did not match. Nothing was written.");
      expect(writes(api.calls)).toEqual([]);
    }
    expect(await rows(d1.db, "SELECT * FROM auth_events ORDER BY id")).toEqual(events);
    expect(await rows(d1.db, "SELECT * FROM import_runs ORDER BY id")).toEqual(runs);

    const api = fakeD1Api(d1.db);
    const res = await runCsv(args, { token: TOKEN, fetch: api.fetch, answers: [HOST, HOST] });
    expect(res.code, res.text()).toBe(0);
    const text = res.text();
    expect(text).toContain("Links whose click count goes to 0: 4");
    expect(text).toContain("  - launch: 12 to 0");
    expect(text.split(`[asked to type ${HOST}]`).length - 1).toBe(2);
    expect(text.indexOf("Links whose click count goes to 0")).toBeLessThan(
      text.lastIndexOf(`[asked to type ${HOST}]`),
    );
    const offsets = Object.fromEntries(
      (await linkRows(d1.db, domainId)).map((l) => [l.slug, l.offset]),
    );
    expect(offsets).toEqual({
      "admin-1": 0,
      launch: 0,
      mixed: 0,
      nodate: 0,
      other: 77,
      spaced: 0,
      timed: 0,
    });
    expect(
      (await rows<{ type: string }>(d1.db, "SELECT type FROM auth_events ORDER BY id")).map(
        (e) => e.type,
      ),
    ).toEqual([
      "import_started",
      "import_finished",
      "import_offsets_reset",
      "import_started",
      "import_finished",
    ]);
    // The `reset` audit row is written before the run row and before any link changes.
    const order = writes(api.calls);
    const reset = order.findIndex((s) => s.params.includes("import_offsets_reset"));
    const started = order.findIndex((s) => s.params.includes("import_started"));
    const run = order.findIndex((s) => s.sql.includes("INSERT INTO import_runs"));
    const link = order.findIndex((s) => s.sql.includes("INSERT INTO links"));
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(started);
    expect(started).toBeLessThan(run);
    expect(run).toBeLessThan(link);
  });

  it("never sends a reserved path as a slug, in any case (section 17)", async () => {
    const reserved = [
      "Admin",
      "LOGIN",
      "Api",
      "_Health",
      "Robots.TXT",
      "favicon.ico",
      "Yourls-Api.php",
    ];
    const path = file(
      "reserved.csv",
      `slug,destination\n${[...reserved, "ok"].map((s) => `${s},https://example.com/${s}`).join("\n")}\n`,
    );
    const api = fakeD1Api(d1.db);
    const res = await runCsv(["--file", path, "--domain", HOST, "--format", "csv"], {
      token: TOKEN,
      fetch: api.fetch,
      answers: [HOST],
    });
    expect(res.code, res.text()).toBe(0);
    expect(sentSlugs(api.calls)).toEqual(["ok"]);
    expect((await linkRows(d1.db, domainId)).map((l) => l.slug)).toEqual(["ok"]);
    // The link rules of the batch refuse them too, as the admin route does.
    const runId = await openRun(d1.db, domainId, "csv", "r".repeat(64), "running");
    const step = {
      db: d1.db,
      config: { d1WriteBudget: 90_000, maxClicksPerDay: 7_500 },
      now: Date.now(),
      domainId,
      runId,
      kind: "csv",
    };
    const results = (await lib.writeCheckedLinks(
      step,
      reserved.map((slug) => ({
        slug,
        destination: "https://example.com/x",
        title: null,
        utm: null,
        created_at: null,
        imported_click_offset: null,
      })),
      reserved.length,
      false,
      { linkOnly: true },
    )) as LinkWriteResult[];
    expect(results.map((r) => r.status)).toEqual(reserved.map(() => "refused"));
    for (const s of sentSlugs(api.calls)) expect(isReservedSlug(s)).toBe(false);
    expect((await linkRows(d1.db, domainId)).map((l) => l.slug)).toEqual(["ok"]);
  });
});

describe("--local and the admin API", () => {
  const CSV = [
    "slug,destination,title,tags,created_at,clicks,note,IP",
    'launch,https://example.com/launch?utm_source=news&utm_medium=email,Launch day,"news;Launch",2026-11-28,12,first note,192.0.2.10',
    "pricing,https://example.com/pricing,Pricing,,2026-11-27 09:30:00,7,,198.51.100.7",
    "nodate,https://example.com/nodate,,,not a date,abc,,203.0.113.5",
    "Admin,https://example.com/admin,,,,5,,192.0.2.11",
    "Mixed,https://example.com/upper,,,,1,,192.0.2.12",
    "mixed,https://example.com/lower,,,,2,,192.0.2.13",
    "b,https://example.com/b,,,,3,,192.0.2.14",
    'zz,https://example.com/zz,"=HYPERLINK(""https://evil.example"")",t1;t2,2026-11-26T10:00:00+01:00,,,192.0.2.15',
    "launch,https://example.com/dup,,,,9,,192.0.2.16",
    "",
  ].join("\n");

  /** A domain with a YOURLS import before (Q54): `b` is a keyword that YOURLS gave out. */
  async function seed(db: Db): Promise<number> {
    const id = await seedDomain(db);
    await db
      .prepare(
        "INSERT INTO settings (domain_id, key, value) VALUES (?1, 'yourls_next_id', '40'), (?1, 'yourls_convert', '36')",
      )
      .bind(id)
      .run();
    return id;
  }

  const cases: { name: string; path: () => string; args: string[]; settings: LinksSettings }[] = [
    {
      name: "a CSV file",
      path: () => file("links.csv", CSV),
      args: ["--format", "csv", "--reserved", "rename", "--keep-first", "--others", "rename"],
      settings: {
        kind: "csv",
        s: {
          timeZone: "UTC",
          clicks: "import",
          addTags: false,
          choices: {
            reserved: "rename",
            invalid: "skip",
            caseCollisions: { mixed: { keep: "Mixed", others: "rename" } },
          },
        },
      },
    },
    {
      name: "a Bitly export",
      path: () => BITLY,
      args: ["--format", "bitly", "--bitly-host", "brand.example", "--reserved", "rename"],
      settings: {
        kind: "bitly",
        s: {
          host: "brand.example",
          dates: "mdy",
          deleted: "tombstone",
          clicks: "import",
          choices: {
            reserved: "rename",
            invalid: "skip",
            caseCollisions: { promo: { keep: "promo", others: "skip" } },
          },
        },
      },
    },
  ];

  for (const c of cases) {
    it(`writes the same rows in every table as the admin API, for ${c.name}`, async () => {
      const path = c.path();
      // The admin API, in the Worker's code, on one local D1.
      const admin = await localD1(tempDir());
      await migrate(admin.db);
      const adminDomain = await seed(admin.db);
      await importThroughAdmin(admin.db, adminDomain, path, c.settings);

      // --local, on another local D1. The CLI opens it itself, as with `wrangler dev`.
      const localPath = tempDir();
      const prepare = await localD1(localPath);
      await migrate(prepare.db);
      await seed(prepare.db);
      await prepare.dispose();
      const picks =
        c.settings.kind === "bitly"
          ? ["--collisions", file("picks.json", '{"promo": "promo"}')]
          : [];
      const res = await runCsv(["--file", path, "--domain", HOST, ...c.args, ...picks, "--local"], {
        answers: [HOST],
        configPath: "wrangler.jsonc",
        local: { persistPath: localPath },
      });
      expect(res.code, res.text()).toBe(0);
      expect(res.text()).toContain("in the local database of wrangler dev");

      const local = await localD1(localPath);
      try {
        const a = await everyTable(admin.db);
        const b = await everyTable(local.db);
        expect(b).toEqual(a);
        expect((b.links ?? []).length).toBeGreaterThan(4);
        expect(b.link_tags?.length ?? 0).toBe(c.settings.kind === "csv" ? 4 : 0);
        expect(await rows(local.db, "SELECT source, created_by FROM import_runs")).toEqual([
          { source: "cli", created_by: null },
        ]);
        expect(await rows(admin.db, "SELECT source FROM import_runs")).toEqual([
          { source: "admin" },
        ]);
        const slugs = (await rows<{ slug: string }>(local.db, "SELECT slug FROM links")).map(
          (r) => r.slug,
        );
        // YOURLS gave out `b` (Q54): it is not a link.
        if (c.settings.kind === "csv") expect(slugs).not.toContain("b");
        for (const s of slugs) expect(isReservedSlug(s)).toBe(false);
      } finally {
        await local.dispose();
        await admin.dispose();
      }
    });
  }

  it("says to apply the migrations when the local database is older", async () => {
    const path = tempDir();
    const old = await localD1(path);
    await migrate(old.db, "0015");
    await seedDomain(old.db);
    await old.dispose();
    const res = await runCsv([...CSV_ARGS, "--local"], {
      answers: [HOST],
      configPath: "wrangler.jsonc",
      local: { persistPath: path },
    });
    expect(res.code).toBe(1);
    expect(res.text()).toContain("Run npm run db:migrate:local first.");
    expect(res.text()).not.toContain("no such column");
  });
});

describe("npm run import:stop", () => {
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

  it("refuses --yes, and refuses when no import is open", async () => {
    const yes = await runStop(["--domain", HOST, "--yes"]);
    expect(yes.code).toBe(1);
    expect(yes.text()).toContain("There is no --yes");
    const api = fakeD1Api(d1.db);
    const res = await runStop(["--domain", HOST], { token: TOKEN, fetch: api.fetch });
    expect(res.code).toBe(1);
    expect(res.text()).toContain(`No import of ${HOST} is open. Nothing changed.`);
    expect(res.text()).not.toContain("[asked to type");
    expect(writes(api.calls)).toEqual([]);
  });

  it("changes nothing at a wrong or empty name, or without a terminal", async () => {
    await openRun(d1.db, domainId, "csv", "c".repeat(64));
    const before = await rows(d1.db, "SELECT * FROM import_runs");
    for (const o of [{ answers: ["clck.io"] }, { answers: [""] }, { interactive: false }]) {
      const api = fakeD1Api(d1.db);
      const res = await runStop(["--domain", HOST], { token: TOKEN, fetch: api.fetch, ...o });
      expect(res.code).toBe(1);
      expect(res.text()).toContain("Nothing changed.");
      expect(writes(api.calls)).toEqual([]);
    }
    expect(await rows(d1.db, "SELECT * FROM import_runs")).toEqual(before);
    expect(await rows(d1.db, "SELECT * FROM auth_events")).toEqual([]);
  });

  it("writes the audit row first, then stops the run, which then takes no batch", async () => {
    const runId = await openRun(d1.db, domainId, "csv", "c".repeat(64));
    const api = fakeD1Api(d1.db);
    const res = await runStop(["--domain", HOST], {
      token: TOKEN,
      fetch: api.fetch,
      answers: [HOST],
      now: () => 1_000,
    });
    expect(res.code, res.text()).toBe(0);
    expect(res.text()).toContain(`run ${runId}, csv, 12 of 40 links, paused`);
    expect(res.text()).toContain(`Stopped run ${runId} of ${HOST}. Its links stay.`);
    const order = writes(api.calls).map((s) => s.sql);
    const event = order.findIndex((sql) => sql.includes("INSERT INTO auth_events"));
    const status = order.findIndex((sql) => /UPDATE import_runs/.test(sql));
    expect(event).toBeGreaterThan(-1);
    expect(event).toBeLessThan(status);
    expect(await rows(d1.db, "SELECT user_id, type, ua_summary, target FROM auth_events")).toEqual([
      { user_id: null, type: "import_stopped", ua_summary: "Command line", target: HOST },
    ]);
    expect(await rows(d1.db, "SELECT status FROM import_runs")).toEqual([{ status: "stopped" }]);
    const step = {
      db: d1.db,
      config: { d1WriteBudget: 90_000, maxClicksPerDay: 7_500 },
      now: Date.now(),
      domainId,
      runId,
      kind: "csv",
    };
    const link = {
      slug: "late",
      destination: "https://example.com/late",
      title: null,
      utm: null,
      created_at: null,
      imported_click_offset: null,
    };
    await expect(
      lib.writeCheckedLinks(step, [link], 1, false, { linkOnly: true }),
    ).rejects.toMatchObject({
      problem: "not_open",
    });
    expect(await rows(d1.db, "SELECT * FROM links")).toEqual([]);
  });

  it("needs --run when the domain has more than one open import", async () => {
    const a = await openRun(d1.db, domainId, "csv", "a".repeat(64));
    const b = await openRun(d1.db, domainId, "bitly", "b".repeat(64));
    const api = fakeD1Api(d1.db);
    const res = await runStop(["--domain", HOST], {
      token: TOKEN,
      fetch: api.fetch,
      answers: [HOST],
    });
    expect(res.code).toBe(1);
    expect(res.text()).toContain("Pass --run with the number of the run to stop. Nothing changed.");
    expect(writes(api.calls)).toEqual([]);
    const one = await runStop(["--domain", HOST, "--run", String(b)], {
      token: TOKEN,
      fetch: fakeD1Api(d1.db).fetch,
      answers: [HOST],
    });
    expect(one.code, one.text()).toBe(0);
    expect(await rows(d1.db, "SELECT id, status FROM import_runs ORDER BY id")).toEqual([
      { id: a, status: "paused" },
      { id: b, status: "stopped" },
    ]);
  });

  it("stops an import of the local database with --local", async () => {
    const path = tempDir();
    const local = await localD1(path);
    await migrate(local.db);
    const id = await seedDomain(local.db);
    await openRun(local.db, id, "bitly", "b".repeat(64), "running");
    await local.dispose();
    const res = await runStop(["--domain", HOST, "--local"], {
      answers: [HOST],
      configPath: "wrangler.jsonc",
      local: { persistPath: path },
    });
    expect(res.code, res.text()).toBe(0);
    const after = await localD1(path);
    try {
      expect(await rows(after.db, "SELECT status FROM import_runs")).toEqual([
        { status: "stopped" },
      ]);
      expect(await rows(after.db, "SELECT type FROM auth_events")).toEqual([
        { type: "import_stopped" },
      ]);
    } finally {
      await after.dispose();
    }
  });
});
