// `npm run import:yourls -- --file <dump.sql> --domain <host> --convert <36|62> [options]`:
// imports a YOURLS `mysqldump` file into one domain (docs/plan-phase-2.md, Task 13).
//
// - The same importer as the admin: the core of shared/importers/ reads the dump (never the
//   IP columns), the link rules of shared/link-rules.ts check each link, and the statements of
//   shared/importers/sql.ts write it, run by src/importers/write.ts with the budget gate inside
//   each batch. The CLI and the Worker differ only in how a statement reaches D1.
// - It writes with the D1 `query` API and the setup token in CLOUDFLARE_API_TOKEN from your
//   shell (Q41). The token is never stored, printed, or put in an error. The account ID and
//   the database ID come from wrangler.jsonc.
// - `--dry-run` writes nothing. Without CLOUDFLARE_API_TOKEN it makes no API call at all.
// - Before the first write, the command shows the domain and the numbers, and you type the
//   domain name. There is no --yes.
// - `--local` writes to the local D1 database of `wrangler dev`, for a test. It never uses
//   the remote database.
// - The budget numbers (D1_WRITE_BUDGET, MAX_CLICKS_PER_DAY) come from the local wrangler.jsonc.
//   The command prints them and says so before the typed name. With the token, it also reads
//   the vars of the deployed Worker (one GET; the setup token's Workers Scripts permission
//   covers it) and writes nothing when they differ.
//
// Node.js loads the TypeScript files of shared/ and src/ with type stripping (Q57):
// `npm run import:yourls` runs `node --experimental-strip-types scripts/import-yourls.mjs`.

import { randomBytes } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dayOf, formatDay } from "../shared/day.ts";
import { Fingerprint } from "../shared/importers/fingerprint.ts";
import { checkImportLink } from "../shared/importers/link-row.ts";
import {
  domainByHostnameStatement,
  eventStatement,
  existingLinksStatement,
  openRunStatement,
  openRunsStatement,
  usageReadStatement,
} from "../shared/importers/sql.ts";
import { TimeZone } from "../shared/importers/timezone.ts";
import { collisionGroups } from "../shared/importers/yourls/collisions.ts";
import { detect, PREFIX_PATTERN } from "../shared/importers/yourls/detect.ts";
import {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_ROWS_PER_DAY,
  dryRun,
  fingerprintSettings,
  writeImport,
} from "../shared/importers/yourls/index.ts";
import {
  ACTION_TEXT,
  BLOCKER_TEXT,
  dryRunCsv,
  REASON_TEXT,
  runReport,
} from "../shared/importers/yourls/report.ts";
import { readConfig } from "../src/config.ts";
import {
  clearStep,
  finishStep,
  ImportStop,
  nextMidnight,
  parseClearCursor,
  parseFinishCursor,
  pauseRun,
  readRunState,
  startRun,
  writeLinkBatch,
  writeTotalsBatch,
} from "../src/importers/write.ts";
import { parseJsonc } from "./jsonc.mjs";
import { CfError, createCf, listAccounts } from "./lib/cf-api.mjs";
import { checkBatchRollback, checkParamTypes, createD1Rest, D1RestError } from "./lib/d1-rest.mjs";
import { normalizeHostname } from "./lib/hostname.mjs";
import { createIo } from "./lib/io.mjs";

export const USAGE = `Usage: npm run import:yourls -- --file <dump.sql> --domain <host> --convert <36|62> [options]

Required:
  --file <path>             The mysqldump file of the YOURLS tables.
  --domain <host>           The CLCK domain to import into. It must exist in the admin.
  --convert <36|62>         YOURLS_URL_CONVERT in the config.php of YOURLS (36 when it is not set).

Settings:
  --prefix <prefix>         The YOURLS table prefix. Default: found in the dump.
  --php-timezone <zone>     Default UTC. Change it only when a plugin changed it in YOURLS.
  --mysql-timezone <zone>   The time zone of the YOURLS database, for example America/Chicago.
  --all-dims                Also import devices, browsers, and operating systems.
  --reserved skip|rename    Keywords that are reserved paths. Default skip.
  --invalid skip|rename     Keywords with characters that CLCK does not allow. Default skip.
  --keep <keyword>          In a case collision, the keyword that keeps the slug. Repeat it.
  --keep-file <path>        A file with one --keep keyword on each line.
  --keep-first              In each case collision without --keep, the first keyword keeps the slug.
  --others skip|rename      The other keywords of a case collision. Default skip.
  --max-rows <n>            At most n rows a day for this import (lower than the write budget).

Run:
  --dry-run                 Read the dump and print the report. Writes nothing.
  --report <file.csv>       Save the dry-run report as CSV (one line for each link).
  --local                   Write to the local database of wrangler dev, for a test.

Set CLOUDFLARE_API_TOKEN to your setup token to write. The import asks you to type the
domain name before it writes. There is no --yes. See docs/setup.md, "Import from YOURLS".`;

/** The audit log shows this where it shows the browser of a sign-in. */
export const CLI_UA = "Command line";

const READ_CHUNK = 1024 * 1024;
/**
 * Counters of the click totals that the dry run holds in memory: twice the browser's limit
 * (shared/importers/yourls/index.ts, about 140 bytes each, so about 840 MB at most). Node.js
 * has more memory than the Web Worker of a browser tab. The limit changes no number of an
 * import: a dump that needs more stops the dry run with a blocker.
 */
const CLI_MAX_ENTRIES = 2 * DEFAULT_MAX_ENTRIES;
const EXISTING_PAGE = 1000;
const LIST_MAX = 10;
const PROGRESS_EVERY = 10;
const KEEP_FILE_MAX = 10 * 1024 * 1024;
const PLACEHOLDER_DATABASE = "00000000-0000-0000-0000-000000000000";

const VALUE_FLAGS = new Set([
  "file",
  "domain",
  "prefix",
  "convert",
  "php-timezone",
  "mysql-timezone",
  "reserved",
  "invalid",
  "keep",
  "keep-file",
  "others",
  "max-rows",
  "report",
]);
const BOOLEAN_FLAGS = new Set(["dry-run", "local", "all-dims", "keep-first", "help"]);

