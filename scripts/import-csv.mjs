// `npm run import:csv -- --file <file.csv> --domain <host> --format <csv|bitly> [options]`:
// imports a CSV file or a Bitly export into one domain (docs/plan-phase-5.md, section 3, "The
// CLI", Task 7, Q147).
//
// - The same importers as the admin: shared/importers/csv/ and shared/importers/bitly/ read the
//   file with the strict reader of shared/importers/csv-reader.ts, and only the cells of the
//   columns that they know (never an IP column). The settings are the settings of the admin,
//   and the fingerprint is the same: a run that the admin started goes on here with the same
//   file and settings, and the other way around.
// - The rest is the YOURLS command (scripts/lib/import-run.mjs): the D1 `query` API with the
//   setup token in CLOUDFLARE_API_TOKEN (never stored, printed, or put in an error), --local,
//   the vars check against the deployed Worker, the budget lines, the typed domain name before
//   the first write (no --yes), one open run for a domain (Q131), the pause at the write budget
//   with the exact command to run again, and resume by fingerprint.
// - `--dry-run` writes nothing. Without CLOUDFLARE_API_TOKEN it makes no API call at all. With
//   the token it only reads.
// - `--clicks reset` (Q132) lists the links whose click count goes to 0 and asks for the domain
//   name a second time. The `import_offsets_reset` audit row is written first (beginRun).
//
// Node.js loads the TypeScript files of shared/ and src/ with type stripping (Q57):
// `npm run import:csv` runs `node --experimental-strip-types scripts/import-csv.mjs`.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { BITLY_FIELDS, isShortHost } from "../shared/importers/bitly/columns.ts";
import {
  detect as bitlyDetect,
  dryRun as bitlyDryRun,
  fingerprintSettings as bitlyFingerprintSettings,
} from "../shared/importers/bitly/index.ts";
import {
  detect as csvDetect,
  dryRun as csvDryRun,
  fingerprintSettings as csvFingerprintSettings,
  writeLinksImport,
} from "../shared/importers/csv/index.ts";
import {
  ACTION_TEXT,
  BITLY_CLICKS_NOTE,
  blockerText,
  collisionNote,
  DEFAULT_ROWS_PER_DAY,
  LinksFileError,
  linksDryRunCsv,
  linksRunReport,
  reasonText,
  SAFETY_NOTE,
  safetyHashesPerRun,
} from "../shared/importers/csv/report.ts";
import { CsvError, decodeUtf8 } from "../shared/importers/csv-reader.ts";
import { DayOrderConflict } from "../shared/importers/dates.ts";
import { Fingerprint } from "../shared/importers/fingerprint.ts";
import { openRunsStatement } from "../shared/importers/sql.ts";
import { TimeZone } from "../shared/importers/timezone.ts";
import { readConfig } from "../src/config.ts";
import {
  beginRun,
  ConfirmMismatch,
  finishRun,
  ImportStop,
  parseFinishCursor,
  readRunState,
} from "../src/importers/write.ts";
import { parseJsonc } from "./jsonc.mjs";
import {
  againCommand,
  askDomainName,
  budgetStop,
  CLI_UA,
  checkDeployedLimits,
  checkDomain,
  checkLeft,
  checkMaxRows,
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
  readBytes,
  readDeployedLimits,
  readDomain,
  readExisting,
  readOpenRun,
  readReservation,
  refuseOtherOpenRun,
  runLine,
  Stop,
  safe,
  skipOrRename,
  stopCommand,
  stopMessage,
  table,
  UsageError,
  writeCheckedLinks,
} from "./lib/import-run.mjs";
import { createIo } from "./lib/io.mjs";

