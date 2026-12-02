import { type CsvValue, toCsv } from "../../csv.ts";
import { formatDay } from "../../day.ts";
import type { Utm } from "../../utm.ts";
import type { DumpProblemCode } from "../mysqldump.ts";
import type { SlugAction, SlugReason } from "../plan.ts";
import type { YourlsConvert } from "./keywords.ts";
import type { DestinationReason } from "./map.ts";
import type { PluginMapping } from "./plugins.ts";

/**
 * The dry-run report of a YOURLS import, and its CSV form. The report is JSON (the admin
 * shows it, and `import_runs.report` stores it), so every list in it has a cap, with the
 * full count next to it. The CSV has one line for every link of the dump.
 *
 * Every text in the report and in the CSV comes from the dump or from a fixed list in
 * this file. It holds no IP address and no user agent: the reader never reads the IP
 * columns, and the user agent is read only for the bot flag. Problems have a fixed text and
 * a line number, never a piece of the dump. The CSV goes through shared/csv.ts, so a value
 * such as `=1+1` is shown as text by a spreadsheet.
 */

/** What happens to a link of the dump (the slug plan of shared/importers/plan.ts). */
export type LinkAction = SlugAction;

/** Why. The YOURLS importer never gives `yourls_reserved`: it reads no stored keyword numbers. */
export type LinkReason = SlugReason;

/** One row of `yourls_url`, and what the import does with it. */
export interface PlannedLink {
  keyword: string;
  /** The slug in CLCK, as stored. Null when the link is skipped. */
  slug: string | null;
  action: LinkAction;
  /** Why the link is renamed, kept, or skipped. */
  reason: LinkReason | null;
  /** For a destination that cannot be imported: the reason and the URL (cut). */
  destinationProblem: { reason: DestinationReason; url: string } | null;
  destination: string | null;
  utm: Utm;
  title: string | null;
  createdAt: number;
  /** The `timestamp` text in the dump, and the time as read (null when it is not a time). */
  timestampDump: string | null;
  timestampRead: string | null;
  /** The YOURLS click counter. */
  counter: number;
  /** Log rows of this keyword (bots too) that the import reads. */
  logRows: number;
  /** `imported_click_offset`: the counter minus the log rows, never below 0. */
  offset: number;
}

export interface TimeSample {
  keyword: string;
  /** The value in the dump. */
  dump: string | null;
  /** The wall-clock time as YOURLS wrote it (in the PHP time zone). */
  read: string | null;
  /** The UTC time, ISO 8601. */
  utc: string | null;
}

export type Blocker =
  | "no_url_table"
  | "php_time_zone"
  | "mysql_time_zone"
  | "case_collisions"
  | "two_databases"
  | "dump_incomplete";

export type ReportProblemCode = DumpProblemCode | "too_many_links" | "too_much_data";

export interface ReportProblem {
  code: ReportProblemCode;
  line: number;
  table: string | null;
  message: string;
}

/** A list with a cap: the first entries, and how many there are in all. */
export interface Capped<T> {
  total: number;
  items: T[];
}

