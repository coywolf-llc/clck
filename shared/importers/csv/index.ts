import { checkTagList, LinkRuleError, TAGS_MAX } from "../../link-rules.ts";
import { slugProblem } from "../../slug.ts";
import { linkBatches } from "../batches.ts";
import { type CsvRecord, readCsv } from "../csv-reader.ts";
import { readIsoTime } from "../dates.ts";
import { emptyUtm, type MappedDestination, mapDestination, mapNote, mapTitle } from "../map.ts";
import { planSlugs, type SlugChoices, type SlugPlanItem } from "../plan.ts";
import { type ClickCounts, kindTarget, offsetFor, ROWS } from "../sql.ts";
import { TimeZone } from "../timezone.ts";
import {
  type DumpInput,
  ImportBlockedError,
  type ImportContext,
  type Importer,
  type ImportLink,
  type ImportSummary,
  type ImportWriter,
  type LinkImportKind,
  type LinkWriteResult,
  type LinkWriteStatus,
} from "../types.ts";
import {
  type BitlyReportPart,
  type CellIssue,
  capped,
  cut,
  type DateSample,
  DEFAULT_ROWS_PER_DAY,
  fullUrl,
  type LinkPart,
  type LinksBlocker,
  type LinksDryRun,
  type LinksDryRunReport,
  LinksFileError,
  type LinksLimits,
  type LinksReportSettings,
  type OffsetChange,
  type OtherAddress,
  type PlannedRow,
  type RowIssue,
  type RowReason,
  SAFETY_HASHES_PER_RUN_FREE,
  safetyRuns,
} from "./report.ts";

/**
 * The generic CSV importer (spec section 15, docs/plan-phase-5.md, section 3 and Task 3, Q133),
 * and the plan of a link-only file that the Bitly importer uses too. It needs no database and
 * no runtime API but `Intl`: the admin runs it in the browser's Web Worker, and the CLI in
 * Node.js. The file is read with the strict reader of shared/importers/csv-reader.ts.
 *
 * The first row is the header. Names are compared without case, with spaces at the ends
 * removed. Only these columns are read; the cells of every other column (an `ip` column, for
 * example) are never read, and the dry run lists the names of those columns:
 *
 * | Column       | Needed | Becomes                                                          |
 * |--------------|--------|------------------------------------------------------------------|
 * | `slug`       | Yes    | The slug. Empty: the row is skipped (`no_slug`), no random slug. |
 * | `destination`| Yes    | The destination, with `utm_*` values moved to the UTM fields.    |
 * | `title`      | No     | The title, cut to 200 characters (counted).                      |
 * | `tags`       | No     | Tags, split at `,` and `;`, lowercase. Over 20, or a bad tag:    |
 * |              |        | the row is skipped (`tags`).                                     |
 * | `created_at` | No     | ISO 8601, in the time zone of the settings when it has no offset.|
 * |              |        | Empty or not readable: null (`no_date`).                         |
 * | `clicks`     | No     | The offset: a whole number from 0 to 10^12. Empty or anything    |
 * |              |        | else: null, keep (`no_clicks`). Never 0 by default.              |
 * | `note`       | No     | The note, cut to 1,000 characters (counted).                     |
 *
 * A row with more or fewer cells than the header is skipped (`columns`), and no cell of it is
 * read. A name two times in the header stops the dry run. The value of a slug, a URL, a date, a
 * number, and a tag is trimmed; a title and a note only at the ends.
 */

export const CSV_COLUMNS = [
  "slug",
  "destination",
  "title",
  "tags",
  "created_at",
  "clicks",
  "note",
] as const;
export type CsvColumn = (typeof CSV_COLUMNS)[number];
export const CSV_NEEDED: readonly CsvColumn[] = ["slug", "destination"];

/** What the error texts say a CSV file needs. */
export const CSV_EXPECTED =
  "A CSV file needs a header row with the columns slug and destination. It can also have the columns title, tags, created_at, clicks, and note, in any order.";

/** The most clicks that a cell can give a link (Q132). */
export const CLICKS_MAX = 1_000_000_000_000;

export interface CsvSettings {
  /** The time zone of a `created_at` value with no offset. Default `UTC`. */
  timeZone: string;
  /** The click-count setting (Q132): `import`, `keep`, or `reset`. */
  clicks: ClickCounts;
  /** "Add tags to links that exist" (Q138). Default off. */
  addTags: boolean;
  choices?: SlugChoices;
}

