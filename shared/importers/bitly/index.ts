import {
  dateSamples,
  droppedDraft,
  planLinksFile,
  type RowDraft,
  readCount,
  writeLinksImport,
} from "../csv/index.ts";
import {
  capped,
  cut,
  type LinkPart,
  type LinksBlocker,
  type LinksDryRun,
  LinksFileError,
  type LinksLimits,
} from "../csv/report.ts";
import { CSV_LIMITS, CsvError, readCsv } from "../csv-reader.ts";
import { type DayOrder, DayOrderScan, readBitlyDay } from "../dates.ts";
import { mapDestination, mapTitle } from "../map.ts";
import type { SlugChoices } from "../plan.ts";
import type { ClickCounts } from "../sql.ts";
import type { DumpInput, ImportContext, Importer } from "../types.ts";
import {
  BITLY_FIELD_ORDER,
  type BitlyField,
  type BitlyHeader,
  HEADER_SEARCH_LINES,
  NOT_BITLY_TEXT,
  readBitlyHeader,
  readShortLink,
  type ShortLink,
} from "./columns.ts";

/**
 * The Bitly importer (spec section 15, docs/plan-phase-5.md, section 3 and Task 4, Q135 to
 * Q137). The input is the file of Bitly's "Export all links". No Bitly API is called, and CLCK
 * asks for no Bitly token (Q136). It needs no database: the admin runs it in the browser's Web
 * Worker, and the CLI in Node.js, with the strict reader of shared/importers/csv-reader.ts and
 * the plan of a link-only file of shared/importers/csv/index.ts.
 *
 * - The header row is found in the first 10 lines (shared/importers/bitly/columns.ts). Only
 *   the columns named there are read; the cells of every other column are never read.
 * - A row has full short links (`https://bit.ly/3xYzAbC`, or a branded domain). A link without
 *   a scheme is read the same way. One short domain for a run: the one of the settings, or the
 *   domain's own hostname. Links on another one are skipped and counted (`other_host`).
 * - A row with a custom back-half becomes two links with the same destination, so every old
 *   address goes on to work. The click count goes on the custom one when it is on the short
 *   domain of the run, else on the link (Q132).
 * - A `Deleted` row becomes tombstones (default): each of its back-halves is made as a deleted
 *   link, so its slug stays taken and never redirects. The other choice is "Skip". Such a row
 *   is never made as a live link.
 * - Bitly back-halves are case-sensitive. On a domain that is not case-sensitive, two that
 *   differ only in case are a case collision of the slug plan, and the dry run lists the old
 *   addresses that then go to another destination (Q137). It does not refuse the file.
 * - The date is a day with no time: `M/D/YYYY`, `MM/DD/YYYY`, or `YYYY-MM-DD`, at 12:00 UTC. A
 *   value with a first number over 12 makes the file day first; a file that has both forms
 *   stops the dry run (`DayOrderConflict`). When no value decides, the setting does, and the
 *   dry run shows samples.
 * - The export has no tags and no clicks for each day: a Bitly run is a link-only run.
 */

export interface BitlySettings {
  /** The short domain of the links to import. Null: the domain's own hostname. */
  host: string | null;
  /** The order of a day with slashes when no value of the file decides it. Default month first. */
  dates: DayOrder;
  /** A `Deleted` row: tombstones (default), or skip. Never a live link. */
  deleted: "tombstone" | "skip";
  /** The click-count setting (Q132): `import`, `keep`, or `reset`. */
  clicks: ClickCounts;
  choices?: SlugChoices;
}

export const DEFAULT_BITLY_SETTINGS: BitlySettings = {
  host: null,
  dates: "mdy",
  deleted: "tombstone",
  clicks: "import",
  choices: {},
};

/** The cells of a data row that the importer reads, or null when the row has other cells. */
interface BitlyRow {
  line: number;
  cells: Partial<Record<BitlyField, string>> | null;
}

interface BitlyFile {
  header: BitlyHeader;
  rows: BitlyRow[];
  /** The order of the days that the file shows, or null. Throws a DayOrderConflict. */
  order: DayOrder | null;
}

/** Reads the file: the header row, then only the cells of the columns that are read. */
async function readFile(input: DumpInput): Promise<BitlyFile> {
  let header: BitlyHeader | null = null;
  let before = 0;
  const rows: BitlyRow[] = [];
  const scan = new DayOrderScan();
  // The lines before the header are records too.
  const maxRecords = CSV_LIMITS.dataRows + HEADER_SEARCH_LINES;
  for await (const record of readCsv(input(), { maxRecords })) {
    if (header === null) {
      header = readBitlyHeader(record);
      before += 1;
      if (header === null && before >= HEADER_SEARCH_LINES) {
        throw new LinksFileError("not_bitly", null, NOT_BITLY_TEXT);
      }
      continue;
    }
    if (rows.length >= CSV_LIMITS.dataRows) {
      throw new CsvError("too_many_rows", null, String(CSV_LIMITS.dataRows));
    }
    if (record.cells.length !== header.width) {
      // Every cell can be in the wrong column. None is read.
      rows.push({ line: record.line, cells: null });
      continue;
    }
    const cells: Partial<Record<BitlyField, string>> = {};
    for (const field of BITLY_FIELD_ORDER) {
      const i = header.columns[field];
      if (i !== undefined) cells[field] = record.cells[i] as string;
    }
    if (cells.created !== undefined) scan.add(record.line, cells.created);
    rows.push({ line: record.line, cells });
  }
  if (header === null) throw new LinksFileError("not_bitly", null, NOT_BITLY_TEXT);
  return { header, rows, order: scan.result() };
}