export interface DryRunReport {
  kind: "yourls";
  version: 1;
  yourlsVersion: string | null;
  settings: {
    prefix: string;
    convert: YourlsConvert;
    phpTimeZone: string;
    mysqlTimeZone: string | null;
    caseSensitive: boolean;
    dims: "basic" | "all";
  };
  counts: {
    links: number;
    create: number;
    rename: number;
    match: number;
    keep: number;
    skip: number;
    logRows: number;
    logRowsImported: number;
    logRowsBots: number;
    logRowsNotImported: number;
    logRowsOrphan: number;
    logRowsBadTime: number;
    dayRows: number;
    dimRows: number;
    titlesShortened: number;
  };
  /** The first and last UTC day of the imported clicks, `YYYY-MM-DD`. */
  span: { first: string | null; last: string | null; days: number };
  time: {
    /** The `SET TIME_ZONE` of the dump while it wrote `yourls_url`, or null. */
    dumpTimeZone: string | null;
    needsMysqlTimeZone: boolean;
    samples: { url: TimeSample[]; log: TimeSample[] };
    /** Links whose `created_at` is later than their first click. Many means a wrong zone. */
    linksNewerThanFirstClick: number;
    /** Values at a clock change, which cannot be turned back with certainty. */
    atClockChange: { timestamp: number; clickTime: number };
    invalid: { timestamp: number; clickTime: number };
  };
  issues: {
    invalidDestinations: Capped<{ keyword: string; reason: DestinationReason; url: string }>;
    reservedSlugs: Capped<{ keyword: string; action: LinkAction; slug: string | null }>;
    invalidSlugs: Capped<{ keyword: string; action: LinkAction; slug: string | null }>;
    caseCollisions: Capped<{
      slug: string;
      keywords: string[];
      keep: string | null;
      others: "skip" | "rename" | null;
    }>;
    existing: Capped<{ keyword: string; slug: string; reason: "deleted" | "other_link" }>;
    counterMismatches: Capped<{ keyword: string; counter: number; logRows: number }>;
    invalidCounters: number;
    orphanKeywords: Capped<{ keyword: string; rows: number }>;
    duplicates: Capped<string>;
  };
  plugins: { readable: boolean; items: PluginMapping[] };
  sequential: {
    convert: YourlsConvert;
    /** `next_id` of YOURLS, as a decimal text. Null when the dump has none. */
    nextId: string | null;
    /** Numbers below `next_id` with no keyword in the dump: they stay reserved (Q54). */
    reservedWithoutLink: string | null;
  };
  writes: { rows: number; rowsPerDay: number; daysOnFreePlan: number };
  problems: Capped<ReportProblem>;
  blockers: Blocker[];
}

/** The counts of the dry run that an import run keeps in `import_runs.report`. */
export const RUN_REPORT_COUNTS = [
  "links",
  "create",
  "rename",
  "match",
  "keep",
  "skip",
  "logRows",
  "logRowsImported",
  "logRowsBots",
  "dayRows",
  "dimRows",
] as const;

/** What an import run keeps of its dry run. */
export interface RunReport {
  yourlsVersion: string | null;
  counts: Record<(typeof RUN_REPORT_COUNTS)[number], number>;
  span: { first: string | null; last: string | null; days: number };
  writes: { rows: number };
  sequential: { nextId: string | null; reservedWithoutLink: string | null };
}

/**
 * The numbers of the dry run that an import run keeps in `import_runs.report`: only numbers
 * and short fixed texts, no list of the dump (keywords, URLs, titles). The command-line
 * importer stores this object. The admin route builds the same object from the report that
 * the browser sends, and checks every value (src/routes/admin-api/import.ts, `parseReport`).
 */
export function runReport(report: DryRunReport): RunReport {
  const counts = Object.fromEntries(
    RUN_REPORT_COUNTS.map((key) => [key, report.counts[key]]),
  ) as RunReport["counts"];
  const version = report.yourlsVersion;
  return {
    yourlsVersion: version !== null && /^[0-9A-Za-z.\-+]{1,20}$/.test(version) ? version : null,
    counts,
    span: { first: report.span.first, last: report.span.last, days: report.span.days },
    writes: { rows: report.writes.rows },
    sequential: {
      nextId: report.sequential.nextId,
      reservedWithoutLink: report.sequential.reservedWithoutLink,
    },
  };
}

/** The cap of every list in the report. */
export const REPORT_LIST_MAX = 200;

export function capped<T>(items: T[], max: number = REPORT_LIST_MAX): Capped<T> {
  return { total: items.length, items: items.slice(0, max) };
}

export const PROBLEM_TEXT: Record<ReportProblemCode, string> = {
  syntax: "This statement could not be read. It was skipped.",
  line_too_long: "This line is too long. Its rows were skipped.",
  statement_too_long: "This statement is too long. It was skipped.",
  value_too_long: "A value is longer than 65,535 characters. The row was skipped.",
  too_many_columns: "A row has too many columns. The statement was skipped.",
  column_count: "Rows of this statement do not have one value for each column. They were skipped.",
  columns_unknown:
    "The dump has no CREATE TABLE for this table and no column list. Make the dump again with mysqldump and its default options.",
  name_too_long: "A table name is longer than 64 characters. The statement was skipped.",
  too_many_rows: "The dump has too many rows. Reading stopped here.",
  two_databases:
    "This table is in more than one database of the dump. Its rows in the second database were not read.",
  unexpected_end: "The dump ends inside a statement. The file may be cut off.",
  too_many_links: "The dump has too many links for one import. Reading stopped here.",
  too_much_data: "The click log is too large to read in one import. Reading stopped here.",
};