export const DEFAULT_CSV_SETTINGS: CsvSettings = {
  timeZone: "UTC",
  clicks: "import",
  addTags: false,
  choices: {},
};

/** The header of a file: the column of each name that is read, and the names of the others. */
export interface CsvHeader {
  line: number;
  width: number;
  columns: Partial<Record<CsvColumn, number>>;
  /** The names of the columns that are not read, trimmed and cut to 100 characters. */
  ignored: string[];
}

export interface CsvDetectResult {
  /** The columns that are read, in the order of the file. */
  read: CsvColumn[];
  ignored: string[];
  /** The click-count default (Q132): `import` when the file has a `clicks` column, else `keep`. */
  clicks: ClickCounts;
  hasDates: boolean;
  hasTags: boolean;
}

function header(record: CsvRecord, names: readonly string[]): Map<string, number> {
  // A name two times stops the dry run: which column holds the value would be a guess.
  const first = new Map<string, number>();
  names.forEach((name, i) => {
    if (name === "") return;
    const at = first.get(name);
    if (at !== undefined) {
      throw new LinksFileError(
        "duplicate_column",
        record.line,
        `Columns ${at + 1} and ${i + 1} of the header have the same name. Give each column its own name, or remove one of them.`,
      );
    }
    first.set(name, i);
  });
  return first;
}

/** The header of a generic CSV file. Throws a LinksFileError. */
export function readCsvHeader(record: CsvRecord): CsvHeader {
  const names = record.cells.map((c) => c.trim().toLowerCase());
  const first = header(record, names);
  const columns: Partial<Record<CsvColumn, number>> = {};
  for (const c of CSV_COLUMNS) {
    const i = first.get(c);
    if (i !== undefined) columns[c] = i;
  }
  const missing = CSV_NEEDED.filter((c) => columns[c] === undefined);
  if (missing.length > 0) {
    throw new LinksFileError(
      "missing_columns",
      record.line,
      `The header has no ${missing.join(" column and no ")} column. ${CSV_EXPECTED}`,
    );
  }
  const used = new Set(Object.values(columns));
  const ignored = record.cells
    .map((c, i) => ({ name: c.trim(), i }))
    .filter((c) => !used.has(c.i) && c.name !== "")
    .map((c) => cut(c.name, 100));
  return { line: record.line, width: record.cells.length, columns, ignored };
}

function noHeader(): LinksFileError {
  return new LinksFileError("no_header", null, `The file has no rows. ${CSV_EXPECTED}`);
}

/** The header of the file, and the columns that are read. Throws a CsvError or LinksFileError. */
export async function detect(input: DumpInput): Promise<CsvDetectResult> {
  for await (const record of readCsv(input())) {
    const h = readCsvHeader(record);
    const read = CSV_COLUMNS.filter((c) => h.columns[c] !== undefined).sort(
      (a, b) => (h.columns[a] as number) - (h.columns[b] as number),
    );
    return {
      read,
      ignored: h.ignored,
      clicks: h.columns.clicks === undefined ? "keep" : "import",
      hasDates: h.columns.created_at !== undefined,
      hasTags: h.columns.tags !== undefined,
    };
  }
  throw noHeader();
}

/** A click count of a cell (Q132): a whole number from 0 to 10^12, or null. */
export function readCount(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,13}$/.test(t)) return null;
  const n = Number(t);
  return n <= CLICKS_MAX ? n : null;
}

// ---------------------------------------------------------------------------------------
// The plan of a link-only file (the generic CSV and Bitly)

/** One link of a file, as its importer read it, before the slug plan. */
export interface RowDraft {
  line: number;
  /** The slug or back-half, trimmed. Empty when the row has none, or no cell of it is read. */
  key: string;
  part: LinkPart | null;
  /**
   * The importer skips the row: a reason of its own. With `takesSlug`, the row is planned as a
   * skipped row (its key is taken, so no renamed slug lands on it); else it is not planned.
   */
  dropped: RowReason | null;
  takesSlug: boolean;
  destination: MappedDestination | null;
  /** The URL as the file has it (cut), when it cannot be imported. */
  badUrl: string | null;
  title: string | null;
  titleShortened: boolean;
  note: string | null;
  noteShortened: boolean;
  tags: string[];
  createdAt: number | null;
  atClockChange: boolean;
  dateText: string | null;
  /** The click count of the file for this link, before the setting. */
  clicks: number | null;
  clicksText: string | null;
  deleted: boolean;
  /**
   * Bitly: the other link of the same row, which has the click count of the row (the custom
   * back-half). When the import does not send that link, this one gets the count: the plan
   * decides where the count goes after the slug plan (Phase 5 review, I3).
   */
  countOn?: RowDraft;
}