export const USAGE = `Usage: npm run import:csv -- --file <file.csv> --domain <host> --format <csv|bitly> [options]

Required:
  --file <path>             The CSV file, or the file of Bitly's "Export all links".
  --domain <host>           The CLCK domain to import into. It must exist in the admin.
  --format csv|bitly        csv: a file with the columns slug and destination (and title,
                            tags, created_at, clicks, and note if you have them).
                            bitly: the export of Bitly.

Settings:
  --clicks import|keep|reset
                            The click counts. import: the counts of the file (the default
                            when the file has them). keep: the counts that CLCK has (the
                            default when the file has none). reset: 0 for each link of the
                            file that an earlier import of this format made. reset lists
                            those links and asks for the domain name a second time.
  --reserved skip|rename    Slugs that are reserved paths. Default skip.
  --invalid skip|rename     Slugs with characters that CLCK does not allow. Default skip.
  --collisions <file.json>  Case collisions: the one that keeps each slug, as a JSON object
                            with the lowercase slug and the one that keeps it, for example
                            {"promo": "Promo"}.
  --keep-first              In each case collision without a choice, the first one of the
                            file keeps the slug.
  --others skip|rename      The others of each case collision. Default skip.
  --max-rows <n>            At most n rows a day for this import (lower than the write budget).

CSV only:
  --time-zone <zone>        The time zone of a created_at value with no offset. Default UTC.
  --add-tags                Also add the tags of the file to links that an earlier CSV import
                            made (up to 20 tags). Default off.

Bitly only:
  --bitly-host <host>       The short domain of the links to import. Default: --domain.
  --bitly-dates mdy|dmy     Dates such as 3/4/2026: month first (default) or day first. Used
                            only when no date of the file decides it.
  --bitly-deleted tombstone|skip
                            Links deleted at Bitly: made as deleted links, so the slug stays
                            taken (default), or skipped. Never made as live links.

Run:
  --dry-run                 Read the file and print the report. Writes nothing.
  --report <file.csv>       Save the dry-run report as CSV (one line for each link).
  --local                   Write to the local database of wrangler dev, for a test.

Set CLOUDFLARE_API_TOKEN to your setup token to write. The import asks you to type the
domain name before it writes. There is no --yes. See docs/setup.md, "Import a CSV file" and
"Import from Bitly". To stop an open import: npm run import:stop -- --domain <host>`;

const VALUE_FLAGS = new Set([
  "file",
  "domain",
  "format",
  "clicks",
  "reserved",
  "invalid",
  "collisions",
  "others",
  "max-rows",
  "report",
  "time-zone",
  "bitly-host",
  "bitly-dates",
  "bitly-deleted",
]);
const BOOLEAN_FLAGS = new Set(["dry-run", "local", "add-tags", "keep-first", "help"]);
const CSV_ONLY = ["time-zone", "add-tags"];
const BITLY_ONLY = ["bitly-host", "bitly-dates", "bitly-deleted"];
const PICKS_FILE_MAX = 10 * 1024 * 1024;

const KIND_NAME = { csv: "CSV", bitly: "Bitly" };
const DOCS = { csv: "Import a CSV file", bitly: "Import from Bitly" };
const CLICKS_TEXT = {
  import: "import the click counts of the file",
  keep: "keep the click counts that CLCK has",
  reset: "set the click counts to 0",
};

/** The flags of the command line. Throws UsageError for an unknown or broken flag. */
export function parseImportArgs(argv) {
  return parseFlags(argv, {
    values: VALUE_FLAGS,
    booleans: BOOLEAN_FLAGS,
    refuse: (flag) =>
      flag === "timezone" ? "--timezone is --time-zone in this command (--format csv)." : null,
  });
}

const camel = (flag) => flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function oneOf(value, flag, allowed, fallback) {
  if (value === undefined) return fallback;
  if (!allowed.includes(value)) {
    const names =
      allowed.length === 2
        ? allowed.join(" or ")
        : `${allowed.slice(0, -1).join(", ")}, or ${allowed[allowed.length - 1]}`;
    throw new UsageError(`--${flag} is ${names}.`);
  }
  return value;
}

