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
// The parts that `npm run import:csv` and `npm run import:stop` use too are in
// scripts/lib/import-run.mjs (docs/plan-phase-5.md, Task 7).

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Fingerprint } from "../shared/importers/fingerprint.ts";
import { eventStatement } from "../shared/importers/sql.ts";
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
  parseClearCursor,
  parseFinishCursor,
  readRunState,
  startRun,
  writeTotalsBatch,
} from "../src/importers/write.ts";
import { parseJsonc } from "./jsonc.mjs";
import {
  askDomainName,
  budgetStop,
  CLI_UA,
  checkDeployedLimits,
  checkDomain,
  checkLeft,
  checkMaxRows,
  clip,
  againCommand as commandAgain,
  count,
  ensureRollback,
  errorExit,
  guardIo,
  isMain,
  LIST_MAX,
  list,
  n,
  openDatabase,
  PROGRESS_EVERY,
  parseFlags,
  prep,
  printBudget,
  readBudget,
  readChunks,
  readDeployedLimits,
  readDomain,
  readExisting,
  readOpenRun,
  refuseOtherOpenRun,
  Stop,
  safe,
  skipOrRename,
  stopMessage,
  table,
  UsageError,
  writeCheckedLinks,
} from "./lib/import-run.mjs";
import { createIo } from "./lib/io.mjs";

export {
  CLI_UA,
  openLocalD1,
  readDeployedLimits,
  safe,
  UsageError,
  writeCheckedLinks,
} from "./lib/import-run.mjs";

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

/**
 * Counters of the click totals that the dry run holds in memory: twice the browser's limit
 * (shared/importers/yourls/index.ts, about 140 bytes each, so about 840 MB at most). Node.js
 * has more memory than the Web Worker of a browser tab. The limit changes no number of an
 * import: a dump that needs more stops the dry run with a blocker.
 */
const CLI_MAX_ENTRIES = 2 * DEFAULT_MAX_ENTRIES;
const KEEP_FILE_MAX = 10 * 1024 * 1024;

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

/** The flags of the command line. Throws UsageError for an unknown or broken flag. */
export function parseImportArgs(argv) {
  return parseFlags(argv, {
    values: VALUE_FLAGS,
    booleans: BOOLEAN_FLAGS,
    repeat: ["keep"],
    refuse: (flag) =>
      flag === "timezone"
        ? "--timezone is replaced by two settings: --php-timezone (default UTC) and --mysql-timezone. See docs/setup.md."
        : null,
  });
}

/** The checked options. Throws UsageError. */
export function checkOptions(flags) {
  if (!flags.file) throw new UsageError("--file is missing: the mysqldump file of YOURLS.");
  const host = checkDomain(flags.domain, flags.local);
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
  const maxRows = checkMaxRows(flags.maxRows);
  return {
    file: flags.file,
    host,
    prefix: flags.prefix ?? null,
    convert: Number(flags.convert),
    php,
    mysql: flags.mysqlTimezone ?? null,
    dims: flags.allDims ? "all" : "basic",
    reserved: skipOrRename(flags.reserved, "reserved"),
    invalid: skipOrRename(flags.invalid, "invalid"),
    others: skipOrRename(flags.others, "others"),
    keep: flags.keep,
    keepFile: flags.keepFile ?? null,
    keepFirst: Boolean(flags.keepFirst),
    maxRows,
    report: flags.report ?? null,
    dryRun: Boolean(flags.dryRun),
    local: Boolean(flags.local),
  };
}

/** The command to run again: the same arguments, without --report (its file exists now). */
export const againCommand = (argv) => commandAgain("import:yourls", argv);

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
// The report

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
  let o = null;
  try {
    const flags = parseImportArgs(argv);
    if (flags.help) {
      io.print(USAGE);
      return 0;
    }
    o = checkOptions(flags);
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
    const budget = session
      ? await readBudget(scope(0), await readOpenRun(session.db, domain.id, fingerprint, "yourls"))
      : null;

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
    await refuseOtherOpenRun(session.db, domain, fingerprint, "yourls", session.local);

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
    checkDeployedLimits(limits, deployed);
    checkLeft(left, now(), againCommand(argv));
    io.print("");
    await askDomainName(
      io,
      o.host,
      "Nothing is written until you type the domain name. Press Ctrl+C to stop.",
    );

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

    const stopForBudget = (error, wrote) => budgetStop(step(), error, wrote, againCommand(argv));
    const stopText = (error) =>
      stopMessage(error, { host: o.host, kindName: "YOURLS", local: o.local });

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
        throw new Stop(stopText(error));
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
    const notSent = summary.linkBatches - summary.linkBatchesSent;
    if (notSent > 0) {
      io.print(
        `  ${count(notSent, "batch of links was", "batches of links were")} not sent again: every link in them is imported already, with the same numbers.`,
      );
    }
    io.print(`  Rows written by this import (all of its runs): ${n(final.rows_written ?? 0)}.`);
    io.print(
      "Check a few links in the admin, then point the domain to CLCK (docs/setup.md, Import from YOURLS).",
    );
    return 0;
  } catch (error) {
    return errorExit(io, error, {
      script: "import:yourls",
      stopText: (stop) =>
        stopMessage(stop, { host: o?.host ?? "", kindName: "YOURLS", local: Boolean(o?.local) }),
    });
  } finally {
    await session?.close();
  }
}

if (isMain(import.meta.url)) {
  const io = createIo();
  const code = await runImport(process.argv.slice(2), {
    env: process.env,
    io,
    configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  });
  io.close();
  process.exit(code);
}