/** A row that the importer skips before the plan. */
export function droppedDraft(
  line: number,
  key: string,
  part: LinkPart | null,
  reason: RowReason,
): RowDraft {
  return {
    line,
    key,
    part,
    dropped: reason,
    takesSlug: false,
    destination: null,
    badUrl: null,
    title: null,
    titleShortened: false,
    note: null,
    noteShortened: false,
    tags: [],
    createdAt: null,
    atClockChange: false,
    dateText: null,
    clicks: null,
    clicksText: null,
    deleted: false,
  };
}

export interface LinksFileInput {
  kind: LinkImportKind;
  drafts: RowDraft[];
  /** Data rows of the file. */
  dataRows: number;
  columns: { read: string[]; ignored: string[] };
  settings: LinksReportSettings;
  choices: SlugChoices;
  context: ImportContext;
  limits: LinksLimits;
  blockers: Set<LinksBlocker>;
  dates: LinksDryRunReport["dates"];
  /** True when the file has a date column, and a click-count column. */
  hasDates: boolean;
  hasClicks: boolean;
  bitly: BitlyReportPart | null;
}

/**
 * Plans a link-only file: the slug plan of every link, the offsets of the click-count setting,
 * the lists and the counts of the report, the written rows, and the Safe Browsing estimate.
 * The clock of the dry run is in no link: a link without a date has a null date.
 */
