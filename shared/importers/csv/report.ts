import { buildDestination } from "../../build-url.ts";
import { type CsvValue, toCsv } from "../../csv.ts";
import { urlExpressions } from "../../safe-browsing.ts";
import type { Utm } from "../../utm.ts";
import type { DayOrder } from "../dates.ts";
import type { DestinationReason } from "../map.ts";
import type { PlanCollision, SlugAction, SlugReason } from "../plan.ts";
import type { ClickCounts } from "../sql.ts";
import type { ImportLink, LinkImportKind } from "../types.ts";

/**
 * The dry-run report of a link-only run (a generic CSV file or a Bitly export), its texts, and
 * its CSV (docs/plan-phase-5.md, section 3). Both importers use it.
 *
 * The report is JSON: the admin shows it, as text. Every list in it has a cap, with the full
 * count next to it, and every text of the file in a list is cut. The CSV has one line for every
 * link of the file, and goes through shared/csv.ts, so a title such as `=1+1` is shown as text
 * by a spreadsheet. The report holds only the cells of the columns that the importer reads: no
 * cell of another column (an `ip` column, for example) is ever in it.
 */

/** Why a row of the file is renamed, kept, or skipped: the slug plan, or the importer. */
export type RowReason =
  | SlugReason
  /** The generic CSV: the slug cell is empty. No random slug is made (Q133). */
  | "no_slug"
  /** The row has more or fewer cells than the header. No cell of it is read. */
  | "columns"
  /** The generic CSV: more than 20 tags, or a tag that breaks the tag rules. */
  | "tags"
  /** Bitly: the link is on another short domain than the one of the run (Q135). */
  | "other_host"
  /** Bitly: the cell is not a short link with one back-half. */
  | "bad_link"
  /** Bitly: the link is deleted at Bitly, and the setting is "Skip" (Q135). */
  | "deleted_skipped";

/** Bitly: the link of a row, or its custom back-half. */
export type LinkPart = "link" | "custom";

/** One link of the file, and what the import does with it. */
export interface PlannedRow {
  /** The line of the file where the row starts. */
  line: number;
  /** The slug (CSV) or the back-half (Bitly) as the file has it, trimmed. Empty when none. */
  key: string;
  /** Bitly: the link or the custom back-half of the row. Null for the generic CSV. */
  part: LinkPart | null;
  /** The slug in CLCK, as stored. Null when the row is skipped. */
  slug: string | null;
  action: SlugAction;
  reason: RowReason | null;
  /** The destination as it is stored, or null when it cannot be imported. */
  destination: string | null;
  /** A destination that cannot be imported: the reason, and the URL (cut). */
  destinationProblem: { reason: DestinationReason; url: string } | null;
  utm: Utm;
  title: string | null;
  note: string | null;
  tags: string[];
  /** The time of the link, or null: a new link gets its run's start, a matched one keeps its. */
  createdAt: number | null;
  /** The date cell as the file has it (trimmed, cut), or null when the file has no such column. */
  dateText: string | null;
  /** The click-count cell as the file has it (trimmed, cut), or null when there is no column. */
  clicksText: string | null;
  /**
   * The offset that the batch sends, after the click-count setting (Q132). Null means keep: a
   * new link gets 0, and a matched link keeps its number.
   */
  offset: number | null;
  /** A matched link: the offset that it has, when the reader of the domain's links has it. */
  oldOffset: number | null;
  /** A tombstone (Bitly `Deleted`): made as a deleted link, only on a free slug. */
  deleted: boolean;
}

/** A row of the file that is renamed, kept, or skipped. */
export interface RowIssue {
  line: number;
  key: string;
  part: LinkPart | null;
  action: SlugAction;
  reason: RowReason;
  slug: string | null;
}

/** A matched link whose offset changes (Q132). */
export interface OffsetChange {
  line: number;
  key: string;
  slug: string;
  /** Null when the reader of the domain's links does not have it. */
  old: number | null;
  new: number;
}

/** A cell that the importer could not read: a click count or a date. */
export interface CellIssue {
  line: number;
  key: string;
  text: string;
}

/**
 * The old address of a key that a case collision skips or renames, on a domain that is not
 * case-sensitive (Q137). CLCK compares slugs without case, so the old address still answers,
 * and it now goes to the destination of the link that keeps the slug.
 */