/** A problem with the command line. Nothing was read or written. */
export class UsageError extends Error {}

/** The command stops here, with this message and exit code. */
class Stop extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const camel = (flag) => flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** The flags of the command line. Throws UsageError for an unknown or broken flag. */
export function parseImportArgs(argv) {
  const out = { keep: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (!arg.startsWith("--")) throw new UsageError(`Unexpected argument: ${safe(arg)}`);
    let flag = arg.slice(2);
    let value;
    const eq = flag.indexOf("=");
    if (eq !== -1) {
      value = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (flag === "yes" || flag === "y" || flag === "confirm") {
      throw new UsageError(
        "There is no --yes or --confirm. The import asks you to type the domain name before it writes.",
      );
    }
    if (flag === "timezone") {
      throw new UsageError(
        "--timezone is replaced by two settings: --php-timezone (default UTC) and --mysql-timezone. See docs/setup.md.",
      );
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      if (value !== undefined) throw new UsageError(`--${flag} takes no value.`);
      out[camel(flag)] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new UsageError(`Unknown option --${safe(flag)}.`);
    if (value === undefined) {
      value = argv[i + 1];
      i++;
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`--${flag} needs a value.`);
      }
    }
    if (flag === "keep") out.keep.push(value);
    else if (out[camel(flag)] !== undefined) throw new UsageError(`--${flag} is given twice.`);
    else out[camel(flag)] = value;
  }
  return out;
}

const choice = (value, flag) => {
  if (value === undefined) return "skip";
  if (value !== "skip" && value !== "rename") throw new UsageError(`--${flag} is skip or rename.`);
  return value;
};

/** The checked options. Throws UsageError. */
export function checkOptions(flags) {
  if (!flags.file) throw new UsageError("--file is missing: the mysqldump file of YOURLS.");
  if (!flags.domain) throw new UsageError("--domain is missing: the CLCK domain to import into.");
  const raw = flags.domain.trim().toLowerCase();
  // `localhost` has one label. It is a domain only in the local database of wrangler dev.
  const host =
    normalizeHostname(flags.domain) ??
    (flags.local && /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(raw) ? raw : null);
  if (!host) throw new UsageError("--domain is a hostname, for example clck.io.");
  if (flags.convert !== "36" && flags.convert !== "62") {
    throw new UsageError(
      "--convert is 36 or 62: YOURLS_URL_CONVERT in the config.php of YOURLS. YOURLS uses 36 when it is not set.",
    );
  }
  if (flags.prefix !== undefined && !PREFIX_PATTERN.test(flags.prefix)) {
    throw new UsageError("--prefix can have only letters, digits, _ and $.");
  }
  const php = flags.phpTimezone ?? "UTC";
  if (!TimeZone.parse(php)) {
    throw new UsageError(
      "--php-timezone is not a time zone. Use a name such as UTC or America/Chicago.",
    );
  }
  if (flags.mysqlTimezone !== undefined && !TimeZone.parse(flags.mysqlTimezone)) {
    throw new UsageError(
      "--mysql-timezone is not a time zone. Use the value of: SELECT @@global.time_zone, @@system_time_zone;",
    );
  }
  let maxRows = 0;
  if (flags.maxRows !== undefined) {
    if (!/^\d{1,10}$/.test(flags.maxRows) || Number(flags.maxRows) < 1) {
      throw new UsageError("--max-rows is a whole number of rows, 1 or more.");
    }
    maxRows = Math.min(Number(flags.maxRows), 1_000_000_000);
  }
  return {
    file: flags.file,
    host,
    prefix: flags.prefix ?? null,
    convert: Number(flags.convert),
    php,
    mysql: flags.mysqlTimezone ?? null,
    dims: flags.allDims ? "all" : "basic",
    reserved: choice(flags.reserved, "reserved"),
    invalid: choice(flags.invalid, "invalid"),
    others: choice(flags.others, "others"),
    keep: flags.keep,
    keepFile: flags.keepFile ?? null,
    keepFirst: Boolean(flags.keepFirst),
    maxRows,
    report: flags.report ?? null,
    dryRun: Boolean(flags.dryRun),
    local: Boolean(flags.local),
  };
}

/**
 * A text from the dump, safe to print: control characters and bidirectional overrides become
 * `?`, so a hostile dump cannot move the cursor or hide text in the terminal.
 */