export function planLinksFile(f: LinksFileInput): LinksDryRun {
  const { context, settings } = f;
  const own = kindTarget(f.kind);
  if (!own) throw new RangeError("The kind of a link-only import is csv or bitly.");
  const cs = context.caseSensitive;
  const planned = f.drafts.filter((d) => d.dropped === null || d.takesSlug);
  const plan = planSlugs(
    planned.map((d) => ({
      key: d.key,
      destination: d.destination ?? mapDestination(null),
      title: d.title,
      note: d.note,
      deleted: d.deleted,
      skip: d.dropped !== null,
    })),
    f.choices,
    {
      caseSensitive: cs,
      existing: context.existing,
      own: { source: own.source, importKind: own.importKind },
      reservation: context.reservation ?? null,
      // With the click counts set to 0, a link of the run's own kind goes to 0 also when the
      // owner changed its destination in CLCK (I6). Nothing else of that link changes.
      anyDestination: settings.clicks === "reset",
    },
  );
  const itemOf = new Map<RowDraft, SlugPlanItem>();
  planned.forEach((d, i) => {
    itemOf.set(d, plan.items[i] as SlugPlanItem);
  });
  const isSent = (d: RowDraft): boolean => {
    const a = itemOf.get(d)?.action;
    return a === "create" || a === "rename" || a === "match";
  };
  // Where the click count of a Bitly row with a custom back-half goes (I3): to the custom link
  // when the import sends it; else to the other link of the row; and when neither is sent,
  // the dry run lists the row, so no count is lost without a word.
  const countOf = new Map<RowDraft, { clicks: number | null; clicksText: string | null }>();
  const clicksNotImported: CellIssue[] = [];
  for (const d of f.drafts) {
    const custom = d.countOn;
    if (custom === undefined || isSent(custom)) continue;
    if (isSent(d)) {
      countOf.set(d, { clicks: custom.clicks, clicksText: custom.clicksText });
    } else if (!custom.deleted && custom.clicks !== null && custom.clicks > 0) {
      clicksNotImported.push({
        line: custom.line,
        key: cut(custom.key),
        text: custom.clicksText ?? String(custom.clicks),
      });
    }
  }
  const clicksOf = (d: RowDraft): number | null => (countOf.get(d) ?? d).clicks;
  const clicksTextOf = (d: RowDraft): string | null => (countOf.get(d) ?? d).clicksText;

  const rows: PlannedRow[] = f.drafts.map((d) => {
    const item = itemOf.get(d);
    const action = item?.action ?? "skip";
    const slug = item?.slug ?? null;
    const reason: RowReason | null = d.dropped ?? item?.reason ?? null;
    const ok = d.destination?.ok === true ? d.destination : null;
    const existing = action === "match" && slug !== null ? context.existing?.get(slug) : undefined;
    const offset = d.deleted ? 0 : offsetFor(clicksOf(d), settings.clicks);
    return {
      line: d.line,
      key: d.key,
      part: d.part,
      slug,
      action,
      reason,
      destination: ok ? ok.destination : null,
      destinationProblem:
        d.destination && !d.destination.ok
          ? { reason: d.destination.reason, url: d.badUrl ?? "" }
          : null,
      utm: ok ? ok.utm : emptyUtm(),
      title: d.title,
      note: d.note,
      tags: d.tags,
      createdAt: d.createdAt,
      dateText: d.dateText,
      clicksText: clicksTextOf(d),
      offset,
      oldOffset: existing?.offset ?? null,
      deleted: d.deleted,
    };
  });

  // The links that the batches send, and the rows that they write (ROWS of sql.ts).
  const links: ImportLink[] = [];
  // For each link of `links`: a matched link that this import does not change.
  const unchanged: boolean[] = [];
  const offsets: OffsetChange[] = [];
  const tagsOver: LinksDryRunReport["tagsOverLimit"]["items"] = [];
  const newDestinations: string[] = [];
  let tagRows = 0;
  let rowsWritten = 0;
  let tombstones = 0;
  for (const r of rows) {
    if (r.action !== "create" && r.action !== "rename" && r.action !== "match") continue;
    const link: ImportLink = {
      slug: r.slug as string,
      destination: r.destination as string,
      title: r.title,
      utm: r.utm,
      created_at: r.createdAt,
      imported_click_offset: r.offset,
    };
    if (r.note !== null) link.note = r.note;
    if (r.deleted) link.deleted = true;
    else if (r.tags.length > 0) link.tags = r.tags;
    links.push(link);
    unchanged.push(false);
    if (r.action !== "match") {
      if (r.deleted) {
        tombstones += 1;
        rowsWritten += ROWS.newTombstone;
        continue;
      }
      rowsWritten += ROWS.newLink + ROWS.tag * r.tags.length;
      tagRows += r.tags.length;
      newDestinations.push(fullUrl(r) as string);
      continue;
    }
    // A matched tombstone changes nothing. A live matched link: its offset, its date, and
    // (with "Add tags to links that exist") its missing tags, never past 20 (Q138).
    if (r.deleted) {
      unchanged[unchanged.length - 1] = true;
      continue;
    }
    const existing = context.existing?.get(r.slug as string);
    // `reset` and another destination in CLCK: only the count of the link changes (I6).
    const countOnly = r.reason === "other_destination";
    // Nothing to change: the reader of the domain's links gave the value, and it is the same.
    // A value that the reader did not give is never "the same". A link over the tag limit is
    // sent, so the import says which links keep their tags.
    let same =
      (r.offset === null || (existing?.offset !== undefined && r.offset === existing.offset)) &&
      (countOnly ||
        r.createdAt === null ||
        (existing?.createdAt !== undefined && r.createdAt === existing.createdAt));
    if (r.offset !== null && r.offset !== r.oldOffset) {
      rowsWritten += ROWS.changedOffset;
      offsets.push({
        line: r.line,
        key: cut(r.key),
        slug: r.slug as string,
        old: r.oldOffset,
        new: r.offset,
      });
    }
    if (!countOnly && r.createdAt !== null && r.createdAt !== existing?.createdAt) {
      rowsWritten += ROWS.changedCreated;
    }
    if (!countOnly && settings.addTags && r.tags.length > 0) {
      const had = existing?.tags;
      if (had === undefined) {
        same = false;
        rowsWritten += ROWS.tag * r.tags.length;
        tagRows += r.tags.length;
      } else {
        const old = new Set(had);
        const missing = r.tags.filter((t) => !old.has(t));
        if (missing.length > 0) same = false;
        if (old.size + missing.length > TAGS_MAX) {
          tagsOver.push({
            line: r.line,
            key: cut(r.key),
            slug: r.slug as string,
            tags: old.size + missing.length,
          });
        } else {
          rowsWritten += ROWS.tag * missing.length;
          tagRows += missing.length;
        }
      }
    }
    unchanged[unchanged.length - 1] = same;
  }
  const batches = linkBatches(links).length;
  if (links.length > 0) {
    // Each call, then `finish`: its audit row, the call, and the run row a second time.
    rowsWritten += batches * ROWS.call + ROWS.event + ROWS.call + 1;
  }

  const otherAddresses = oldAddresses(rows, context);

  const issues: RowIssue[] = [];
  const noClicks: CellIssue[] = [];
  const noDate: CellIssue[] = [];
  for (const [i, r] of rows.entries()) {
    const d = f.drafts[i] as RowDraft;
    if (r.reason !== null) {
      issues.push({
        line: r.line,
        key: cut(r.key),
        part: r.part,
        action: r.action,
        reason: r.reason,
        slug: r.slug,
      });
    }
    // Only a link that the import sends: a skipped or kept row has its own reason.
    if (r.action !== "create" && r.action !== "rename" && r.action !== "match") continue;
    const text = clicksTextOf(d);
    if (f.hasClicks && clicksOf(d) === null && text !== null && !d.deleted) {
      noClicks.push({ line: r.line, key: cut(r.key), text });
    }
    if (f.hasDates && d.createdAt === null && d.dateText !== null) {
      noDate.push({ line: r.line, key: cut(r.key), text: d.dateText });
    }
  }

  if (plan.unresolvedCollisions) f.blockers.add("case_collisions");
  const rowsPerDay = f.limits.rowsPerDay ?? DEFAULT_ROWS_PER_DAY;
  const hashesPerRun = f.limits.safetyHashesPerRun ?? SAFETY_HASHES_PER_RUN_FREE;
  const safety = safetyRuns(newDestinations, hashesPerRun);
  const count = (a: PlannedRow["action"]) => rows.filter((r) => r.action === a).length;
  const drafts = f.drafts;
  const report: LinksDryRunReport = {
    kind: f.kind,
    version: 1,
    settings,
    columns: f.columns,
    counts: {
      rows: f.dataRows,
      links: rows.length,
      create: count("create"),
      rename: count("rename"),
      match: count("match"),
      keep: count("keep"),
      skip: count("skip"),
      tombstones,
      send: links.length,
      tags: tagRows,
      titlesShortened: drafts.filter((d) => d.dropped === null && d.titleShortened).length,
      notesShortened: drafts.filter((d) => d.dropped === null && d.noteShortened).length,
      noClicks: noClicks.length,
      noDate: noDate.length,
      datesAtClockChange: drafts.filter((d) => d.atClockChange).length,
      offsetChanges: offsets.length,
      tagsOverLimit: tagsOver.length,
      otherAddresses: otherAddresses.length,
      clicksNotImported: clicksNotImported.length,
    },
    rows: capped(issues),
    offsets: capped(offsets),
    noClicks: capped(noClicks),
    noDate: capped(noDate),
    clicksNotImported: capped(clicksNotImported),
    tagsOverLimit: capped(tagsOver),
    collisions: capped(plan.collisions),
    otherAddresses: capped(otherAddresses.map((a) => ({ ...a, key: cut(a.key) }))),
    dates: f.dates,
    bitly: f.bitly,
    writes: {
      rows: rowsWritten,
      rowsPerDay,
      daysOnFreePlan: rowsWritten === 0 ? 0 : Math.ceil(rowsWritten / Math.max(1, rowsPerDay)),
    },
    safety: {
      links: safety.links,
      hashes: safety.hashes,
      hashesPerRun,
      days: safety.runs,
    },
    blockers: [...f.blockers],
  };
  return { report, rows, links, unchanged, otherAddresses, collisions: plan.collisions };
}