/** The checked options. Throws UsageError. */
export function checkOptions(flags) {
  if (!flags.file) {
    throw new UsageError("--file is missing: the CSV file, or the file of Bitly's export.");
  }
  const host = checkDomain(flags.domain, flags.local);
  if (flags.format !== "csv" && flags.format !== "bitly") {
    throw new UsageError(
      flags.format === "yourls"
        ? "--format is csv or bitly. For a YOURLS dump, use npm run import:yourls."
        : "--format is csv or bitly: csv for a file with the columns slug and destination, bitly for the export of Bitly.",
    );
  }
  const format = flags.format;
  // A setting of the other format is an error: it would change nothing, and a typo must not
  // look like a choice.
  for (const flag of format === "csv" ? BITLY_ONLY : CSV_ONLY) {
    if (flags[camel(flag)] !== undefined) {
      throw new UsageError(
        `--${flag} is for --format ${format === "csv" ? "bitly" : "csv"} only.${flag === "time-zone" ? " A Bitly date is a day with no time: it is read as 12:00 UTC." : ""}`,
      );
    }
  }
  const timeZone = (flags.timeZone ?? "UTC").trim();
  if (!TimeZone.parse(timeZone)) {
    throw new UsageError(
      "--time-zone is not a time zone. Use a name such as UTC or America/Chicago.",
    );
  }
  let bitlyHost = null;
  if (flags.bitlyHost !== undefined) {
    bitlyHost = flags.bitlyHost.trim().toLowerCase();
    if (!isShortHost(bitlyHost)) {
      throw new UsageError(
        "--bitly-host is a short domain of the file, for example go.example.com.",
      );
    }
  }
  return {
    file: flags.file,
    host,
    format,
    clicks: oneOf(flags.clicks, "clicks", ["import", "keep", "reset"], null),
    reserved: skipOrRename(flags.reserved, "reserved"),
    invalid: skipOrRename(flags.invalid, "invalid"),
    others: skipOrRename(flags.others, "others"),
    collisions: flags.collisions ?? null,
    keepFirst: Boolean(flags.keepFirst),
    maxRows: checkMaxRows(flags.maxRows),
    timeZone,
    addTags: Boolean(flags.addTags),
    bitlyHost,
    bitlyDates: oneOf(flags.bitlyDates, "bitly-dates", ["mdy", "dmy"], "mdy"),
    bitlyDeleted: oneOf(flags.bitlyDeleted, "bitly-deleted", ["tombstone", "skip"], "tombstone"),
    report: flags.report ?? null,
    dryRun: Boolean(flags.dryRun),
    local: Boolean(flags.local),
  };
}

/** The command to run again: the same arguments, without --report (its file exists now). */
export const commandAgain = (argv) => againCommand("import:csv", argv);

/**
 * The picks of --collisions: a JSON object with the lowercase slug of each case collision group
 * and the one that keeps the slug. A Map, so a key such as `__proto__` is only a key.
 */
export function readPicks(path) {
  const bad = () =>
    new UsageError(
      `--collisions: ${safe(path)} is not a JSON object of slugs, for example {"promo": "Promo"}.`,
    );
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new UsageError(`--collisions: ${safe(path)} is not a file.`);
  }
  if (statSync(path).size > PICKS_FILE_MAX) throw new UsageError("--collisions is too large.");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw bad();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw bad();
  const picks = new Map();
  for (const [slug, keep] of Object.entries(parsed)) {
    if (typeof keep !== "string") throw bad();
    const key = slug.toLowerCase();
    if (picks.has(key)) {
      throw new UsageError(`--collisions names the slug ${safe(key)} two times.`);
    }
    picks.set(key, keep);
  }
  return picks;
}

/**
 * The case collision choices, as the admin makes them (admin/src/screens/import/links-form.ts):
 * the pick of --collisions, else the first one with --keep-first, and --others for the rest of
 * each group. A group without a pick has no choice, and the import cannot start.
 */