export function safe(text) {
  return String(text ?? "").replace(/[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, "?");
}

const n = (value) => Number(value).toLocaleString("en-US");
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}...` : text);

/** One argument for a shell command line. */
function shellArg(arg) {
  return /^[A-Za-z0-9_\-.,:/=@%+]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The command to run again: the same arguments, without --report (its file exists now). */
export function againCommand(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--report") {
      i++;
      continue;
    }
    if (a.startsWith("--report=") || a === "--") continue;
    out.push(shellArg(a));
  }
  return `npm run import:yourls -- ${out.join(" ")}`;
}

/** The file as text chunks. Each chunk's bytes go to `onBytes` first (the fingerprint). */
async function* readChunks(path, onBytes) {
  const decoder = new TextDecoder("utf-8");
  for await (const buffer of createReadStream(path, { highWaterMark: READ_CHUNK })) {
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (onBytes) await onBytes(bytes);
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

/** Reads the dump once: the dry run and the fingerprint of the same bytes. */
async function readDryRun(path, settings, context, rowsPerDay) {
  const fp = new Fingerprint();
  const dry = await dryRun(() => readChunks(path, (bytes) => fp.update(bytes)), settings, context, {
    rowsPerDay,
    maxEntries: CLI_MAX_ENTRIES,
  });
  return { dry, fingerprint: await fp.digest(fingerprintSettings(settings, context)) };
}

// ---------------------------------------------------------------------------------------
// The database

const prep = (db, s) => db.prepare(s.sql).bind(...s.params);

/** The ID of the D1 database in wrangler.jsonc (binding DB). */
function databaseOf(config) {
  const entry = (config.d1_databases ?? []).find((d) => d.binding === "DB");
  return { id: String(entry?.database_id ?? ""), name: String(entry?.database_name ?? "") };
}

/**
 * True when the database has the schema that this importer writes: `write_usage.api_rows`
 * (migration 0008) is its newest column. SQLite keeps the columns of a table, also the added
 * ones, in the table's SQL text. A database of an older CLCK would fail later with a raw
 * SQL error ("no such column"), so the import stops before its first statement.
 */
async function schemaIsCurrent(db) {
  const row = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'write_usage'")
    .first();
  return /\bapi_rows\b/.test(String(row?.sql ?? ""));
}

/** The local D1 database of `wrangler dev`, with wrangler's own local runtime. */
export async function openLocalD1({ configPath, persistPath }) {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({
    configPath,
    persist: persistPath ? { path: persistPath } : true,
    // Never a remote binding: --local writes only to the database on this computer.
    remoteBindings: false,
  });
  return { db: proxy.env.DB, close: () => proxy.dispose() };
}

/**
 * The database to read and write: the local D1 with --local, the D1 `query` API with the
 * token, or null (a dry run without a token makes no API call).
 */
async function openDatabase(o, ctx) {
  const { deps, config, token } = ctx;
  if (o.local) {
    const local = await (deps.openLocal ?? openLocalD1)({
      configPath: deps.configPath,
      persistPath: deps.localPersistPath,
    });
    const tables = await local.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'import_runs'")
      .first();
    if (!tables) {
      await local.close();
      throw new Stop("The local database has no CLCK tables. Run npm run db:migrate:local first.");
    }
    if (!(await schemaIsCurrent(local.db))) {
      await local.close();
      throw new Stop(
        "The local database is from an older version of CLCK. Run npm run db:migrate:local first.",
      );
    }
    return { ...local, remote: false, label: "the local database of wrangler dev" };
  }
  if (!token) return null;
  const database = databaseOf(config);
  if (!database.id || database.id === PLACEHOLDER_DATABASE) {
    throw new Stop(
      "wrangler.jsonc has no database ID (d1_databases, binding DB). Run npm run setup first.",
    );
  }
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  let accountId =
    text(config.account_id) ||
    text(config.vars?.CF_ACCOUNT_ID) ||
    text(deps.env.CLOUDFLARE_ACCOUNT_ID);
  if (!accountId) {
    const accounts = await listAccounts(createCf(token, { fetch: deps.fetch }));
    if (accounts.length !== 1) {
      throw new Stop(
        "The token can see more than one account. Set account_id in wrangler.jsonc, or run npm run setup.",
      );
    }
    accountId = accounts[0].id;
  }
  const db = createD1Rest(token, {
    accountId,
    databaseId: database.id,
    fetch: deps.fetch,
    ...(deps.d1 ?? {}),
  });
  if (!(await checkParamTypes(db))) {
    throw new Stop(
      "The D1 API did not bind a number as a number. The import compares numbers in its statements, so it stops here. Nothing was written. Please open an issue.",
    );
  }
  if (!(await schemaIsCurrent(db))) {
    throw new Stop(
      "The database in Cloudflare is from an older version of CLCK. Run npm run deploy first. It applies the database migrations. Nothing was written.",
    );
  }
  return {
    db,
    close: async () => {},
    remote: true,
    accountId,
    label: `the D1 database ${safe(database.name || database.id)} in Cloudflare`,
  };
}

async function readDomain(db, host) {
  const domain = await prep(db, domainByHostnameStatement(host)).first();
  if (!domain) {
    throw new Stop(
      `${host} is not a domain in CLCK. Add it in the admin first: Domains and API > Add a domain.`,
    );
  }
  return {
    id: Number(domain.id),
    hostname: String(domain.hostname),
    caseSensitive: domain.case_sensitive === 1,
  };
}

/** The links of the domain, for the dry run: slug, destination, source, deleted. */
async function readExisting(db, domainId) {
  const out = new Map();
  let after = "";
  for (;;) {
    const page = (await prep(db, existingLinksStatement(domainId, after, EXISTING_PAGE)).all())
      .results;
    for (const l of page) {
      out.set(String(l.slug), {
        destination: String(l.destination),
        source: String(l.source),
        deleted: l.deleted === 1,
      });
    }
    if (page.length < EXISTING_PAGE) return out;
    after = String(page[page.length - 1].slug);
  }
}

// ---------------------------------------------------------------------------------------
// The report

function table(io, header, rows) {
  const all = [header, ...rows].map((r) => r.map((c) => clip(safe(c ?? "-"), 40)));
  const widths = header.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  for (const r of all)
    io.print(
      `    ${r
        .map((c, i) => c.padEnd(widths[i]))
        .join("  ")
        .trimEnd()}`,
    );
}

function list(io, title, capped, line) {
  if (capped.total === 0) return;
  io.print(`${title}: ${n(capped.total)}`);
  for (const item of capped.items.slice(0, LIST_MAX)) io.print(`  - ${line(item)}`);
  if (capped.total > LIST_MAX) {
    io.print(
      `  ... and ${n(capped.total - LIST_MAX)} more. The CSV report (--report) lists every link.`,
    );
  }
}

const BLOCKER_HELP = {
  php_time_zone: "Pass --php-timezone with a name such as UTC.",
  mysql_time_zone: "Pass --mysql-timezone with the time zone of the YOURLS database.",
  case_collisions:
    "Pass --keep <keyword> for each group (or --keep-first), and --others skip or rename. Or make the domain case-sensitive in the admin while it has no links.",
};

/**
 * The dry-run report on the terminal. Every text from the dump goes through `safe()`.
 * `noDailyLimit`: D1_WRITE_BUDGET is 0 in the local wrangler.jsonc, so there are no days to
 * count.
 */
export function printReport(io, report, { noDailyLimit = false } = {}) {
  const r = report;
  const c = r.counts;
  const p = (t = "") => io.print(t);
  p(
    `YOURLS ${safe(r.yourlsVersion ?? "(no version in the dump)")}. Table prefix ${safe(r.settings.prefix)}. YOURLS_URL_CONVERT ${r.settings.convert}.`,
  );
  p(
    `PHP time zone ${safe(r.settings.phpTimeZone)}. MySQL time zone ${safe(r.settings.mysqlTimeZone ?? "not set")}. The domain is ${r.settings.caseSensitive ? "" : "not "}case-sensitive.`,
  );
  p(
    `Breakdowns: ${r.settings.dims === "all" ? "referrer host, country, device, browser, and OS" : "referrer host and country"}.`,
  );
  p();
  p(`Links in the dump: ${n(c.links)}`);
  for (const action of ["create", "rename", "match", "keep", "skip"]) {
    if (c[action] > 0) p(`  ${ACTION_TEXT[action]}: ${n(c[action])}`);
  }
  p(
    `Click log: ${n(c.logRows)} rows. Imported: ${n(c.logRowsImported)}, of them ${n(c.logRowsBots)} from bots.`,
  );
  if (c.logRowsNotImported > 0)
    p(`  Rows of links that are skipped or kept: ${n(c.logRowsNotImported)}`);
  if (c.logRowsOrphan > 0)
    p(`  Rows for keywords that are not in the url table: ${n(c.logRowsOrphan)}`);
  if (c.logRowsBadTime > 0)
    p(`  Rows with a time that cannot be read or is out of range: ${n(c.logRowsBadTime)}`);
  p(
    `Days with clicks: ${n(r.span.days)}${r.span.first ? `, from ${r.span.first} to ${r.span.last}` : ""}. Click total rows: ${n(c.dayRows)} for days and ${n(c.dimRows)} for breakdowns.`,
  );
  if (c.titlesShortened > 0) p(`Titles cut to 200 characters: ${n(c.titlesShortened)}`);

  const t = r.time;
  p();
  p("Dates and times. Check that the UTC times are right:");
  p(
    `  Link dates (${safe(r.settings.prefix)}url.timestamp)${t.dumpTimeZone ? `. The dump has SET TIME_ZONE='${safe(t.dumpTimeZone)}'.` : ":"}`,
  );
  const sample = (s) => [s.keyword, s.dump, s.read, s.utc];
  if (t.samples.url.length > 0) {
    table(io, ["keyword", "in the dump", "as read", "UTC"], t.samples.url.map(sample));
  }
  p(`  Click times (${safe(r.settings.prefix)}log.click_time):`);
  if (t.samples.log.length > 0) {
    table(io, ["keyword", "in the dump", "as read", "UTC"], t.samples.log.map(sample));
  }
  if (t.linksNewerThanFirstClick > 0) {
    p(
      `  ${n(t.linksNewerThanFirstClick)} links are dated after their first click. Many such links mean a wrong time zone.`,
    );
  }
  if (t.atClockChange.timestamp + t.atClockChange.clickTime > 0) {
    p(
      `  In the hour that a clock change repeats (cannot be read with certainty): ${n(t.atClockChange.timestamp)} link dates, ${n(t.atClockChange.clickTime)} click times.`,
    );
  }
  if (t.invalid.timestamp + t.invalid.clickTime > 0) {
    p(
      `  Times that cannot be read, or that are before 1970 or later than tomorrow: ${n(t.invalid.timestamp)} link dates, ${n(t.invalid.clickTime)} click times. Such a link gets the date of its first click, or today. Such a click is not in the daily totals. It stays in the click count of its link.`,
    );
  }

  const i = r.issues;
  p();
  list(
    io,
    "Keywords that are reserved paths",
    i.reservedSlugs,
    (x) =>
      `${safe(x.keyword)}: ${ACTION_TEXT[x.action]}${x.slug && x.slug !== x.keyword ? ` as ${safe(x.slug)}` : ""}`,
  );
  list(
    io,
    "Keywords with characters that CLCK does not allow",
    i.invalidSlugs,
    (x) => `${safe(x.keyword)}: ${ACTION_TEXT[x.action]}${x.slug ? ` as ${safe(x.slug)}` : ""}`,
  );
  list(
    io,
    "Case collisions (keywords that are the same in lowercase)",
    i.caseCollisions,
    (x) =>
      `${x.keywords.map(safe).join(", ")}: ${x.keep ? `${safe(x.keep)} keeps the slug, the others: ${x.others}` : "no choice yet"}`,
  );
  list(
    io,
    "Slugs that are CLCK links already (the CLCK link stays)",
    i.existing,
    (x) => `${safe(x.slug)}: ${REASON_TEXT[x.reason]}`,
  );
  list(
    io,
    "Destinations that are not http or https (skipped)",
    i.invalidDestinations,
    (x) => `${safe(x.keyword)}: ${clip(safe(x.url), 80)}`,
  );
  list(
    io,
    "Click counters below the log rows",
    i.counterMismatches,
    (x) => `${safe(x.keyword)}: counter ${n(x.counter)}, log rows ${n(x.logRows)}`,
  );
  list(io, "Keywords that are in the dump more than once (skipped)", i.duplicates, (x) => safe(x));
  if (i.invalidCounters > 0)
    p(`Click counters that are not numbers (read as 0): ${n(i.invalidCounters)}`);
  if (r.plugins.items.length > 0 || !r.plugins.readable) {
    p("Active YOURLS plugins:");
    if (!r.plugins.readable) p("  The list of plugins could not be read.");
    for (const plugin of r.plugins.items.slice(0, 50)) {
      p(`  - ${safe(plugin.plugin)}: ${plugin.feature || "Not mapped. Check what it did."}`);
    }
  }
  if (r.sequential.nextId !== null) {
    p(
      `YOURLS next_id is ${safe(r.sequential.nextId)}. Sequential keywords below it that are not links stay reserved: ${safe(r.sequential.reservedWithoutLink ?? "0")}.`,
    );
  }
  p(
    noDailyLimit
      ? `Rows that the import writes: about ${n(r.writes.rows)}. D1_WRITE_BUDGET is 0 in wrangler.jsonc (Workers Paid plan), so the import has no daily limit.`
      : `Rows that the import writes: about ${n(r.writes.rows)}. At ${n(r.writes.rowsPerDay)} rows a day (the Free plan before the domain is live), that is ${n(r.writes.daysOnFreePlan)} day${r.writes.daysOnFreePlan === 1 ? "" : "s"}.`,
  );
  list(io, "Problems in the dump", r.problems, (x) => `Line ${n(x.line)}: ${x.message}`);
  if (r.blockers.length > 0) {
    p();
    p("The import cannot start:");
    for (const b of r.blockers) {
      p(`  - ${BLOCKER_TEXT[b]}${BLOCKER_HELP[b] ? ` ${BLOCKER_HELP[b]}` : ""}`);
    }
  }
}

// ---------------------------------------------------------------------------------------
// The command

/** Prints only texts without the token. */
function guardIo(io, token) {
  if (!token) return io;
  const clean = (text) => String(text).split(token).join("[token]");
  return {
    ...io,
    print: (text = "") => io.print(clean(text)),
    warn: (text) => io.warn(clean(text)),
  };
}

/** The keywords of --keep and --keep-file. */
function keepList(o) {
  const out = [...o.keep];
  if (o.keepFile) {
    if (!existsSync(o.keepFile) || !statSync(o.keepFile).isFile()) {
      throw new UsageError(`--keep-file: ${safe(o.keepFile)} is not a file.`);
    }
    if (statSync(o.keepFile).size > KEEP_FILE_MAX)
      throw new UsageError("--keep-file is too large.");
    for (const line of readFileSync(o.keepFile, "utf8").split(/\r?\n/)) {
      const k = line.trim();
      if (k !== "" && !k.startsWith("#")) out.push(k);
    }
  }
  return out;
}

/** The case collision choices from --keep, --keep-file, --keep-first, and --others. */
function collisionChoices(groups, keep, o) {
  const wanted = new Set(keep);
  const used = new Set();
  const chosen = {};
  for (const g of groups) {
    const picks = g.keywords.filter((k) => wanted.has(k));
    if (picks.length > 1) {
      throw new UsageError(
        `Two --keep keywords are in the same case collision group: ${picks.map(safe).join(", ")}.`,
      );
    }
    for (const k of picks) used.add(k);
    const k = picks[0] ?? (o.keepFirst ? g.keywords[0] : undefined);
    if (k !== undefined) chosen[g.slug] = { keep: k, others: o.others };
  }
  return { chosen, unused: keep.filter((k) => !used.has(k)) };
}

/** The settings that a run keeps in `import_runs.settings`, as the admin stores them. */
function runSettings(settings, maxRows) {
  return {
    prefix: settings.prefix,
    convert: settings.convert,
    phpTimeZone: settings.phpTimeZone,
    mysqlTimeZone: settings.mysqlTimeZone,
    dims: settings.dims,
    choices: settings.choices,
    maxRowsPerDay: maxRows,
  };
}

function stopMessage(stop) {
  switch (stop.problem) {
    case "clear_needed":
      return "This domain now holds the clicks of another import. Run the command again to see what it does.";
    case "not_open":
      return "This import was stopped, because another import of this domain started (in the admin or on the command line). Run the command again to start a new one.";
    case "no_run":
      return "The import run is gone. Run the command again.";
    case "import_open":
      return "Another import of this domain is open (in the admin or on the command line). Nothing of this batch was written. Finish that import first, then run the command again.";
    case "wrong_kind":
      return "This run is not a YOURLS import. Nothing was written. Run the command again to start a new one.";
    default:
      return `The import stopped (${stop.problem}).`;
  }
}

/** A text that ends with a period. */
const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

function d1Message(error) {
  switch (error.kind) {
    case "timeout":
    case "network":
      return `${error.message} The last batch may or may not be written. Run the same command again: the import goes on where it stopped, and it never adds a link or a click twice.`;
    case "query":
      return `D1 refused a statement: ${sentence(error.message)} Nothing of that batch was written. The import stopped. Run the same command again to go on.`;
    case "invalid_token":
      return "Cloudflare does not accept the token in CLOUDFLARE_API_TOKEN. Use your setup token (docs/setup.md, The setup token).";
    case "permission":
      return `Cloudflare refused: ${sentence(error.message)} The setup token needs the permission D1 Edit (docs/setup.md, The setup token).`;
    default:
      return `${sentence(error.message)} Nothing more was sent. Run the same command again later.`;
  }
}

/**
 * Runs the importer. Returns the exit code: 0 when it is done (or the dry run is done), 2 when
 * the write budget of the day stopped it (run it again after 00:00 UTC), 1 for a problem.
 *
 * deps: { env, io, configPath, fetch?, now?, openLocal?, localPersistPath?, d1? }
 */
export async function runImport(argv, deps) {
  const token = (deps.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const io = guardIo(deps.io, token);
  const now = deps.now ?? (() => Date.now());
  let session = null;
  try {
    const flags = parseImportArgs(argv);
    if (flags.help) {
      io.print(USAGE);
      return 0;
    }
    const o = checkOptions(flags);
    if (!existsSync(o.file) || !statSync(o.file).isFile()) {
      throw new UsageError(`--file: ${safe(o.file)} is not a file.`);
    }
    if (o.report && existsSync(o.report)) {
      throw new UsageError(
        `--report: ${safe(o.report)} exists. Choose another file name, or delete the file first.`,
      );
    }
    const keep = keepList(o);
    if (!o.dryRun && !o.local && !token) {
      throw new Stop(
        "Set CLOUDFLARE_API_TOKEN to your setup token first. It stays in your shell; this command never stores it. To only read the dump, add --dry-run. See docs/setup.md.",
      );
    }
    const config = parseJsonc(readFileSync(deps.configPath, "utf8"));
    const limits = readConfig(config.vars ?? {});

    // 1. The database (none for a dry run without a token: no API call at all).
    session = await openDatabase(o, { deps, config, token });
    // The limits of the deployed Worker, to compare (null: not read, or --local).
    const deployed = session?.remote
      ? await readDeployedLimits(token, session.accountId, config, deps.fetch)
      : null;
    const source = { local: Boolean(session && !session.remote), deployed };
    const domain = session ? await readDomain(session.db, o.host) : null;
    const existing = session && domain ? await readExisting(session.db, domain.id) : undefined;
    const caseSensitive = domain?.caseSensitive ?? false;

    // 2. The dry run: reads the dump, plans every link, computes the fingerprint.
    const size = statSync(o.file).size;
    let prefix = o.prefix;
    if (prefix === null) {
      const found = await detect(() => readChunks(o.file));
      if (found.prefix === null) {
        const names = found.candidates.map((c) => safe(c.prefix || "(none)")).join(", ");
        throw new Stop(
          found.candidates.length === 0
            ? "This file has no YOURLS tables. Make the dump with mysqldump (docs/setup.md)."
            : `The dump has more than one table prefix (${names}). Pass --prefix.`,
        );
      }
      prefix = found.prefix;
    }
    const context = { caseSensitive, ...(existing ? { existing } : {}), now: now() };
    let settings = {
      prefix,
      convert: o.convert,
      phpTimeZone: o.php,
      mysqlTimeZone: o.mysql,
      dims: o.dims,
      choices: { reserved: o.reserved, invalid: o.invalid },
    };
    const rowsPerDay =
      o.maxRows > 0 ? Math.min(o.maxRows, DEFAULT_ROWS_PER_DAY) : DEFAULT_ROWS_PER_DAY;
    io.print(
      `Reading ${safe(basename(o.file))} (${n(Math.ceil(size / 1024))} KB). It stays on this computer.`,
    );
    let { dry, fingerprint } = await readDryRun(o.file, settings, context, rowsPerDay);
    const groups = collisionGroups(dry, caseSensitive);
    if (groups.length > 0) {
      const { chosen, unused } = collisionChoices(groups, keep, o);
      for (const k of unused) io.warn(`--keep ${safe(k)} is not in a case collision group.`);
      if (Object.keys(chosen).length > 0) {
        settings = { ...settings, choices: { ...settings.choices, caseCollisions: chosen } };
        io.print("Reading the dump again with the case collision choices.");
        ({ dry, fingerprint } = await readDryRun(o.file, settings, context, rowsPerDay));
      }
    } else if (keep.length > 0 || o.keepFirst) {
      io.warn("The dump has no case collisions, so --keep and --keep-first change nothing.");
    }
    const report = dry.report;

    io.print("");
    io.print(`Dry run for ${o.host}. It wrote nothing.`);
    io.print("");
    printReport(io, report, { noDailyLimit: limits.d1WriteBudget === 0 });
    if (o.report) {
      writeFileSync(o.report, dryRunCsv(report, dry.links), { flag: "wx", mode: 0o600 });
      io.print("");
      io.print(`Saved the report with one line for each link: ${safe(o.report)}`);
    }

    // What can be written today.
    // The kind saves one read of the run for each links batch. The gate checks it in SQL.
    const scope = (runId) => ({
      db: session.db,
      config: { d1WriteBudget: limits.d1WriteBudget, maxClicksPerDay: limits.maxClicksPerDay },
      now: now(),
      domainId: domain.id,
      runId,
      kind: "yourls",
    });
    let budget = null;
    if (session) {
      const state = await readRunState(scope(0));
      const usage = await prep(session.db, usageReadStatement(dayOf(now()))).first();
      const open = await prep(session.db, openRunStatement(domain.id, fingerprint)).first();
      budget = { state, usage, open };
    }

    if (o.dryRun) {
      io.print("");
      if (!session) {
        io.print(
          `Without CLOUDFLARE_API_TOKEN, this dry run made no call to Cloudflare. It did not read ${o.host}: it assumed that the domain is not case-sensitive and has no links. The import reads both before it writes.`,
        );
      } else {
        printBudget(io, limits, budget, o.maxRows, report.writes.rows, now(), source);
      }
      io.print("This was a dry run. Nothing was written.");
      return 0;
    }

    if (report.blockers.length > 0)
      throw new Stop("Nothing was written. Fix the points above, then run the command again.");

    // One open run that writes for a domain (Q131): another file or other settings wait
    // until the open run is finished or stopped. Nothing is written.
    if (!budget.open) {
      const others = (await prep(session.db, openRunsStatement(domain.id)).all()).results;
      const other = others.find((r) => r.fingerprint !== fingerprint);
      if (other) {
        throw new Stop(
          `Another import of ${o.host} is open (run ${other.id}, ${safe(String(other.kind))}, ${n(other.links_done)} of ${n(other.links_total)} links). Nothing was written. Finish that import first: run it again with the same file and settings. Then run this command again.`,
        );
      }
    }

    // 3. What the import does, and the typed domain name.
    const { state, open } = budget;
    const needsClear = state.holder !== null && state.holder !== fingerprint;
    const c = report.counts;
    io.print("");
    io.print(`Import into ${o.host}, in ${session.label}:`);
    io.print(
      `  Links to create: ${n(c.create + c.rename)}${c.rename > 0 ? ` (${n(c.rename)} with a new slug)` : ""}`,
    );
    if (c.match > 0)
      io.print(
        `  Links that are already imported (only their click counter is set again): ${n(c.match)}`,
      );
    if (c.keep > 0)
      io.print(`  Slugs that stay CLCK links (no change, no imported clicks): ${n(c.keep)}`);
    if (c.skip > 0) io.print(`  Links that are skipped: ${n(c.skip)}`);
    io.print(`  Click total rows: ${n(c.dayRows + c.dimRows)}`);
    io.print(`  Rows to write: about ${n(report.writes.rows)}`);
    if (open) {
      io.print(
        `An import of this file with these settings is open (run ${open.id}): ${n(open.links_done)} of ${n(open.links_total)} links and ${n(open.totals_done)} of ${n(open.totals_total)} click total rows are done. It goes on where it stopped.`,
      );
    }
    if (needsClear) {
      io.print(
        `${o.host} holds the imported clicks of another import (another file, or other settings). They are removed first: every imported click number of ${o.host} becomes 0, also the YOURLS click count of each imported link. The links stay.`,
      );
    }
    const left = printBudget(io, limits, budget, o.maxRows, report.writes.rows, now(), source);
    if (deployed && !sameLimits(limits, deployed)) {
      throw new Stop(
        "Nothing was written. The import checks its limit with the numbers of wrangler.jsonc, so they must be the numbers of the Worker. Make them the same: run npm run deploy, or change the vars in wrangler.jsonc. Then run the command again.",
      );
    }
    if (left <= 0) {
      throw new Stop(
        `Today's limit is reached. Nothing was written. Run the same command again after ${new Date(nextMidnight(now())).toISOString()} (00:00 UTC):\n  ${againCommand(argv)}`,
        2,
      );
    }
    io.print("");
    if (!io.interactive) {
      throw new Stop(
        "Run this command in a terminal: it asks you to type the domain name before it writes. There is no --yes. Nothing was written.",
      );
    }
    io.print(`Nothing is written until you type the domain name. Press Ctrl+C to stop.`);
    if (!(await io.typed(o.host))) {
      throw new Stop("The name did not match. Nothing was written.");
    }

    // 4. The run: the audit event first, then the run row (or the open run goes on). Over the
    // API, the rollback of a failed batch is checked first (scripts/lib/d1-rest.mjs).
    const db = session.db;
    if (session.remote) await ensureRollback(db);
    const runOnce = (s) => prep(db, s).run();
    let run = open;
    if (!run) {
      await runOnce(eventStatement(domain.id, "import_started", null, CLI_UA, now()));
      run = await startRun(db, {
        domainId: domain.id,
        kind: "yourls",
        source: "cli",
        fingerprint,
        settingsJson: JSON.stringify(runSettings(settings, o.maxRows)),
        reportJson: JSON.stringify(runReport(report)),
        linksTotal: c.create + c.rename + c.match,
        totalsTotal: dry.totalsTotal,
        createdBy: null,
        now: now(),
        nextId: report.sequential.nextId,
        convert: settings.convert,
      });
    }
    const runId = Number(run.id);
    const step = () => scope(runId);

    const stopForBudget = async (error, wrote) => {
      if (wrote) await pauseRun(step());
      return new Stop(
        `Today's limit is reached. The import wrote what fits today and stopped.\nRun the same command again after ${new Date(error.retryAt ?? nextMidnight(now())).toISOString()} (00:00 UTC). It goes on where it stopped:\n  ${againCommand(argv)}`,
        2,
      );
    };

    // 5. Remove the numbers of another import first (the typed name above covers it).
    if (needsClear) {
      await runOnce(eventStatement(domain.id, "import_cleared", null, CLI_UA, now()));
      io.print("Removing the imported clicks of the other import...");
      try {
        let cursor = null;
        for (;;) {
          const r = await clearStep(step(), parseClearCursor(cursor));
          if (r.done) break;
          cursor = r.cursor;
        }
      } catch (error) {
        if (error instanceof ImportStop && error.problem === "budget") {
          throw await stopForBudget(error, false);
        }
        throw error;
      }
    }

    // 6. Links, then click totals, then the derived totals (finish).
    const refused = [];
    let linkBatches = 0;
    let totalsBatches = 0;
    const linksTotal = c.create + c.rename + c.match;
    const totalsTotal = dry.totalsTotal;
    const writer = {
      async writeLinks(batch) {
        const results = await writeCheckedLinks(
          step(),
          batch.links,
          batch.start + batch.links.length,
          caseSensitive,
        );
        linkBatches += 1;
        const done = batch.start + batch.links.length;
        if (linkBatches % PROGRESS_EVERY === 0 || done >= linksTotal) {
          io.print(`Links: ${n(done)} of ${n(linksTotal)}`);
        }
        for (const r of results) {
          if (r.status === "refused") refused.push(`${safe(r.slug)}: ${r.message}`);
        }
        return results;
      },
      async writeTotals(batch) {
        const end = batch.end;
        await writeTotalsBatch(step(), batch.days, batch.dims, end);
        totalsBatches += 1;
        if (totalsBatches % PROGRESS_EVERY === 0 || end >= totalsTotal) {
          io.print(`Click total rows: ${n(end)} of ${n(totalsTotal)}`);
        }
      },
    };
    let summary;
    try {
      summary = await writeImport(dry, writer, { skipTotalsRows: Number(run.totals_done) });
      io.print("Computing the totals of each link and day...");
      let cursor = null;
      for (;;) {
        const r = await finishStep(step(), parseFinishCursor(cursor), { userId: null, ua: CLI_UA });
        if (r.done) break;
        cursor = r.cursor;
      }
    } catch (error) {
      if (error instanceof ImportStop) {
        if (error.problem === "budget") throw await stopForBudget(error, true);
        throw new Stop(stopMessage(error));
      }
      throw error;
    } finally {
      if (refused.length > 0) {
        io.warn(`Links that the link rules refused (not imported): ${n(refused.length)}`);
        for (const line of refused.slice(0, LIST_MAX)) io.warn(`  - ${line}`);
      }
    }

    const final = await readRunState(step());
    io.print("");
    io.print(`Done. ${o.host} has the links and the click totals of ${safe(basename(o.file))}.`);
    io.print(
      `  Links created: ${n(summary.links.created)}. Already imported: ${n(summary.links.matched)}. Kept as CLCK links: ${n(summary.links.kept)}. Refused: ${n(summary.links.refused)}.`,
    );
    io.print(`  Rows written by this import (all of its runs): ${n(final.rows_written ?? 0)}.`);
    io.print(
      "Check a few links in the admin, then point the domain to CLCK (docs/setup.md, Import from YOURLS).",
    );
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.warn(error.message);
      io.warn("Run npm run import:yourls -- --help to see the options.");
      return 1;
    }
    if (error instanceof Stop) {
      io.warn(error.message);
      return error.code;
    }
    if (error instanceof D1RestError) {
      io.warn(d1Message(error));
      return 1;
    }
    if (error instanceof ImportStop) {
      io.warn(stopMessage(error));
      return 1;
    }
    if (error instanceof CfError) {
      io.warn(
        error.kind === "invalid_token"
          ? "Cloudflare does not accept the token in CLOUDFLARE_API_TOKEN."
          : `Cloudflare refused: ${error.message}`,
      );
      return 1;
    }
    io.warn(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    await session?.close();
  }
}