/**
 * The old addresses that go to another destination after the import (Q137): a link of the file
 * that is not imported under its own address (skipped, renamed, or kept), whose address then
 * leads to another link. On a domain that is not case-sensitive, this is each key that a case
 * collision skips or renames: CLCK compares without case, so its old address goes to the link
 * that keeps the slug. A key that the domain cannot have as a slug is not an address.
 */
function oldAddresses(rows: readonly PlannedRow[], context: ImportContext): OtherAddress[] {
  const cs = context.caseSensitive;
  // Where each slug of the import leads: the links that the import makes or matches.
  const made = new Map<string, string | null>();
  for (const r of rows) {
    // A link that is matched for its count only keeps the destination that it has in CLCK.
    if (r.reason === "other_destination") continue;
    if ((r.action === "create" || r.action === "rename" || r.action === "match") && r.slug) {
      made.set(r.slug, r.deleted ? null : fullUrl(r));
    }
  }
  const leadsTo = (slug: string): string | null => {
    if (made.has(slug)) return made.get(slug) ?? null;
    const existing = context.existing?.get(slug);
    return existing && !existing.deleted ? existing.destination : null;
  };
  const out: OtherAddress[] = [];
  for (const r of rows) {
    if (r.action === "create" || r.action === "match") continue;
    if (r.reason === "duplicate" || r.key === "" || slugProblem(r.key) !== null) continue;
    if (r.reason === "columns" || r.reason === "other_host" || r.reason === "bad_link") continue;
    const address = cs ? r.key : r.key.toLowerCase();
    const to = leadsTo(address);
    const from = r.deleted ? null : fullUrl(r);
    if (to === null || to === from) continue;
    out.push({ line: r.line, key: r.key, slug: r.action === "rename" ? r.slug : null, from, to });
  }
  return out;
}