export interface OtherAddress {
  line: number;
  key: string;
  /** The new slug of a renamed key, or null when it is skipped. */
  slug: string | null;
  /** The destination of the key in the file. Null for a Bitly link that is deleted at Bitly. */
  from: string | null;
  /** Where the old address goes after the import. */
  to: string;
}

/** A date of the file and the time as read (the first 5 of a file). */
export interface DateSample {
  line: number;
  text: string;
  /** ISO 8601 in UTC, or null when it cannot be read. */
  utc: string | null;
}

export type LinksBlocker = "case_collisions" | "time_zone" | "no_host";

export interface BitlyReportPart {
  /** Every short domain of the file, with the rows that have a link on it. Most rows first. */
  hosts: Capped<{ host: string; rows: number }>;
  /** The short domain of the run. */
  host: string;
  /** The `Status` values of the file, with their rows. */
  statuses: Capped<{ status: string; rows: number }>;
  /** Rows with `Deleted`, and rows with a custom back-half, on the short domain of the run. */
  deletedRows: number;
  customRows: number;
  /** Cells with a link that is not a short link with one back-half (`bad_link`). */
  badLinks: number;
  /** Links of the file on another short domain (`other_host`). */
  otherHost: number;
}

/** A list with a cap: the first entries, and how many there are in all. */
export interface Capped<T> {
  total: number;
  items: T[];
}

/** The cap of every list in the report. */
export const REPORT_LIST_MAX = 200;

export function capped<T>(items: T[], max: number = REPORT_LIST_MAX): Capped<T> {
  return { total: items.length, items: items.slice(0, max) };
}

/** A text of the file in a list of the report: at most `max` characters. */
export function cut(text: string, max = 300): string {
  return text.length <= max ? text : text.slice(0, max);
}

export interface LinksReportSettings {
  caseSensitive: boolean;
  clicks: ClickCounts;
  /** The generic CSV: "Add tags to links that exist" (Q138). */
  addTags: boolean;
  /** The generic CSV: the time zone of a time with no offset. */
  timeZone: string | null;
  /** Bitly: the short domain, the order of a day with slashes, and `Deleted` rows. */
  host: string | null;
  dates: DayOrder | null;
  deleted: "tombstone" | "skip" | null;
}

export interface LinksDryRunReport {
  kind: LinkImportKind;
  version: 1;
  settings: LinksReportSettings;
  /** The columns of the file that are read (by their CLCK name), and the names of the others. */
  columns: { read: string[]; ignored: string[] };
  counts: {
    /** Data rows of the file. */
    rows: number;
    /** Links of the file (Bitly: two for a row with a custom back-half), and rows not read. */
    links: number;
    create: number;
    rename: number;
    match: number;
    keep: number;
    skip: number;
    /** New tombstones (create and rename of a Bitly `Deleted` row). */
    tombstones: number;
    /** Links that the batches send (create, rename, match). */
    send: number;
    /** New tag rows (new links, and matched links with "Add tags to links that exist"). */
    tags: number;
    titlesShortened: number;
    notesShortened: number;
    /** Click-count cells that are empty or not a whole number: null, keep (Q132). */
    noClicks: number;
    /** Date cells that are empty or cannot be read: null (Q133). */
    noDate: number;
    /** Times in the hour that the clock skips or repeats in the time zone of the settings. */
    datesAtClockChange: number;
    offsetChanges: number;
    tagsOverLimit: number;
    otherAddresses: number;
    /** Bitly: rows whose click count goes to no link, because no link of the row is imported. */
    clicksNotImported: number;
  };
  /** Every row that is renamed, kept, or skipped, with its line and the reason. */
  rows: Capped<RowIssue>;
  /** Every matched link whose offset changes, with the old and the new number. */
  offsets: Capped<OffsetChange>;
  noClicks: Capped<CellIssue>;
  noDate: Capped<CellIssue>;
  /**
   * Bitly: the rows with a custom back-half and a click count above 0 whose two links are both
   * not imported (skipped or kept). The count of such a row is not imported.
   */
  clicksNotImported: Capped<CellIssue>;
  /** "Add tags to links that exist": the links that would go over 20 tags. They get none. */
  tagsOverLimit: Capped<{ line: number; key: string; slug: string; tags: number }>;
  collisions: Capped<PlanCollision>;
  otherAddresses: Capped<OtherAddress>;
  dates: {
    /** Bitly: the order of a day with slashes, and what decided it. */
    order: DayOrder | null;
    decidedBy: "file" | "setting" | null;
    samples: DateSample[];
  };
  bitly: BitlyReportPart | null;
  /** The written rows of the import, and the days with the Free plan values. */
  writes: { rows: number; rowsPerDay: number; daysOnFreePlan: number };
  /**
   * Safe Browsing (Q149): the new links are not checked in the import. The daily checks run
   * checks them later, a share of hashes at a time. An imported link redirects before its check.
   * `days` is the checks runs that the new links need, one run a day.
   */
  safety: { links: number; hashes: number; hashesPerRun: number; days: number };
  blockers: LinksBlocker[];
}