/**
 * Writes one batch of links of the importer core, as the admin import route does: each link
 * goes through the link rules (shared/importers/link-row.ts), and the links that pass are
 * written by writeLinkBatch() of src/importers/write.ts. Returns one result for each link, in
 * order, with the slug as it was sent.
 */
export async function writeCheckedLinks(step, links, linksEnd, caseSensitive) {
  // The ranges that the admin route accepts for a batch (src/routes/admin-api/import.ts).
  const whole = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
  for (const link of links) {
    if (!whole(link.created_at, step.now + 86_400_000)) {
      throw new Stop(
        `The date of the link ${safe(link.slug)} is not valid, or later than tomorrow. Check the time zones. Nothing of this batch was written.`,
      );
    }
    if (!whole(link.imported_click_offset, 1e15)) {
      throw new Stop(
        `The click counter of the link ${safe(link.slug)} is not valid. Nothing of this batch was written.`,
      );
    }
  }
  const checked = links.map((link) => ({
    sent: link.slug,
    check: checkImportLink(link, caseSensitive),
  }));
  const slugs = new Set();
  for (const { check } of checked) {
    if (!check.ok) continue;
    if (slugs.has(check.link.slug))
      throw new Stop("A slug is twice in a batch. Nothing of it was written.");
    slugs.add(check.link.slug);
  }
  const ok = checked.flatMap(({ check }) => (check.ok ? [check.link] : []));
  const written = ok.length > 0 ? await writeLinkBatch(step, ok, linksEnd, null) : [];
  const bySlug = new Map(written.map((r) => [r.slug, r]));
  return checked.map(({ sent, check }) => {
    if (!check.ok) {
      return {
        slug: sent,
        id: null,
        status: "refused",
        code: check.code,
        field: check.field,
        message: check.message,
      };
    }
    const r = bySlug.get(check.link.slug);
    return { slug: sent, id: r?.id ?? null, status: r?.status ?? "kept" };
  });
}