/** The first 5 dates of a file, as read. */
export function dateSamples(drafts: readonly RowDraft[]): DateSample[] {
  const out: DateSample[] = [];
  for (const d of drafts) {
    if (out.length >= 5) break;
    if (d.dateText === null || d.dateText === "" || d.part === "custom") continue;
    out.push({
      line: d.line,
      text: d.dateText,
      utc: d.createdAt === null ? null : new Date(d.createdAt).toISOString(),
    });
  }
  return out;
}

/**
 * Writes a dry run: the links in batches of 100 (and under the size of a batch), in the order
 * of the file. A link-only run sends no totals. Refuses a dry run with a blocker.
 *
 * A batch is not sent when the dry run planned every link of it as `match` with nothing to
 * change (`dry.unchanged`): the same offset, the same date, and no tag to add. So a run that
 * goes on the next day does not send the batches that it wrote: each one would cost D1 calls
 * and about 2,800 rows read, for no change, and the reads of a large file would grow with each
 * day of the import (Phase 5 review, I1). Its links count as `matched`. The last batch is
 * always sent: it sets the progress and the status of the run row, and stops an older open run
 * of the same file. A batch with a link that the dry run did not find as imported and the same
 * is sent whole, and the writer finds its other links as `matched`.
 */
export async function writeLinksImport(
  dry: LinksDryRun,
  writer: ImportWriter,
): Promise<ImportSummary> {
  if (dry.report.blockers.length > 0) throw new ImportBlockedError(dry.report.blockers);
  const summary: ImportSummary = {
    links: { created: 0, matched: 0, kept: 0, refused: 0 },
    linkBatches: 0,
    linkBatchesSent: 0,
    totalsBatches: 0,
    totalsBatchesSent: 0,
    totalsRows: 0,
  };
  const batches = linkBatches(dry.links);
  let start = 0;
  for (const [index, links] of batches.entries()) {
    const from = start;
    start += links.length;
    summary.linkBatches += 1;
    if (
      index < batches.length - 1 &&
      dry.unchanged !== undefined &&
      links.every((_, i) => dry.unchanged?.[from + i] === true)
    ) {
      summary.links.matched += links.length;
      continue;
    }
    const results: LinkWriteResult[] = await writer.writeLinks({ index, start: from, links });
    if (results.length !== links.length) {
      throw new Error("The writer must give one result for each link of a batch.");
    }
    results.forEach((r, i) => {
      const sent = links[i] as ImportLink;
      const status: LinkWriteStatus = r.slug === sent.slug ? r.status : "refused";
      summary.links[status] += 1;
    });
    summary.linkBatchesSent += 1;
  }
  return summary;
}

// ---------------------------------------------------------------------------------------
// The generic CSV