/** The dry run of a link-only file: the report, every link of the file, and the batches. */
export interface LinksDryRun {
  report: LinksDryRunReport;
  /** Every link of the file, in its order (Bitly: the link, then the custom back-half). */
  rows: PlannedRow[];
  /** The links that the import sends (create, rename, match), in the order of the file. */
  links: ImportLink[];
  /**
   * For each link of `links`: true when the link is imported already and this import changes
   * nothing of it (the same offset, the same date, and no tag to add). A batch of such links
   * only is not sent again (`writeLinksImport`). Without the list, every batch is sent.
   */
  unchanged?: readonly boolean[];
  /** Every old address that goes to another destination; the report has the first 200. */
  otherAddresses: OtherAddress[];
  /**
   * Every case collision group, with the pick of the settings (or none); the report has the
   * first 200. The admin asks for a pick for each group before the import can start.
   */
  collisions: PlanCollision[];
}

/** The counts of the dry run that an import run keeps in `import_runs.report`. */
export const LINKS_RUN_REPORT_COUNTS = [
  "rows",
  "links",
  "create",
  "rename",
  "match",
  "keep",
  "skip",
  "tombstones",
  "send",
  "tags",
  "offsetChanges",
] as const;

/** What a link-only run keeps of its dry run: numbers only, no text of the file. */
export interface LinksRunReport {
  counts: Record<(typeof LINKS_RUN_REPORT_COUNTS)[number], number>;
  writes: { rows: number };
  safety: { days: number };
}

export function linksRunReport(report: LinksDryRunReport): LinksRunReport {
  const counts = Object.fromEntries(
    LINKS_RUN_REPORT_COUNTS.map((key) => [key, report.counts[key]]),
  ) as LinksRunReport["counts"];
  return { counts, writes: { rows: report.writes.rows }, safety: { days: report.safety.days } };
}

// ---------------------------------------------------------------------------------------
// Errors of the file

export type LinksFileProblem = "no_header" | "missing_columns" | "duplicate_column" | "not_bitly";

/**
 * The header of the file breaks a rule, so nothing of it is imported. The text is fixed, with
 * column numbers and the names that the importer expects, never a piece of the file.
 */
export class LinksFileError extends Error {
  readonly code: LinksFileProblem;
  /** The line of the header, when there is one. */
  readonly line: number | null;
  constructor(code: LinksFileProblem, line: number | null, message: string) {
    super(message);
    this.name = "LinksFileError";
    this.code = code;
    this.line = line;
  }
}

// ---------------------------------------------------------------------------------------
// Numbers

/** Before the domain is live there are no clicks, so about 75,000 rows fit in a day (Q64). */
export const DEFAULT_ROWS_PER_DAY = 75_000;

/**
 * SHA-256 hashes of Safe Browsing in one checks run with the Free plan values
 * (`CHECKS_SAFETY_HASHES_FREE` of src/budget.ts; a test checks that both are the same). The
 * checks run is daily.
 */
export const SAFETY_HASHES_PER_RUN_FREE = 40;

/**
 * The same with the Paid plan values (`CHECKS_SAFETY_HASHES_PAID` of src/budget.ts; a test
 * checks that both are the same): a ceiling, which only a very large file reaches.
 */
export const SAFETY_HASHES_PER_RUN_PAID = 100_000;

/**
 * The Safe Browsing share of one checks run for the plan values of the install, for the
 * estimate of a dry run. `freePlanValues`: the install has a write budget (`D1_WRITE_BUDGET`
 * is not 0), as `checksLimits()` of src/budget.ts decides it. Before, every dry run used the
 * Free share, so 15,000 new links showed "about 1,154 days" on a Paid install, where one
 * checks run checks them (Phase 5 review, I5).
 */
export function safetyHashesPerRun(freePlanValues: boolean): number {
  return freePlanValues ? SAFETY_HASHES_PER_RUN_FREE : SAFETY_HASHES_PER_RUN_PAID;
}