function collisionChoices(groups, picks, o) {
  const chosen = {};
  const used = new Set();
  for (const g of groups) {
    let keep = picks.get(g.slug);
    if (keep !== undefined) {
      used.add(g.slug);
      if (!g.keywords.includes(keep)) {
        throw new UsageError(
          `--collisions: ${safe(keep)} is not in the group ${safe(g.slug)} (${g.keywords.map(safe).join(", ")}).`,
        );
      }
    } else if (o.keepFirst) {
      keep = g.keywords[0];
    }
    if (keep === undefined) continue;
    // A slug such as `__proto__` is a plain key of the stored JSON, never a prototype.
    Object.defineProperty(chosen, g.slug, {
      value: { keep, others: o.others },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { chosen, unused: [...picks.keys()].filter((k) => !used.has(k)) };
}

/** The importer settings of the options, as the admin makes them from its form. */
function settingsOf(o, clicks, host, caseCollisions) {
  const choices = { reserved: o.reserved, invalid: o.invalid };
  if (Object.keys(caseCollisions).length > 0) choices.caseCollisions = caseCollisions;
  if (o.format === "csv") {
    return { timeZone: o.timeZone, clicks, addTags: o.addTags, choices };
  }
  return { host, dates: o.bitlyDates, deleted: o.bitlyDeleted, clicks, choices };
}

/** The text of the file: strict UTF-8 (Q134). The command line has no limit of 64 MB. */
const textOf = (path, onBytes) => () =>
  decodeUtf8(readBytes(path, onBytes), { maxBytes: Number.POSITIVE_INFINITY });

/** A file that breaks a rule of its format: a fixed text with a line, never a piece of it. */
async function fileStep(run) {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof CsvError ||
      error instanceof LinksFileError ||
      error instanceof DayOrderConflict
    ) {
      throw new Stop(`${error.message} Nothing was written.`);
    }
    throw error;
  }
}

/** Reads the file once: the dry run and the fingerprint of the same bytes. */
async function readDryRun(o, settings, context, limits) {
  const fp = new Fingerprint();
  const input = textOf(o.file, (bytes) => fp.update(bytes));
  return fileStep(async () => {
    if (o.format === "csv") {
      const dry = await csvDryRun(input, settings, context, limits);
      return { dry, fingerprint: await fp.digest(csvFingerprintSettings(settings, context)) };
    }
    const dry = await bitlyDryRun(input, settings, context, limits);
    return { dry, fingerprint: await fp.digest(bitlyFingerprintSettings(settings, context)) };
  });
}

// ---------------------------------------------------------------------------------------
// The report

const BLOCKER_HELP = {
  case_collisions:
    "Pass --collisions <file.json> with the one that keeps each slug, or --keep-first, and --others skip or rename.",
  time_zone: "Pass --time-zone with a name such as UTC or America/Chicago.",
  no_host: "Pass it with --bitly-host.",
};

/**
 * The dry-run report of a CSV file or a Bitly export on the terminal, with the lists of the
 * admin's dry run. Every text of the file goes through `safe()`. `noDailyLimit`:
 * D1_WRITE_BUDGET is 0 in the local wrangler.jsonc, so there are no days to count.
 */
export function printLinksReport(io, dry, { noDailyLimit = false } = {}) {
  const r = dry.report;
  const c = r.counts;
  const kind = r.kind;
  const s = r.settings;
  const p = (t = "") => io.print(t);
  const keyWord = kind === "bitly" ? "back-half" : "slug";
  p(
    `${kind === "bitly" ? "Bitly export" : "CSV file"}. The domain is ${s.caseSensitive ? "" : "not "}case-sensitive. Click counts: ${CLICKS_TEXT[s.clicks]}.`,
  );
  if (kind === "csv") {
    p(
      `Time zone of the dates: ${safe(s.timeZone)}. Add tags to links that exist: ${s.addTags ? "yes" : "no"}.`,
    );
  } else {
    p(
      `Short domain of the links: ${safe(s.host)}. Links deleted at Bitly: ${s.deleted === "skip" ? "skipped" : "made as deleted links, so the slug stays taken"}.`,
    );
  }
  // The fields of a Bitly export by the names of its header.
  const column = (name) => (kind === "bitly" ? (BITLY_FIELDS[name]?.label ?? name) : name);
  p(`Columns that are read: ${r.columns.read.map((x) => safe(column(x))).join(", ")}.`);
  if (r.columns.ignored.length > 0) {
    p(
      `Columns that are not read (none of their cells leaves this computer): ${r.columns.ignored.map(safe).join(", ")}.`,
    );
  }
  p();
  p(`Rows in the file: ${n(c.rows)}. Links: ${n(c.links)}.`);
  for (const action of ["create", "rename", "match", "keep", "skip"]) {
    if (c[action] > 0) p(`  ${ACTION_TEXT[action]}: ${n(c[action])}`);
  }
  if (c.tombstones > 0) {
    p(`  Of them, links deleted at Bitly, made as deleted links: ${n(c.tombstones)}`);
  }
  if (c.tags > 0) p(`New tags: ${n(c.tags)}`);
  if (c.titlesShortened > 0) p(`Titles cut to 200 characters: ${n(c.titlesShortened)}`);
  if (c.notesShortened > 0) p(`Notes cut to 1,000 characters: ${n(c.notesShortened)}`);

  if (r.bitly) {
    const b = r.bitly;
    p();
    p("Short domains of the file:");
    table(
      io,
      ["short domain", "rows", "imported"],
      b.hosts.items.map((h) => [h.host, n(h.rows), h.host === b.host ? "yes" : "no"]),
    );
    p(
      `${count(b.otherHost, "link is", "links are")} on another short domain, and ${count(b.badLinks, "cell is", "cells are")} not a short link with one back-half. ${count(b.customRows, "row has", "rows have")} a custom back-half: both addresses become links, and the click count goes on the custom one (on the other link when the custom one is not imported).`,
    );
    if (b.statuses.items.length > 0) {
      p(
        `Status values: ${b.statuses.items.map((x) => `${safe(x.status)} ${n(x.rows)}`).join(", ")}.`,
      );
    }
    p(BITLY_CLICKS_NOTE);
  }

  if (r.dates.samples.length > 0) {
    p();
    const order = r.dates.order === "dmy" ? "day first" : "month first";
    p(
      r.dates.order === null
        ? "Dates. Check that the times in UTC are right. A wrong time zone moves every date:"
        : r.dates.decidedBy === "file"
          ? `Dates. The file shows the order of the days: ${order}. A day of Bitly has no time: it is read as 12:00 UTC.`
          : `Dates. No date of the file shows the order of the days, so --bitly-dates decides: ${order}. Check the samples. A day of Bitly has no time: it is read as 12:00 UTC.`,
    );
    table(
      io,
      ["line", "in the file", "UTC"],
      r.dates.samples.map((x) => [
        n(x.line),
        x.text,
        x.utc ? x.utc.replace("T", " ").replace(/\.000Z$/, "") : "not a date",
      ]),
    );
    if (c.datesAtClockChange > 0) {
      p(
        `  ${count(c.datesAtClockChange, "time is", "times are")} in the hour that the clock skips or repeats in this time zone.`,
      );
    }
  }

  p();
  const part = (x) => (x.part === "custom" ? " (custom link)" : "");
  list(
    io,
    "Rows that are renamed, kept, or skipped",
    r.rows,
    (x) =>
      `Line ${n(x.line)}: ${safe(x.key) || "(empty)"}${part(x)}: ${ACTION_TEXT[x.action]}${x.action === "rename" && x.slug ? ` as ${safe(x.slug)}` : ""}. ${reasonText(x.reason, kind)}`,
  );
  list(
    io,
    "Click counts that change",
    r.offsets,
    (x) =>
      `Line ${n(x.line)}: ${safe(x.slug)}: ${x.old === null ? "not known" : n(x.old)} now, ${n(x.new)} after the import`,
  );
  list(
    io,
    "Rows without a click count (a new link starts at 0, an imported link keeps its number)",
    r.noClicks,
    (x) => `Line ${n(x.line)}: ${safe(x.key)}: ${safe(x.text) || "(empty)"}`,
  );
  list(
    io,
    "Rows whose click count is not imported (neither the link nor its custom back-half is imported)",
    r.clicksNotImported ?? { total: 0, items: [] },
    (x) => `Line ${n(x.line)}: ${safe(x.key)}: ${safe(x.text)} clicks in the file`,
  );
  list(
    io,
    "Rows without a date (a new link gets the start of the import, an imported link keeps its date)",
    r.noDate,
    (x) => `Line ${n(x.line)}: ${safe(x.key)}: ${safe(x.text) || "(empty)"}`,
  );
  list(
    io,
    "Links that would have more than 20 tags (they keep their tags and get none of the file)",
    r.tagsOverLimit,
    (x) => `Line ${n(x.line)}: ${safe(x.slug)}: ${n(x.tags)} tags`,
  );
  list(
    io,
    `Case collisions (${keyWord === "slug" ? "slugs" : "back-halves"} that are the same in lowercase)`,
    r.collisions,
    (x) =>
      `${safe(x.slug)}: ${x.keywords.map(safe).join(", ")}: ${x.keep ? `${safe(x.keep)} keeps the slug, the others: ${x.others}` : "no choice yet"}`,
  );
  if (r.collisions.total > 0 && !s.caseSensitive) p(`  ${collisionNote(kind)}`);
  list(
    io,
    "Old addresses that will go to another destination",
    r.otherAddresses,
    (x) =>
      `Line ${n(x.line)}: ${safe(x.key)}${x.slug ? ` (new slug ${safe(x.slug)})` : ""}: went to ${safe(x.from ?? "a deleted link")}, will go to ${safe(x.to)}`,
  );
  p(
    r.writes.rows === 0
      ? "Rows that the import writes: none."
      : noDailyLimit
        ? `Rows that the import writes: about ${n(r.writes.rows)}. D1_WRITE_BUDGET is 0 in wrangler.jsonc (Workers Paid plan), so the import has no daily limit.`
        : `Rows that the import writes: about ${n(r.writes.rows)}. At ${n(r.writes.rowsPerDay)} rows a day (the Free plan before the domain is live), that is ${count(Math.max(1, r.writes.daysOnFreePlan), "day", "days")}.`,
  );
  if (r.safety.links > 0) {
    p(
      noDailyLimit
        ? `If the Worker has a Safe Browsing key: ${SAFETY_NOTE} For the ${count(r.safety.links, "new link", "new links")} of this file, that takes about ${count(r.safety.days, "checks run", "checks runs")} with the Paid plan values (one run a day).`
        : `If the Worker has a Safe Browsing key: ${SAFETY_NOTE} For the ${count(r.safety.links, "new link", "new links")} of this file, that takes about ${count(r.safety.days, "day", "days")} with the Free plan values.`,
    );
  }
  if (r.blockers.length > 0) {
    p();
    p("The import cannot start:");
    for (const b of r.blockers) {
      p(`  - ${blockerText(b, kind)} ${BLOCKER_HELP[b] ?? ""}`.trimEnd());
    }
    if (r.blockers.includes("no_host") && r.bitly) {
      p(
        `    The short domains of the file: ${r.bitly.hosts.items.map((h) => safe(h.host)).join(", ")}.`,
      );
    }
    const open = dry.collisions.filter((g) => g.keep === null);
    if (r.blockers.includes("case_collisions") && open.length > 0) {
      const example = Object.fromEntries(open.slice(0, 3).map((g) => [g.slug, g.keywords[0]]));
      p(`    For example, a --collisions file with: ${safe(JSON.stringify(example))}`);
    }
  }
}

// ---------------------------------------------------------------------------------------
// The command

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
    const picks = o.collisions ? readPicks(o.collisions) : new Map();
    if (!o.dryRun && !o.local && !token) {
      throw new Stop(
        "Set CLOUDFLARE_API_TOKEN to your setup token first. It stays in your shell; this command never stores it. To only read the file, add --dry-run. See docs/setup.md.",
      );
    }
    const config = parseJsonc(readFileSync(deps.configPath, "utf8"));
    const limits = readConfig(config.vars ?? {});
    const kindName = KIND_NAME[o.format];

    // 1. The database (none for a dry run without a token: no API call at all).
    session = await openDatabase(o, { deps, config, token });
    // The limits of the deployed Worker, to compare (null: not read, or --local).
    const deployed = session?.remote
      ? await readDeployedLimits(token, session.accountId, config, deps.fetch)
      : null;
    const source = { local: Boolean(session?.local), deployed };
    const domain = session ? await readDomain(session.db, o.host) : null;
    // The tags of the links are read only when the dry run uses them (each is a row read).
    const existing = domain
      ? await readExisting(session.db, domain.id, { tags: o.format === "csv" && o.addTags })
      : undefined;
    const reservation = domain ? await readReservation(session.db, domain.id) : null;
    const caseSensitive = domain?.caseSensitive ?? false;
    const hostname = domain?.hostname ?? o.host;

    // 2. The dry run: reads the file, plans every link, computes the fingerprint.
    const size = statSync(o.file).size;
    io.print(
      `Reading ${safe(basename(o.file))} (${n(Math.ceil(size / 1024))} KB). It stays on this computer.`,
    );
    // The default of the click counts comes from the file (Q132), as in the admin.
    const found = await fileStep(() =>
      o.format === "csv" ? csvDetect(textOf(o.file)) : bitlyDetect(textOf(o.file)),
    );
    const clicks = o.clicks ?? found.clicks;
    const bitlyHost = o.bitlyHost ?? hostname;
    const context = {
      caseSensitive,
      ...(existing ? { existing } : {}),
      now: now(),
      hostname,
      reservation,
    };
    const rowsPerDay =
      o.maxRows > 0 ? Math.min(o.maxRows, DEFAULT_ROWS_PER_DAY) : DEFAULT_ROWS_PER_DAY;
    // The plan values of wrangler.jsonc: with no write budget (D1_WRITE_BUDGET is 0), the
    // Safe Browsing estimate uses the share of a checks run with the Paid plan values.
    const dryLimits = {
      rowsPerDay,
      safetyHashesPerRun: safetyHashesPerRun(limits.d1WriteBudget !== 0),
    };
    let settings = settingsOf(o, clicks, bitlyHost, {});
    let { dry, fingerprint } = await readDryRun(o, settings, context, dryLimits);
    if (dry.collisions.length > 0) {
      const { chosen, unused } = collisionChoices(dry.collisions, picks, o);
      for (const k of unused) io.warn(`--collisions: ${safe(k)} is not a case collision group.`);
      if (Object.keys(chosen).length > 0) {
        settings = settingsOf(o, clicks, bitlyHost, chosen);
        io.print("Reading the file again with the case collision choices.");
        ({ dry, fingerprint } = await readDryRun(o, settings, context, dryLimits));
      }
    } else if (picks.size > 0 || o.keepFirst) {
      io.warn("The file has no case collisions, so --collisions and --keep-first change nothing.");
    }
    const report = dry.report;

    io.print("");
    io.print(`Dry run for ${o.host}. It wrote nothing.`);
    io.print("");
    printLinksReport(io, dry, { noDailyLimit: limits.d1WriteBudget === 0 });
    if (o.report) {
      writeFileSync(o.report, linksDryRunCsv(dry), { flag: "wx", mode: 0o600 });
      io.print("");
      io.print(`Saved the report with one line for each link: ${safe(o.report)}`);
    }

    // What can be written today. The kind of the step is checked again in SQL by the gate.
    const scope = (runId) => ({
      db: session.db,
      config: { d1WriteBudget: limits.d1WriteBudget, maxClicksPerDay: limits.maxClicksPerDay },
      now: now(),
      domainId: domain.id,
      runId,
      kind: o.format,
    });
    const budget = session
      ? await readBudget(scope(0), await readOpenRun(session.db, domain.id, fingerprint, o.format))
      : null;

    if (o.dryRun) {
      io.print("");
      if (!session) {
        io.print(
          `Without CLOUDFLARE_API_TOKEN, this dry run made no call to Cloudflare. It did not read ${o.host}: it assumed that the domain is not case-sensitive, has no links, and has no YOURLS keywords that stay reserved. The links that exist are checked when the import writes: it reads them before the typed name, and the database checks each link again in each batch.`,
        );
      } else {
        const runs = (await prep(session.db, openRunsStatement(domain.id)).all()).results;
        const other = runs.find((r) => r.fingerprint !== fingerprint || r.kind !== o.format);
        if (other) {
          io.print(
            `Another import of ${o.host} is open (${runLine(other)}). This import cannot start until it is finished or stopped:\n  ${stopCommand(o.host, o.local)}`,
          );
        }
        printBudget(io, limits, budget, o.maxRows, report.writes.rows, now(), source);
      }
      io.print("This was a dry run. Nothing was written.");
      return 0;
    }

    if (report.blockers.length > 0) {
      throw new Stop("Nothing was written. Fix the points above, then run the command again.");
    }

    // One open run that writes for a domain (Q131): another file, other settings, or another
    // kind waits until the open run is finished or stopped. Nothing is written.
    await refuseOtherOpenRun(session.db, domain, fingerprint, o.format, o.local);

    // 3. What the import does, the limits, and the typed domain name.
    const { open } = budget;
    const c = report.counts;
    io.print("");
    io.print(`Import into ${o.host}, in ${session.label}:`);
    io.print(
      `  Links to create: ${n(c.create + c.rename)}${c.rename > 0 ? ` (${n(c.rename)} with a new slug)` : ""}${c.tombstones > 0 ? `, of them ${n(c.tombstones)} deleted at Bitly (made as deleted links)` : ""}`,
    );
    if (c.match > 0) {
      io.print(
        `  Links that an earlier ${kindName} import made (only their click count, date${o.addTags ? ", and missing tags" : ""} can change): ${n(c.match)}`,
      );
    }
    if (c.keep > 0) io.print(`  Slugs that stay other CLCK links (no change): ${n(c.keep)}`);
    if (c.skip > 0) io.print(`  Links that are skipped: ${n(c.skip)}`);
    if (c.tags > 0) io.print(`  New tags: ${n(c.tags)}`);
    io.print(`  Click counts: ${CLICKS_TEXT[clicks]}.`);
    io.print(
      limits.d1WriteBudget === 0
        ? `  Rows to write: about ${n(report.writes.rows)}. No daily limit (D1_WRITE_BUDGET is 0).`
        : `  Rows to write: about ${n(report.writes.rows)}. At ${n(report.writes.rowsPerDay)} rows a day, that is about ${count(Math.max(1, report.writes.daysOnFreePlan), "day", "days")}.`,
    );
    if (open) {
      io.print(
        `An import of this file with these settings is open (run ${open.id}): ${n(open.links_done)} of ${n(open.links_total)} links are done. It goes on where it stopped.`,
      );
    }
    const left = printBudget(io, limits, budget, o.maxRows, report.writes.rows, now(), source);
    checkDeployedLimits(limits, deployed);
    checkLeft(left, now(), commandAgain(argv));
    io.print("");
    await askDomainName(
      io,
      domain.hostname,
      "Nothing is written until you type the domain name. Press Ctrl+C to stop.",
    );

    // `reset` (Q132): the links that go to 0, and the domain name on its own.
    let confirm = null;
    if (clicks === "reset") {
      io.print("");
      io.print(
        `--clicks reset: each link of this file that an earlier ${kindName} import made gets the click count 0. New links start at 0. Links whose click count goes to 0: ${n(report.offsets.total)}`,
      );
      for (const x of report.offsets.items.slice(0, LIST_MAX)) {
        io.print(`  - ${safe(x.slug)}: ${x.old === null ? "not known" : n(x.old)} to 0`);
      }
      if (report.offsets.total > LIST_MAX) {
        io.print(
          `  ... and ${n(report.offsets.total - LIST_MAX)} more. The CSV report (--report) lists every link.`,
        );
      }
      await askDomainName(
        io,
        domain.hostname,
        "To set these click counts to 0, type the domain name again. Press Ctrl+C to stop.",
      );
      confirm = domain.hostname;
    }

    // 4. The run: the audit rows first, then the run row (or the open run goes on). Over the
    // API, the rollback of a failed batch is checked first (scripts/lib/d1-rest.mjs).
    const db = session.db;
    if (session.remote) await ensureRollback(db);
    let run = open;
    if (!run) {
      try {
        run = await beginRun(
          db,
          {
            domainId: domain.id,
            kind: o.format,
            source: "cli",
            fingerprint,
            settingsJson: JSON.stringify({ ...settings, maxRowsPerDay: o.maxRows }),
            reportJson: JSON.stringify(linksRunReport(report)),
            linksTotal: dry.links.length,
            totalsTotal: 0,
            createdBy: null,
            now: now(),
            nextId: null,
            convert: 36,
          },
          { hostname: domain.hostname, userId: null, ua: CLI_UA, confirm },
        );
      } catch (error) {
        if (error instanceof ConfirmMismatch)
          throw new Stop(`${error.message} Nothing was written.`);
        throw error;
      }
    }
    const runId = Number(run.id);
    const step = () => scope(runId);
    const stopText = (error) => stopMessage(error, { host: o.host, kindName, local: o.local });

    // 5. The links, in batches of 100 in the order of the file, then `finish`.
    const refused = [];
    let tagsOverLimit = 0;
    let batches = 0;
    const linksTotal = dry.links.length;
    const writer = {
      async writeLinks(batch) {
        const results = await writeCheckedLinks(
          step(),
          batch.links,
          batch.start + batch.links.length,
          caseSensitive,
          { linkOnly: true },
        );
        batches += 1;
        const done = batch.start + batch.links.length;
        if (batches % PROGRESS_EVERY === 0 || done >= linksTotal) {
          io.print(`Links: ${n(done)} of ${n(linksTotal)}`);
        }
        for (const r of results) {
          if (r.status === "refused") refused.push(`${safe(r.slug)}: ${r.message}`);
          if (r.tagsOverLimit) tagsOverLimit += 1;
        }
        return results;
      },
      async writeTotals() {
        throw new Error("A CSV or Bitly import has no click totals.");
      },
    };
    let summary;
    try {
      summary = await writeLinksImport(dry, writer);
      await finishRun(step(), parseFinishCursor(null), { userId: null, ua: CLI_UA });
    } catch (error) {
      if (error instanceof ImportStop) {
        if (error.problem === "budget") {
          throw await budgetStop(step(), error, true, commandAgain(argv));
        }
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
    io.print(`Done. ${o.host} has the links of ${safe(basename(o.file))}.`);
    io.print(
      `  Links created: ${n(summary.links.created)}. Already imported: ${n(summary.links.matched)}. Kept as CLCK links: ${n(summary.links.kept)}. Refused: ${n(summary.links.refused)}.`,
    );
    const notSent = summary.linkBatches - summary.linkBatchesSent;
    if (notSent > 0) {
      io.print(
        `  ${count(notSent, "batch of links was", "batches of links were")} not sent again: every link in them is imported already, with the same numbers.`,
      );
    }
    if (tagsOverLimit > 0) {
      io.print(
        `  Links that keep their tags, because they would have more than 20: ${n(tagsOverLimit)}.`,
      );
    }
    io.print(`  Rows written by this import (all of its runs): ${n(final.rows_written ?? 0)}.`);
    io.print(
      `Check a few links in the admin, then point the domain to CLCK (docs/setup.md, ${DOCS[o.format]}).`,
    );
    return 0;
  } catch (error) {
    return errorExit(io, error, {
      script: "import:csv",
      stopText: (stop) =>
        stopMessage(stop, {
          host: o?.host ?? "",
          kindName: KIND_NAME[o?.format] ?? "CSV",
          local: Boolean(o?.local),
        }),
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