/** One data row of a generic CSV file. Only the cells of the columns of the header are read. */
function csvDraft(record: CsvRecord, h: CsvHeader, zone: TimeZone, now: number): RowDraft {
  // A row with another number of cells: every cell can be in the wrong column. None is read.
  if (record.cells.length !== h.width) return droppedDraft(record.line, "", null, "columns");
  const cell = (c: CsvColumn): string | null => {
    const i = h.columns[c];
    return i === undefined ? null : (record.cells[i] as string);
  };
  const key = (cell("slug") ?? "").trim();
  if (key === "") return droppedDraft(record.line, "", null, "no_slug");
  const url = cell("destination");
  const destination = mapDestination(url);
  const title = mapTitle(cell("title"));
  const note = mapNote(cell("note"));
  let tags: string[] = [];
  let dropped: RowReason | null = null;
  const tagText = cell("tags");
  if (tagText !== null) {
    try {
      // A list in one cell, split at `,` and `;` (Q133). The CSV reader read the cell.
      tags = checkTagList(tagText.split(/[,;]/));
    } catch (e) {
      if (!(e instanceof LinkRuleError)) throw e;
      dropped = "tags";
    }
  }
  const dateCell = cell("created_at");
  const dateText = dateCell === null ? null : dateCell.trim();
  const time = dateText ? readIsoTime(dateText, zone, now) : null;
  const clicksCell = cell("clicks");
  const clicksText = clicksCell === null ? null : clicksCell.trim();
  return {
    line: record.line,
    key,
    part: null,
    dropped,
    takesSlug: true,
    destination,
    badUrl: destination.ok ? null : cut((url ?? "").trim()),
    title: title.title,
    titleShortened: title.shortened,
    note: note.note,
    noteShortened: note.shortened,
    tags: dropped === null ? tags : [],
    createdAt: time?.ms ?? null,
    atClockChange: time?.atClockChange ?? false,
    dateText: dateText === null ? null : cut(dateText, 100),
    clicks: clicksText === null ? null : readCount(clicksText),
    clicksText: clicksText === null ? null : cut(clicksText, 100),
    deleted: false,
  };
}

function checkClicks(clicks: unknown): void {
  if (clicks !== "import" && clicks !== "keep" && clicks !== "reset") {
    throw new RangeError("The click-count setting is import, keep, or reset.");
  }
}

/** Reads the file and plans the import. Writes nothing. Throws a CsvError or LinksFileError. */
export async function dryRun(
  input: DumpInput,
  settings: CsvSettings,
  context: ImportContext,
  limits: LinksLimits = {},
): Promise<LinksDryRun> {
  checkClicks(settings.clicks);
  const blockers = new Set<LinksBlocker>();
  const parsed = TimeZone.parse(settings.timeZone);
  if (!parsed) blockers.add("time_zone");
  const zone = parsed ?? (TimeZone.parse("UTC") as TimeZone);
  let h: CsvHeader | null = null;
  const drafts: RowDraft[] = [];
  let dataRows = 0;
  for await (const record of readCsv(input())) {
    if (h === null) {
      h = readCsvHeader(record);
      continue;
    }
    dataRows += 1;
    drafts.push(csvDraft(record, h, zone, context.now));
  }
  if (h === null) throw noHeader();
  const columns = h.columns;
  return planLinksFile({
    kind: "csv",
    drafts,
    dataRows,
    columns: {
      read: CSV_COLUMNS.filter((c) => columns[c] !== undefined),
      ignored: h.ignored,
    },
    settings: {
      caseSensitive: context.caseSensitive,
      clicks: settings.clicks,
      addTags: settings.addTags === true,
      timeZone: settings.timeZone,
      host: null,
      dates: null,
      deleted: null,
    },
    choices: settings.choices ?? {},
    context,
    limits,
    blockers,
    dates: { order: null, decidedBy: null, samples: dateSamples(drafts) },
    hasDates: columns.created_at !== undefined,
    hasClicks: columns.clicks !== undefined,
    bitly: null,
  });
}

/**
 * The settings of a CSV import, for its fingerprint: every setting that changes what the
 * batches send. The clock of the dry run is not one of them.
 */
export function fingerprintSettings(settings: CsvSettings, context: ImportContext): unknown {
  return {
    importer: "csv",
    version: 1,
    timeZone: settings.timeZone,
    clicks: settings.clicks,
    addTags: settings.addTags === true,
    choices: settings.choices ?? {},
    caseSensitive: context.caseSensitive,
  };
}

/** The generic CSV importer: `detect`, `dryRun`, `import`, and `sync`. */
export const csvImporter: Importer<CsvSettings, LinksDryRun, CsvDetectResult> = {
  detect: (input) => detect(input),
  dryRun: (input, settings, context) => dryRun(input, settings, context),
  import: async (input, settings, context, writer) =>
    writeLinksImport(await dryRun(input, settings, context), writer),
  // A newer file of the same links: the same steps. Links match on domain and slug, and a
  // matched link gets only its offset and its date (Q138).
  sync: async (input, settings, context, writer) =>
    writeLinksImport(await dryRun(input, settings, context), writer),
};