export interface LinksLimits {
  /** Rows that the write budget allows in one day, for the days estimate. */
  rowsPerDay?: number;
  /**
   * Safe Browsing hashes of one daily checks run (`safetyHashesPerRun()`): the Free share by
   * default. 0: no share, so every link is in one run.
   */
  safetyHashesPerRun?: number;
}

/**
 * The daily checks runs that Safe Browsing needs for these destinations (Q149): the links in
 * the order of the file, each run taking links while their hashes fit its share, and a URL
 * that two links share counted one time. An estimate: the checks run also checks other links.
 */
export function safetyRuns(
  destinations: Iterable<string>,
  hashesPerRun: number,
): { links: number; hashes: number; runs: number } {
  const seen = new Set<string>();
  let links = 0;
  let hashes = 0;
  let runs = 0;
  let left = 0;
  for (const url of destinations) {
    links += 1;
    if (seen.has(url)) continue;
    seen.add(url);
    const n = Math.max(1, urlExpressions(url).length);
    hashes += n;
    if (hashesPerRun <= 0) {
      runs = 1;
      continue;
    }
    if (runs === 0 || n > left) {
      runs += 1;
      left = hashesPerRun;
    }
    left -= Math.min(n, left);
  }
  return { links, hashes, runs };
}

// ---------------------------------------------------------------------------------------
// Texts

const KEY_WORD: Record<LinkImportKind, string> = { csv: "slug", bitly: "back-half" };
const KEY_WORDS: Record<LinkImportKind, string> = { csv: "slugs", bitly: "back-halves" };

/** The text of a reason, with the word of the kind: "slug" or "back-half". */
export function reasonText(reason: RowReason, kind: LinkImportKind): string {
  const key = KEY_WORD[kind];
  switch (reason) {
    case "duplicate":
      return `The ${key} is in the file more than once. The first row is used.`;
    case "invalid_destination":
      return "The destination is not an http or https URL.";
    case "reserved":
      return `The ${key} is a reserved path of CLCK.`;
    case "invalid_slug":
      return `The ${key} has characters that CLCK does not allow, or is longer than 100 characters.`;
    case "cannot_rename":
      return `The ${key} cannot get a -1 suffix.`;
    case "case_collision":
      return `Another ${key} of the file is the same in lowercase.`;
    case "deleted":
      return "A deleted CLCK link has this slug. It cannot be used again.";
    case "other_link":
      return "Another CLCK link has this slug (made another way, or with another destination). It does not change.";
    case "other_destination":
      return "The link has another destination in CLCK. Only its click count goes to 0.";
    case "rule":
      return "The link breaks a link rule.";
    case "yourls_reserved":
      return "YOURLS gave out this slug, and it is not a CLCK link.";
    case "no_slug":
      return "The slug cell is empty. No random slug is made.";
    case "columns":
      return "The row has more or fewer cells than the header. No cell of it is read.";
    case "tags":
      return 'The row has more than 20 tags, or a tag longer than 40 characters or with other characters than letters, digits, spaces, "-", "_", and ".".';
    case "other_host":
      return "The link is on another short domain than the one of this import.";
    case "bad_link":
      return "The cell is not a short link with one back-half, such as bit.ly/abc.";
    case "deleted_skipped":
      return 'The link is deleted at Bitly, and the setting for deleted links is "Skip".';
  }
}

export const ACTION_TEXT: Record<SlugAction, string> = {
  create: "Create",
  rename: "Create with a new slug",
  match: "Already imported",
  keep: "Keep the CLCK link",
  skip: "Skip",
};

export function blockerText(blocker: LinksBlocker, kind: LinkImportKind): string {
  switch (blocker) {
    case "case_collisions":
      return `Some ${KEY_WORDS[kind]} are the same in lowercase, and this domain is not case-sensitive. Choose which one keeps each slug, or make the domain case-sensitive while it has no links.`;
    case "time_zone":
      return "The time zone is not a time zone. Use a name such as UTC or America/Chicago.";
    case "no_host":
      return "No link of the file is on the short domain of this import. Choose one of the short domains of the file.";
  }
}

/**
 * Why case collisions matter for links that were case-sensitive (Q137): shown with the
 * collisions of a domain that is not case-sensitive.
 */