/** The import batches need D1 to roll back a failed batch. Checked once, before the first write. */
async function ensureRollback(db) {
  if (!(await checkBatchRollback(db, randomBytes(8).toString("hex")))) {
    throw new Stop(
      "The D1 API did not roll back a batch whose second statement failed. The budget check of the import needs that, so it writes nothing. Please open an issue.",
    );
  }
}

const sameLimits = (a, b) =>
  a.d1WriteBudget === b.d1WriteBudget && a.maxClicksPerDay === b.maxClicksPerDay;

/**
 * The limit vars of the deployed Worker, or null when they cannot be read. One GET of the
 * Worker's settings with the setup token (its documented permission Workers Scripts Edit
 * covers the read). A var that the Worker does not have is its default, as in the Worker.
 * It only reads, and any problem gives null: the caller then says that it could not compare.
 */
export async function readDeployedLimits(token, accountId, config, fetchImpl) {
  const name = String(config.vars?.WORKER_NAME || config.name || "").trim();
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(name) || !/^[0-9a-f]{32}$/i.test(String(accountId))) {
    return null;
  }
  try {
    const cf = createCf(token, { fetch: fetchImpl });
    const { result } = await cf.get(`/accounts/${accountId}/workers/scripts/${name}/settings`);
    if (!Array.isArray(result?.bindings)) return null;
    const vars = {};
    for (const b of result.bindings) {
      if (b?.type === "plain_text" && typeof b.name === "string" && typeof b.text === "string") {
        vars[b.name] = b.text;
      }
    }
    const read = readConfig(vars);
    return { d1WriteBudget: read.d1WriteBudget, maxClicksPerDay: read.maxClicksPerDay };
  } catch {
    return null;
  }
}