export const BLOCKER_TEXT: Record<Blocker, string> = {
  no_url_table: "The dump has no YOURLS url table with this prefix.",
  php_time_zone: "The PHP time zone is not a time zone. Use a name such as UTC or America/Chicago.",
  mysql_time_zone:
    "Set the MySQL time zone. The dump has SET TIME_ZONE, so the link dates depend on it. Find it with: SELECT @@global.time_zone, @@system_time_zone;",
  case_collisions:
    "Some keywords are the same in lowercase, and this domain is not case-sensitive. Choose which keyword keeps each slug, or make the domain case-sensitive while it has no links.",
  two_databases:
    "The dump has the YOURLS tables of more than one database. Make a dump of one database only.",
  dump_incomplete: "The dump could not be read to the end. Fix the file and run the dry run again.",
};

export const ACTION_TEXT: Record<LinkAction, string> = {
  create: "Create",
  rename: "Create with a new slug",
  match: "Already imported",
  keep: "Keep the CLCK link",
  skip: "Skip",
};

export const REASON_TEXT: Record<LinkReason, string> = {
  duplicate: "The keyword is in the dump more than once.",
  invalid_destination: "The URL is not an http or https URL.",
  reserved: "The keyword is a reserved path.",
  invalid_slug: "The keyword has characters that CLCK does not allow, or is too long.",
  cannot_rename: "The keyword cannot get a -1 suffix.",
  case_collision: "Another keyword is the same in lowercase.",
  deleted: "A deleted CLCK link had this slug. It cannot be used again.",
  other_link: "A CLCK link with another destination has this slug.",
  // Only a CSV or Bitly import with the click counts set to 0 has this reason.
  other_destination: "The link has another destination in CLCK.",
  rule: "The link breaks a link rule.",
  yourls_reserved: "YOURLS gave out this keyword, and it is not a CLCK link.",
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The CSV form of the dry run: one line for every link of the dump, then one line for each
 * problem and for each orphan keyword. Every value goes through shared/csv.ts.
 */
export function dryRunCsv(report: DryRunReport, links: readonly PlannedLink[]): string {
  const header = [
    "section",
    "keyword",
    "slug",
    "action",
    "reason",
    "destination",
    "title",
    "timestamp_dump",
    "timestamp_read",
    "created_at_utc",
    "counter",
    "log_rows",
    "offset",
  ];
  const rows: CsvValue[][] = [];
  for (const l of links) {
    rows.push([
      "link",
      l.keyword,
      l.slug,
      ACTION_TEXT[l.action],
      l.destinationProblem
        ? `${REASON_TEXT.invalid_destination} (${l.destinationProblem.reason})`
        : l.reason
          ? REASON_TEXT[l.reason]
          : null,
      l.destination ?? l.destinationProblem?.url ?? null,
      l.title,
      l.timestampDump,
      l.timestampRead,
      iso(l.createdAt),
      l.counter,
      l.logRows,
      l.offset,
    ]);
  }
  for (const o of report.issues.orphanKeywords.items) {
    rows.push([
      "orphan_log_rows",
      o.keyword,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      o.rows,
      null,
    ]);
  }
  for (const p of report.problems.items) {
    rows.push([
      "problem",
      null,
      null,
      null,
      `Line ${p.line}: ${p.message}`,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  }
  for (const b of report.blockers) {
    rows.push([
      "blocker",
      null,
      null,
      null,
      BLOCKER_TEXT[b],
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  }
  return toCsv(header, rows);
}

/** `YYYY-MM-DD` of a day, or null. */
export function dayText(day: number | null): string | null {
  return day === null ? null : formatDay(day);
}