/** The short domain of a run: the setting, else the domain's own hostname. */
export function runHost(settings: Pick<BitlySettings, "host">, context: ImportContext): string {
  return (settings.host ?? context.hostname ?? "").trim().toLowerCase();
}

export interface BitlyDetectResult {
  /** The fields that the file has, and the names of the columns that are not read. */
  read: BitlyField[];
  ignored: string[];
  /** Data rows. */
  rows: number;
  /** Every short domain of the file, with the rows that have a link on it. Most rows first. */
  hosts: { host: string; rows: number }[];
  /** The click-count default (Q132): `import` when the file has a click column, else `keep`. */
  clicks: ClickCounts;
  /** The order of the days that the file shows, or null when no value decides it. */
  dates: DayOrder | null;
}

function hostList(hosts: Map<string, number>): { host: string; rows: number }[] {
  return [...hosts]
    .map(([host, rows]) => ({ host, rows }))
    .sort((a, b) => b.rows - a.rows || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}

/** The short domains of a row (each one time). */
function rowHosts(cells: Partial<Record<BitlyField, string>>): Set<string> {
  const out = new Set<string>();
  for (const field of ["link", "custom"] as const) {
    const text = cells[field]?.trim() ?? "";
    const link = text === "" ? null : readShortLink(text);
    if (link) out.add(link.host);
  }
  return out;
}

/**
 * The header, the short domains, and the order of the days of a file, for the settings.
 * Throws a CsvError, a LinksFileError, or a DayOrderConflict, as the dry run does.
 */
export async function detect(input: DumpInput): Promise<BitlyDetectResult> {
  const file = await readFile(input);
  const hosts = new Map<string, number>();
  for (const row of file.rows) {
    if (row.cells === null) continue;
    for (const host of rowHosts(row.cells)) hosts.set(host, (hosts.get(host) ?? 0) + 1);
  }
  const columns = file.header.columns;
  return {
    read: BITLY_FIELD_ORDER.filter((f) => columns[f] !== undefined),
    ignored: file.header.ignored,
    rows: file.rows.length,
    hosts: hostList(hosts),
    clicks: columns.clicks === undefined ? "keep" : "import",
    dates: file.order,
  };
}

function checkSettings(settings: BitlySettings): void {
  if (settings.clicks !== "import" && settings.clicks !== "keep" && settings.clicks !== "reset") {
    throw new RangeError("The click-count setting is import, keep, or reset.");
  }
  if (settings.dates !== "mdy" && settings.dates !== "dmy") {
    throw new RangeError("The order of the days is mdy or dmy.");
  }
  if (settings.deleted !== "tombstone" && settings.deleted !== "skip") {
    throw new RangeError("A deleted Bitly link is a tombstone or skipped.");
  }
}

/** Reads the file and plans the import. Writes nothing. */
export async function dryRun(
  input: DumpInput,
  settings: BitlySettings,
  context: ImportContext,
  limits: LinksLimits = {},
): Promise<LinksDryRun> {
  checkSettings(settings);
  const file = await readFile(input);
  const host = runHost(settings, context);
  const order = file.order ?? settings.dates;
  const columns = file.header.columns;
  const blockers = new Set<LinksBlocker>();

  const drafts: RowDraft[] = [];
  const hosts = new Map<string, number>();
  const statuses = new Map<string, number>();
  let deletedRows = 0;
  let customRows = 0;
  for (const row of file.rows) {
    const cells = row.cells;
    if (cells === null) {
      drafts.push(droppedDraft(row.line, "", null, "columns"));
      continue;
    }
    for (const h of rowHosts(cells)) hosts.set(h, (hosts.get(h) ?? 0) + 1);
    const status = (cells.status ?? "").trim();
    if (cells.status !== undefined) {
      const key = cut(status, 40);
      statuses.set(key, (statuses.get(key) ?? 0) + 1);
    }
    const deleted = status.toLowerCase() === "deleted";
    const destination = mapDestination(cells.destination ?? null);
    const title = mapTitle(cells.title ?? null);
    const dateText = cells.created === undefined ? null : cells.created.trim();
    const createdAt = dateText ? readBitlyDay(dateText, order, context.now) : null;
    const clicksText = cells.clicks === undefined ? null : cells.clicks.trim();
    const clicks = clicksText === null ? null : readCount(clicksText);

    const linkText = (cells.link ?? "").trim();
    const customText = (cells.custom ?? "").trim();
    const link = linkText === "" ? null : readShortLink(linkText);
    const custom = customText === "" ? null : readShortLink(customText);
    const same = (a: ShortLink | null, b: ShortLink | null) =>
      a !== null && b !== null && a.host === b.host && a.backHalf === b.backHalf;
    // The click count is on the custom back-half when it is on the short domain of the run.
    const countOnCustom = custom?.host === host && !same(link, custom);
    const parts: [LinkPart, string, ShortLink | null][] = [["link", linkText, link]];
    if (customText !== "" && !same(link, custom)) parts.push(["custom", customText, custom]);
    let here = false;
    // The drafts of this row on the short domain of the run, by part.
    const made: Partial<Record<LinkPart, RowDraft>> = {};
    for (const [part, text, short] of parts) {
      if (short === null) {
        drafts.push(droppedDraft(row.line, cut(text), part, "bad_link"));
        continue;
      }
      if (short.host !== host) {
        drafts.push(droppedDraft(row.line, short.backHalf, part, "other_host"));
        continue;
      }
      here = true;
      if (part === "custom") customRows += 1;
      const carries = part === "custom" || !countOnCustom;
      const skipped = deleted && settings.deleted === "skip";
      const draft: RowDraft = {
        line: row.line,
        key: short.backHalf,
        part,
        dropped: skipped ? "deleted_skipped" : null,
        takesSlug: true,
        destination,
        badUrl: destination.ok ? null : cut((cells.destination ?? "").trim()),
        title: title.title,
        titleShortened: title.shortened,
        note: null,
        noteShortened: false,
        tags: [],
        createdAt,
        atClockChange: false,
        dateText: dateText === null ? null : cut(dateText, 100),
        // The other back-half of a row with a custom one gets 0: the count is on one link.
        clicks: carries ? clicks : clicks === null ? null : 0,
        clicksText: carries && clicksText !== null ? cut(clicksText, 100) : null,
        // Deleted at Bitly. With "Skip", the row is skipped, and its old address was dead.
        deleted,
      };
      made[part] = draft;
      drafts.push(draft);
    }
    // The count is on the custom link. When the import does not send that link (a reserved
    // path, a case collision, a slug that is another CLCK link), the plan gives the count to
    // the other link of the row (I3).
    if (made.link && made.custom) made.link.countOn = made.custom;
    if (here && deleted) deletedRows += 1;
  }

  if (host === "" || (file.rows.length > 0 && !hosts.has(host))) blockers.add("no_host");
  return planLinksFile({
    kind: "bitly",
    drafts,
    dataRows: file.rows.length,
    columns: {
      read: BITLY_FIELD_ORDER.filter((f) => columns[f] !== undefined),
      ignored: file.header.ignored,
    },
    settings: {
      caseSensitive: context.caseSensitive,
      clicks: settings.clicks,
      addTags: false,
      timeZone: null,
      host,
      dates: settings.dates,
      deleted: settings.deleted,
    },
    choices: settings.choices ?? {},
    context,
    limits,
    blockers,
    dates: {
      order,
      decidedBy: file.order === null ? "setting" : "file",
      samples: dateSamples(drafts),
    },
    hasDates: columns.created !== undefined,
    hasClicks: columns.clicks !== undefined,
    bitly: {
      hosts: capped(hostList(hosts)),
      host,
      statuses: capped(
        [...statuses].map(([status, rows]) => ({ status, rows })).sort((a, b) => b.rows - a.rows),
      ),
      deletedRows,
      customRows,
      badLinks: drafts.filter((d) => d.dropped === "bad_link").length,
      otherHost: drafts.filter((d) => d.dropped === "other_host").length,
    },
  });
}

/**
 * The settings of a Bitly import, for its fingerprint: every setting that changes what the
 * batches send, with the short domain as the run uses it.
 */
export function fingerprintSettings(settings: BitlySettings, context: ImportContext): unknown {
  return {
    importer: "bitly",
    version: 1,
    host: runHost(settings, context),
    dates: settings.dates,
    deleted: settings.deleted,
    clicks: settings.clicks,
    choices: settings.choices ?? {},
    caseSensitive: context.caseSensitive,
  };
}

/** The Bitly importer: `detect`, `dryRun`, `import`, and `sync`. */
export const bitlyImporter: Importer<BitlySettings, LinksDryRun, BitlyDetectResult> = {
  detect: (input) => detect(input),
  dryRun: (input, settings, context) => dryRun(input, settings, context),
  import: async (input, settings, context, writer) =>
    writeLinksImport(await dryRun(input, settings, context), writer),
  // A newer export of the same account: the same steps. Links match on domain and slug.
  sync: async (input, settings, context, writer) =>
    writeLinksImport(await dryRun(input, settings, context), writer),
};