export function collisionNote(kind: LinkImportKind): string {
  const key = KEY_WORD[kind];
  return `This domain is not case-sensitive, and the ${KEY_WORDS[kind]} of this file are. A domain can become case-sensitive only while it has no links: to keep every ${key}, stop here and make the domain case-sensitive first (Domains and API). Else the old address of a ${key} that is skipped or renamed still works, because CLCK compares slugs without case, and it now goes to the destination of the link that keeps the slug.`;
}

/** What the dry run says about Safe Browsing (Q149). */
export const SAFETY_NOTE =
  "Safe Browsing does not check the links in the import. The daily checks run checks them later. Until its check, an imported link redirects.";

/** Bitly's click numbers cover only the history of the Bitly plan (R82). */
export const BITLY_CLICKS_NOTE =
  'Bitly\'s click numbers cover only the click history of your Bitly plan (30 days to 2 years). They are added to "Clicks, all time" of each link, as clicks from before the import.';

// ---------------------------------------------------------------------------------------
// The CSV of the dry run

/**
 * The URL that the redirect sends a visitor to (before the visitor's own query): the
 * destination with the UTM values that the import moved out of it, as the file had it.
 */
export function fullUrl(row: Pick<PlannedRow, "destination" | "utm">): string | null {
  if (row.destination === null) return null;
  return buildDestination(row.destination, "drop", row.utm, "");
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** The offset that a link has after the import, for the CSV: null when it keeps its number. */
export function offsetAfter(row: PlannedRow): number | null {
  if (row.action === "skip" || row.action === "keep") return null;
  if (row.deleted) return row.action === "match" ? null : 0;
  if (row.action === "match") return row.offset;
  return row.offset ?? 0;
}

/**
 * The CSV form of the dry run: one line for every link of the file (Bitly: one for each link of
 * a row), then the old addresses of case collisions (Q137), the Bitly rows whose click count
 * is not imported, the columns that are not read, the short domains of a Bitly file, and the
 * blockers. Every value goes through shared/csv.ts.
 */
export function linksDryRunCsv(
  dry: Pick<LinksDryRun, "report" | "rows" | "otherAddresses">,
): string {
  const { report, rows } = dry;
  const header = [
    "section",
    "line",
    "key",
    "part",
    "slug",
    "action",
    "reason",
    "destination",
    "title",
    "tags",
    "date_in_file",
    "created_at_utc",
    "clicks_in_file",
    "offset_before",
    "offset_after",
    "goes_to",
  ];
  const empty = (section: string): CsvValue[] => [section, ...header.slice(1).map(() => null)];
  const out: CsvValue[][] = [];
  for (const r of rows) {
    out.push([
      "row",
      r.line,
      r.key,
      r.part,
      r.slug,
      ACTION_TEXT[r.action],
      r.destinationProblem
        ? `${reasonText("invalid_destination", report.kind)} (${r.destinationProblem.reason})`
        : r.reason
          ? reasonText(r.reason, report.kind)
          : r.deleted
            ? "Deleted at Bitly: made as a deleted link, so the slug stays taken."
            : null,
      fullUrl(r) ?? r.destinationProblem?.url ?? null,
      r.title,
      r.tags.length > 0 ? r.tags.join(" ") : null,
      r.dateText,
      iso(r.createdAt),
      r.clicksText,
      r.action === "match" ? r.oldOffset : null,
      offsetAfter(r),
      null,
    ]);
  }
  for (const a of dry.otherAddresses) {
    const line = empty("old_address");
    line[1] = a.line;
    line[2] = a.key;
    line[4] = a.slug;
    line[6] = "The old address goes to the destination of the link that keeps the slug.";
    line[7] = a.from;
    line[15] = a.to;
    out.push(line);
  }
  for (const c of report.clicksNotImported?.items ?? []) {
    const line = empty("click_count_not_imported");
    line[1] = c.line;
    line[2] = c.key;
    line[6] = "No link of this row is imported, so its click count is not imported.";
    line[12] = c.text;
    out.push(line);
  }
  for (const name of report.columns.ignored) {
    const line = empty("column_not_read");
    line[2] = name;
    out.push(line);
  }
  for (const h of report.bitly?.hosts.items ?? []) {
    const line = empty("short_domain");
    line[2] = h.host;
    line[6] = `${h.rows.toLocaleString("en-US")} rows`;
    out.push(line);
  }
  for (const b of report.blockers) {
    const line = empty("blocker");
    line[6] = blockerText(b, report.kind);
    out.push(line);
  }
  return toCsv(header, out);
}