/**
 * Prints what the import can write today, and where its limits come from. Returns the rows
 * that it can write (Infinity for no limit).
 */
function printBudget(io, limits, budget, maxRows, rows, at, source) {
  const { state, usage, open } = budget;
  const today = formatDay(dayOf(at));
  let runMax = maxRows;
  if (open) {
    let stored = 0;
    try {
      stored = Number(JSON.parse(open.settings)?.maxRowsPerDay) || 0;
    } catch {
      stored = 0;
    }
    if (stored !== maxRows) {
      io.print(
        stored > 0
          ? `This import started with --max-rows ${n(stored)}. That limit stays for it.`
          : "This import started without --max-rows. It stays without one.",
      );
    }
    runMax = stored;
  }
  const imported = Number(usage?.import_rows ?? 0);
  const used =
    Number(usage?.click_rows ?? 0) +
    imported +
    Number(usage?.cron_rows ?? 0) +
    Number(usage?.api_rows ?? 0);
  let left =
    limits.d1WriteBudget === 0 ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(state.allowed));
  if (runMax > 0) left = Math.min(left, Math.max(0, runMax - imported));
  if (limits.d1WriteBudget === 0) {
    io.print("D1_WRITE_BUDGET is 0 (Workers Paid plan): the import has no daily limit of its own.");
  } else {
    io.print(
      `Today (${today} UTC): the write budget is ${n(limits.d1WriteBudget)} rows. Clicks, imports, the daily job, and the APIs used ${n(used)}.`,
    );
  }
  io.print(
    `These limits come from wrangler.jsonc on this computer: D1_WRITE_BUDGET=${limits.d1WriteBudget}, MAX_CLICKS_PER_DAY=${limits.maxClicksPerDay}.`,
  );
  if (source.local) {
    io.print("With --local, they are not compared with a deployed Worker.");
  } else if (!source.deployed) {
    io.warn(
      "The command could not read the vars of the deployed Worker, so it cannot compare them. If the Worker runs with other numbers, the import uses the wrong limit. If you changed wrangler.jsonc, run npm run deploy first.",
    );
  } else if (sameLimits(limits, source.deployed)) {
    io.print("The deployed Worker has the same limits.");
  } else {
    io.warn(
      `The deployed Worker has D1_WRITE_BUDGET=${source.deployed.d1WriteBudget}, MAX_CLICKS_PER_DAY=${source.deployed.maxClicksPerDay}. wrangler.jsonc on this computer has other numbers.`,
    );
  }
  if (runMax > 0) io.print(`This import writes at most ${n(runMax)} rows a day.`);
  if (Number.isFinite(left)) {
    io.print(
      `The import can write about ${n(left)} rows today (after the reserve for the admin, the clicks that can still come today, and the daily job).`,
    );
    if (left < rows) {
      io.print(
        "That is less than the import needs. It stops at the limit. Then run the same command again after 00:00 UTC. It goes on where it stopped.",
      );
    }
  }
  return left;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const io = createIo();
  const code = await runImport(process.argv.slice(2), {
    env: process.env,
    io,
    configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  });
  io.close();
  process.exit(code);
}
