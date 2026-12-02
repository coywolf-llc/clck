import { dayOf } from "../../day.ts";
import { checkLink } from "../../link-rules.ts";
import { normalizeSlug, slugProblem } from "../../slug.ts";
import { linkBatches, totalsBatches } from "../batches.ts";
import { type DumpLimits, readDump, type SqlValue, type TableSpec } from "../mysqldump.ts";
import { TimeZone } from "../timezone.ts";
import {
  type DumpInput,
  ImportBlockedError,
  type ImportContext,
  type Importer,
  type ImportLink,
  type ImportOptions,
  type ImportSummary,
  type ImportWriter,
  type LinkWriteResult,
  type LinkWriteStatus,
} from "../types.ts";
import { ClickAggregator } from "./aggregate.ts";
import { type DetectResult, detect, PREFIX_PATTERN, yourlsTableNames } from "./detect.ts";
import { parseNextId, reservedWithoutLink, type YourlsConvert } from "./keywords.ts";
import {
  clickOffset,
  emptyUtm,
  type MappedDestination,
  mapDestination,
  mapTitle,
  parseCounter,
  type ReadTime,
  readClickTime,
  readUrlTimestamp,
} from "./map.ts";
import { mapActivePlugins } from "./plugins.ts";
import {
  type Blocker,
  type Capped,
  capped,
  type DryRunReport,
  dayText,
  type LinkAction,
  type LinkReason,
  type PlannedLink,
  PROBLEM_TEXT,
  REPORT_LIST_MAX,
  type ReportProblem,
  type ReportProblemCode,
  type TimeSample,
} from "./report.ts";

/**
 * The YOURLS importer (spec section 15, docs/plan-phase-2.md Task 11). It reads a
 * `mysqldump` file of the tables `<prefix>url`, `<prefix>log`, and `<prefix>options`, and
 * plans links and click totals. It needs no database: the admin runs it in the browser
 * and the CLI in Node.js, and each gives the batches to its own writer.
 *
 * The IP columns (`yourls_url.ip`, `yourls_log.ip_address`) are never read: the reader
 * reads only the columns named below, and skips these two by name as well.
 */

export interface YourlsChoices {
  /** Keywords that are reserved paths. Default `skip`. */
  reserved?: "skip" | "rename";
  /** Keywords with characters that CLCK does not allow. Default `skip`. */
  invalid?: "skip" | "rename";
  /**
   * Case collisions on a domain that is not case-sensitive, by the lowercase slug: the
   * keyword that keeps the slug, and what happens to the others.
   */
  caseCollisions?: Record<string, { keep: string; others: "skip" | "rename" }>;
}

export interface YourlsSettings {
  /** The table prefix, for example `yourls_`. */
  prefix: string;
  /** `YOURLS_URL_CONVERT` of the install: 36 (lowercase) or 62. */
  convert: YourlsConvert;
  /** The PHP time zone of YOURLS. YOURLS sets UTC, unless a plugin changed it. */
  phpTimeZone: string;
  /** The session time zone of the YOURLS database. No default (Q67). */
  mysqlTimeZone: string | null;
  /** Device, browser, and OS too (`all`), or referrer host and country only. */
  dims: "basic" | "all";
  choices?: YourlsChoices;
}

export const DEFAULT_SETTINGS: YourlsSettings = {
  prefix: "yourls_",
  convert: 36,
  phpTimeZone: "UTC",
  mysqlTimeZone: null,
  dims: "basic",
  choices: {},
};

export interface YourlsLimits extends Partial<DumpLimits> {
  /** Rows of `yourls_url`. */
  maxLinks?: number;
  /** Counters of the click totals that are held while the log is read. */
  maxEntries?: number;
  /** Rows that the write budget allows in one day, for the days estimate. */
  rowsPerDay?: number;
}

export const DEFAULT_MAX_LINKS = 200_000;
/**
 * About 140 bytes each in V8, so about 400 MB at most in the browser's Web Worker. A log
 * of 400,000 rows with every click on another link-day needs about 1,050,000 (measured).
 * The CLI can pass a larger number.
 */
export const DEFAULT_MAX_ENTRIES = 3_000_000;
/** Before the domain is live there are no clicks, so about 75,000 rows fit in a day (Q64). */
export const DEFAULT_ROWS_PER_DAY = 75_000;

/** Written rows, measured (docs/plan-phase-2.md, section 6). */
export const ROWS_PER_NEW_LINK = 5;
/** `finish`: the `link_totals` row and its index row. */
export const ROWS_PER_FINISHED_LINK = 2;
/** Each call updates the run and `write_usage`. */
export const ROWS_PER_BATCH = 2;

/** The only columns that are read. The IP columns are not in these lists. */
export const URL_COLUMNS = ["keyword", "url", "title", "timestamp", "clicks"] as const;
export const LOG_COLUMNS = [
  "click_time",
  "shorturl",
  "referrer",
  "user_agent",
  "country_code",
] as const;
export const OPTION_COLUMNS = ["option_name", "option_value"] as const;
export const OPTION_NAMES = ["next_id", "active_plugins", "version"] as const;
/** Skipped by name too, whatever the lists above say. */
export const IP_COLUMNS = ["ip", "ip_address"] as const;

/** What the reader reads of each YOURLS table. Nothing else of the dump is decoded. */
export function yourlsTableSpecs(prefix: string): Record<string, TableSpec> {
  const tables = yourlsTableNames(prefix);
  return {
    [tables.url]: { columns: URL_COLUMNS, skip: IP_COLUMNS },
    [tables.log]: { columns: LOG_COLUMNS, skip: IP_COLUMNS },
    [tables.options]: {
      columns: OPTION_COLUMNS,
      skip: IP_COLUMNS,
      filter: { column: "option_name", values: OPTION_NAMES },
    },
  };
}

/**
 * The settings that change the click totals of an import, for its fingerprint. The MySQL
 * time zone is not one of them: it only sets the dates of the links, and a matched link gets
 * its date again. So a second run with the right MySQL time zone is the same import, and it
 * does not need the imported clicks removed first.
 */
export function fingerprintSettings(settings: YourlsSettings, context: ImportContext): unknown {
  return {
    importer: "yourls",
    version: 1,
    prefix: settings.prefix,
    convert: settings.convert,
    phpTimeZone: settings.phpTimeZone,
    dims: settings.dims,
    choices: settings.choices ?? {},
    caseSensitive: context.caseSensitive,
  };
}

/** The dry run: the report, every link of the dump, and the totals for the import. */
export interface YourlsDryRun {
  report: DryRunReport;
  links: PlannedLink[];
  /** The click totals. Read by `writeImport()`. */
  totals: ClickAggregator;
  /**
   * The total rows of every link of the dump, also of a link that is skipped or kept: the
   * positions that `writeImport()` counts, and the `totals_total` of a run. It depends only
   * on the dump and the settings of the fingerprint, not on the links of the domain.
   */
  totalsTotal: number;
}

interface UrlEntry {
  keyword: string;
  destination: MappedDestination;
  /** The first 300 characters of a URL that cannot be imported, for the report. */
  badUrl: string | null;
  title: string | null;
  titleShortened: boolean;
  timestampDump: string | null;
  time: ReadTime | "mysql_time_zone" | null;
  counter: number | null;
}

const SAMPLES = 5;
const DAY_MS = 86_400_000;

function text(row: Record<string, SqlValue>, key: string): string | null {
  const v = row[key];
  return v === undefined ? null : v;
}

/** Reads the dump and plans the import. Writes nothing. */
export async function dryRun(
  input: DumpInput,
  settings: YourlsSettings,
  context: ImportContext,
  limits: YourlsLimits = {},
): Promise<YourlsDryRun> {
  if (!PREFIX_PATTERN.test(settings.prefix)) {
    throw new RangeError("The table prefix can have only letters, digits, _ and $.");
  }
  if (settings.convert !== 36 && settings.convert !== 62) {
    throw new RangeError("YOURLS_URL_CONVERT is 36 or 62.");
  }
  const cs = context.caseSensitive;
  const choices = settings.choices ?? {};
  const blockers = new Set<Blocker>();
  const php = TimeZone.parse(settings.phpTimeZone);
  if (!php) blockers.add("php_time_zone");
  const phpZone = php ?? (TimeZone.parse("UTC") as TimeZone);
  const mysql = settings.mysqlTimeZone === null ? null : TimeZone.parse(settings.mysqlTimeZone);
  if (settings.mysqlTimeZone !== null && !mysql) blockers.add("mysql_time_zone");

  const tables = yourlsTableNames(settings.prefix);
  const maxLinks = limits.maxLinks ?? DEFAULT_MAX_LINKS;
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const aggregator = new ClickAggregator(settings.dims === "all");

  const entries: UrlEntry[] = [];
  const problems: ReportProblem[] = [];
  const samples: { url: TimeSample[]; log: TimeSample[] } = { url: [], log: [] };
  const options = new Map<string, string | null>();
  let urlTableSeen = false;
  let dumpZoneText: string | null = null;
  let dumpZoneOfUrl: string | null = null;
  let stopped = false;
  let logRows = 0;
  let logBadTime = 0;
  let logAtClockChange = 0;
  /**
   * A time that CLCK can store: from 1970 to one day after the run. The write step takes no
   * other time, in the admin and on the command line. A time outside it (a broken clock, a
   * wrong value in the dump) is read as a time that cannot be read, and the report counts it.
   */
  const inRange = (ms: number) => ms >= 0 && ms <= context.now + DAY_MS;

  // A hostile dump can have a problem on every line: keep the first ones, count the rest.
  let problemCount = 0;
  let incomplete = false;
  const addProblem = (code: ReportProblemCode, line: number, table: string | null) => {
    problemCount += 1;
    if (code === "too_many_rows" || code === "unexpected_end") incomplete = true;
    if (code === "two_databases") blockers.add("two_databases");
    if (problems.length < REPORT_LIST_MAX) {
      problems.push({ code, line, table, message: PROBLEM_TEXT[code] });
    }
  };

  const onUrl = (row: Record<string, SqlValue>) => {
    if (entries.length >= maxLinks) {
      if (!stopped) addProblem("too_many_links", 0, tables.url);
      stopped = true;
      return;
    }
    const keyword = text(row, "keyword") ?? "";
    const url = text(row, "url");
    const destination = mapDestination(url);
    const title = mapTitle(text(row, "title"));
    const timestampDump = text(row, "timestamp");
    // `SET TIME_ZONE = 'SYSTEM'` (or a name that is not a zone) is read as no line: the
    // values are in the zone of the server, as YOURLS wrote them.
    const dumpZone = dumpZoneText === null ? null : TimeZone.parse(dumpZoneText);
    if (dumpZone) dumpZoneOfUrl ??= dumpZoneText;
    const asRead = readUrlTimestamp(timestampDump, dumpZone, mysql, phpZone);
    const time =
      typeof asRead === "object" && asRead !== null && !inRange(asRead.ms) ? null : asRead;
    entries.push({
      keyword,
      destination,
      badUrl: destination.ok ? null : (url ?? "").slice(0, 300),
      title: title.title,
      titleShortened: title.shortened,
      timestampDump,
      time,
      counter: parseCounter(text(row, "clicks")),
    });
    if (samples.url.length < SAMPLES) {
      const read = typeof asRead === "object" && asRead !== null ? asRead : null;
      samples.url.push({
        keyword,
        dump: timestampDump,
        read: read?.asRead ?? null,
        utc: read ? new Date(read.ms).toISOString() : null,
      });
    }
  };

  const onLog = (row: Record<string, SqlValue>) => {
    logRows += 1;
    const keyword = text(row, "shorturl") ?? "";
    const asRead = readClickTime(text(row, "click_time"), phpZone);
    if (samples.log.length < SAMPLES) {
      samples.log.push({
        keyword,
        dump: text(row, "click_time"),
        read: asRead?.asRead ?? null,
        utc: asRead ? new Date(asRead.ms).toISOString() : null,
      });
    }
    // A click with a time out of range is not a click total. The counter of its link still
    // has it, so it stays in the starting number of the link.
    const time = asRead && inRange(asRead.ms) ? asRead : null;
    if (!time) {
      logBadTime += 1;
      return;
    }
    if (time.uncertain) logAtClockChange += 1;
    if (aggregator.size >= maxEntries) {
      if (!stopped) addProblem("too_much_data", 0, tables.log);
      stopped = true;
      return;
    }
    // The user agent is read here, for the bot flag (and device, browser, OS), and dropped.
    aggregator.add(keyword, time.ms, dayOf(time.ms), {
      referrer: text(row, "referrer"),
      userAgent: text(row, "user_agent"),
      country: text(row, "country_code"),
    });
  };

  await readDump(input(), {
    tables: yourlsTableSpecs(settings.prefix),
    limits,
    onEvent: (event) => {
      if (stopped) return;
      switch (event.type) {
        case "create":
        case "insert":
          if (event.table === tables.url) urlTableSeen = true;
          break;
        case "time_zone":
          dumpZoneText = event.value;
          break;
        case "row":
          if (event.table === tables.url) onUrl(event.row);
          else if (event.table === tables.log) onLog(event.row);
          else if (event.table === tables.options) {
            options.set(text(event.row, "option_name") ?? "", text(event.row, "option_value"));
          }
          break;
        case "problem":
          addProblem(event.code, event.line, event.table);
          break;
      }
    },
  });

  if (stopped || incomplete) blockers.add("dump_incomplete");
  if (!urlTableSeen) blockers.add("no_url_table");
  if (entries.some((e) => e.time === "mysql_time_zone")) blockers.add("mysql_time_zone");

  const plan = planLinks(entries, aggregator, cs, choices, context);
  if (plan.unresolvedCollisions) blockers.add("case_collisions");

  const report = buildReport({
    settings,
    context,
    entries,
    links: plan.links,
    collisions: plan.collisions,
    aggregator,
    options,
    problems: { total: problemCount, items: problems },
    samples,
    dumpZone: dumpZoneOfUrl,
    logRows,
    logBadTime,
    logAtClockChange,
    blockers: [...blockers],
    rowsPerDay: limits.rowsPerDay ?? DEFAULT_ROWS_PER_DAY,
  });
  let totalsTotal = 0;
  for (const link of plan.links) {
    const totals = aggregator.totals(link.keyword, 0);
    totalsTotal += totals.days.length + totals.dims.length;
  }
  return { report, links: plan.links, totals: aggregator, totalsTotal };
}

interface CollisionGroup {
  slug: string;
  keywords: string[];
  keep: string | null;
  others: "skip" | "rename" | null;
}

/** What happens to each link, in the order of the dump. */
function planLinks(
  entries: UrlEntry[],
  aggregator: ClickAggregator,
  cs: boolean,
  choices: YourlsChoices,
  context: ImportContext,
): { links: PlannedLink[]; collisions: CollisionGroup[]; unresolvedCollisions: boolean } {
  // Every keyword of the dump is taken, also one that is skipped (docs/plan-phase-2.md).
  const taken = new Set<string>();
  const seen = new Set<string>();
  const duplicate = new Set<number>();
  entries.forEach((e, i) => {
    if (seen.has(e.keyword)) duplicate.add(i);
    seen.add(e.keyword);
    taken.add(normalizeSlug(e.keyword, cs));
  });
  const isTaken = (slug: string) => taken.has(slug) || context.existing?.get(slug) !== undefined;

  /**
   * `keyword-1`, `keyword-2`, … : the first that is free and valid. A link of an earlier
   * import of the same keyword (the source `yourls-import` and the same destination) is not
   * taken: the import matches it, so a second import does not make `keyword-2`.
   */
  const rename = (
    keyword: string,
    destination: string,
  ): { slug: string; earlier: boolean } | null => {
    for (let n = 1; n <= 1000; n++) {
      const candidate = `${keyword}-${n}`;
      if (slugProblem(candidate) !== null) return null;
      const slug = normalizeSlug(candidate, cs);
      if (taken.has(slug)) continue;
      const existing = context.existing?.get(slug);
      const earlier =
        existing !== undefined &&
        !existing.deleted &&
        existing.source === "yourls-import" &&
        existing.destination === destination;
      if (!isTaken(slug) || earlier) {
        taken.add(slug);
        return { slug, earlier };
      }
    }
    return null;
  };

  // Case collisions: keywords that can be imported and are the same in lowercase.
  const groups = new Map<string, string[]>();
  if (!cs) {
    entries.forEach((e, i) => {
      if (duplicate.has(i) || !e.destination.ok || slugProblem(e.keyword) !== null) return;
      const key = e.keyword.toLowerCase();
      const list = groups.get(key);
      if (list) list.push(e.keyword);
      else groups.set(key, [e.keyword]);
    });
  }
  const collisions: CollisionGroup[] = [];
  let unresolvedCollisions = false;
  for (const [slug, keywords] of groups) {
    if (keywords.length < 2) continue;
    const choice = choices.caseCollisions?.[slug];
    const ok = choice !== undefined && keywords.includes(choice.keep);
    if (!ok) unresolvedCollisions = true;
    collisions.push({
      slug,
      keywords,
      keep: ok ? choice.keep : null,
      others: ok ? choice.others : null,
    });
  }
  const collisionOf = new Map(collisions.map((c) => [c.slug, c]));

  const links: PlannedLink[] = [];
  entries.forEach((e, i) => {
    let action: LinkAction = "create";
    let reason: LinkReason | null = null;
    let slug: string | null = null;
    let renamed = false;
    const problem = slugProblem(e.keyword);
    const group = !cs && problem === null ? collisionOf.get(e.keyword.toLowerCase()) : undefined;

    if (duplicate.has(i)) {
      action = "skip";
      reason = "duplicate";
    } else if (!e.destination.ok) {
      action = "skip";
      reason = "invalid_destination";
    } else if (problem !== null) {
      reason = problem === "reserved" ? "reserved" : "invalid_slug";
      const choice = (problem === "reserved" ? choices.reserved : choices.invalid) ?? "skip";
      let earlier = false;
      if (choice === "rename") {
        const r = rename(e.keyword, e.destination.destination);
        slug = r?.slug ?? null;
        earlier = r?.earlier ?? false;
        renamed = slug !== null;
        if (!slug) reason = "cannot_rename";
      }
      action = slug ? (earlier ? "match" : "rename") : "skip";
    } else if (group && group.keep !== e.keyword) {
      reason = "case_collision";
      let earlier = false;
      if (group.keep !== null && group.others === "rename") {
        const r = rename(e.keyword, e.destination.destination);
        slug = r?.slug ?? null;
        earlier = r?.earlier ?? false;
        renamed = slug !== null;
        if (!slug) reason = "cannot_rename";
      }
      action = slug ? (earlier ? "match" : "rename") : "skip";
    } else {
      slug = normalizeSlug(e.keyword, cs);
    }

    // A slug that is a CLCK link already. A renamed slug is a free slug, or the link of an
    // earlier import of this keyword (matched above).
    if (slug !== null && !renamed && e.destination.ok) {
      const existing = context.existing?.get(slug);
      if (existing?.deleted) {
        action = "keep";
        reason = "deleted";
      } else if (existing) {
        const same =
          existing.source === "yourls-import" && existing.destination === e.destination.destination;
        action = same ? "match" : "keep";
        reason = same ? null : "other_link";
      }
    }

    const destination = e.destination.ok ? e.destination.destination : null;
    const utm = e.destination.ok ? e.destination.utm : emptyUtm();

    // The last gate: the rules of every link (shared/link-rules.ts).
    if ((action === "create" || action === "rename" || action === "match") && slug !== null) {
      const check = checkLink({ slug, destination: destination ?? "", title: e.title, utm }, cs);
      if (!check.ok) {
        action = "skip";
        reason = "rule";
      }
    }

    const rows = aggregator.rowsOf(e.keyword);
    const counter = e.counter ?? 0;
    const time = typeof e.time === "object" && e.time !== null ? e.time : null;
    links.push({
      keyword: e.keyword,
      slug: action === "skip" ? null : slug,
      action,
      reason,
      destinationProblem: e.destination.ok
        ? null
        : { reason: e.destination.reason, url: e.badUrl ?? "" },
      destination,
      utm,
      title: e.title,
      createdAt: time?.ms ?? aggregator.firstClick(e.keyword) ?? context.now,
      timestampDump: e.timestampDump,
      timestampRead: time?.asRead ?? null,
      counter,
      logRows: rows,
      offset: clickOffset(counter, rows),
    });
  });
  return { links, collisions, unresolvedCollisions };
}

/** A link that the import writes and that gets click totals. */
function imported(link: PlannedLink): boolean {
  return link.action === "create" || link.action === "rename" || link.action === "match";
}

function buildReport(a: {
  settings: YourlsSettings;
  context: ImportContext;
  entries: UrlEntry[];
  links: PlannedLink[];
  collisions: CollisionGroup[];
  aggregator: ClickAggregator;
  options: Map<string, string | null>;
  problems: Capped<ReportProblem>;
  samples: { url: TimeSample[]; log: TimeSample[] };
  dumpZone: string | null;
  logRows: number;
  logBadTime: number;
  logAtClockChange: number;
  blockers: Blocker[];
  rowsPerDay: number;
}): DryRunReport {
  const { links, aggregator } = a;
  const count = (action: LinkAction) => links.filter((l) => l.action === action).length;

  // Rows and days of the links that get totals.
  let logRowsImported = 0;
  let logRowsBots = 0;
  let dayRows = 0;
  let dimRows = 0;
  let newer = 0;
  const days = new Set<number>();
  const keywords = new Set(links.map((l) => l.keyword));
  for (const link of links) {
    if (!imported(link)) continue;
    logRowsImported += link.logRows;
    const totals = aggregator.totals(link.keyword, 0);
    dayRows += totals.days.length;
    dimRows += totals.dims.length;
    for (const d of totals.days) {
      days.add(d.day);
      logRowsBots += d.imported_bots;
    }
    const first = aggregator.firstClick(link.keyword);
    if (link.timestampRead !== null && first !== null && link.createdAt > first) newer += 1;
  }
  let logRowsOrphan = 0;
  const orphans: { keyword: string; rows: number }[] = [];
  for (const keyword of aggregator.keywords()) {
    if (keywords.has(keyword)) continue;
    const rows = aggregator.rowsOf(keyword);
    logRowsOrphan += rows;
    orphans.push({ keyword, rows });
  }
  orphans.sort((x, y) => y.rows - x.rows);
  const logRowsRead = a.logRows - a.logBadTime;
  const sortedDays = [...days].sort((x, y) => x - y);

  const newLinks = links.filter((l) => l.action === "create" || l.action === "rename").length;
  const finished = links.filter(imported).length;
  const totalRows = dayRows + dimRows;
  const batches = Math.ceil(newLinks / 100) + Math.ceil(totalRows / 1000);
  const rows =
    newLinks * ROWS_PER_NEW_LINK +
    totalRows +
    finished * ROWS_PER_FINISHED_LINK +
    days.size +
    batches * ROWS_PER_BATCH;

  const nextId = parseNextId(a.options.get("next_id"));
  const activePlugins = a.options.has("active_plugins")
    ? mapActivePlugins(a.options.get("active_plugins") ?? null)
    : [];
  const version = a.options.get("version");

  return {
    kind: "yourls",
    version: 1,
    yourlsVersion: version && /^[0-9A-Za-z.\-+]{1,20}$/.test(version) ? version : null,
    settings: {
      prefix: a.settings.prefix,
      convert: a.settings.convert,
      phpTimeZone: a.settings.phpTimeZone,
      mysqlTimeZone: a.settings.mysqlTimeZone,
      caseSensitive: a.context.caseSensitive,
      dims: a.settings.dims,
    },
    counts: {
      links: links.length,
      create: count("create"),
      rename: count("rename"),
      match: count("match"),
      keep: count("keep"),
      skip: count("skip"),
      logRows: a.logRows,
      logRowsImported,
      logRowsBots,
      logRowsNotImported: logRowsRead - logRowsImported - logRowsOrphan,
      logRowsOrphan,
      logRowsBadTime: a.logBadTime,
      dayRows,
      dimRows,
      titlesShortened: a.entries.filter((e) => e.titleShortened).length,
    },
    span: {
      first: dayText(sortedDays[0] ?? null),
      last: dayText(sortedDays[sortedDays.length - 1] ?? null),
      days: days.size,
    },
    time: {
      dumpTimeZone: a.dumpZone,
      needsMysqlTimeZone: a.entries.some((e) => e.time === "mysql_time_zone"),
      samples: a.samples,
      linksNewerThanFirstClick: newer,
      atClockChange: {
        timestamp: a.entries.filter((e) => typeof e.time === "object" && e.time?.uncertain).length,
        clickTime: a.logAtClockChange,
      },
      invalid: {
        timestamp: a.entries.filter((e) => e.time === null).length,
        clickTime: a.logBadTime,
      },
    },
    issues: {
      invalidDestinations: capped(
        links
          .filter((l) => l.destinationProblem !== null && l.reason !== "duplicate")
          .map((l) => ({
            keyword: l.keyword,
            reason: l.destinationProblem?.reason ?? "not_url",
            url: l.destinationProblem?.url ?? "",
          })),
      ),
      reservedSlugs: capped(
        links
          .filter(
            (l) =>
              l.reason === "reserved" ||
              (l.reason === "cannot_rename" && slugProblem(l.keyword) === "reserved"),
          )
          .map((l) => ({ keyword: l.keyword, action: l.action, slug: l.slug })),
      ),
      invalidSlugs: capped(
        links
          .filter(
            (l) =>
              l.reason === "invalid_slug" ||
              (l.reason === "cannot_rename" &&
                slugProblem(l.keyword) !== null &&
                slugProblem(l.keyword) !== "reserved"),
          )
          .map((l) => ({ keyword: l.keyword, action: l.action, slug: l.slug })),
      ),
      caseCollisions: capped(a.collisions),
      existing: capped(
        links
          .filter((l) => l.reason === "deleted" || l.reason === "other_link")
          .map((l) => ({
            keyword: l.keyword,
            slug: l.slug ?? "",
            reason: l.reason as "deleted" | "other_link",
          })),
      ),
      counterMismatches: capped(
        links
          .filter((l) => imported(l) && l.counter < l.logRows)
          .map((l) => ({ keyword: l.keyword, counter: l.counter, logRows: l.logRows })),
      ),
      invalidCounters: a.entries.filter((e) => e.counter === null).length,
      orphanKeywords: capped(orphans),
      duplicates: capped(links.filter((l) => l.reason === "duplicate").map((l) => l.keyword)),
    },
    plugins: { readable: activePlugins !== null, items: activePlugins ?? [] },
    sequential: {
      convert: a.settings.convert,
      nextId: nextId === null ? null : nextId.toString(),
      reservedWithoutLink:
        nextId === null
          ? null
          : reservedWithoutLink(nextId, keywords, a.settings.convert).toString(),
    },
    writes: {
      rows,
      rowsPerDay: a.rowsPerDay,
      daysOnFreePlan: rows === 0 ? 0 : Math.ceil(rows / Math.max(1, a.rowsPerDay)),
    },
    problems: a.problems,
    blockers: a.blockers,
  };
}

/** The link that the writer gets for a planned link. */
function importLink(link: PlannedLink): ImportLink {
  return {
    slug: link.slug as string,
    destination: link.destination as string,
    title: link.title,
    utm: link.utm,
    created_at: link.createdAt,
    imported_click_offset: link.offset,
  };
}

/**
 * Writes a dry run: the links in batches of 100, then the totals in batches of 1,000 rows,
 * by link ID, only for links that the writer reports as `created` or `matched`. Refuses a
 * dry run with a blocker. A batch that the run already wrote is skipped with
 * `skipTotalsBatches` or `skipTotalsRows` (links are sent again: the writer finds them as
 * `matched`).
 *
 * The position of a total row (`start` and `end` of a batch, and `skipTotalsRows`) counts the
 * rows of every link of the dump, in the order of the dump: also of a link that is skipped
 * or kept, and of a link that the writer does not report as `created` or `matched`. So the
 * position of a row is the same in every run of the same dump and settings, whatever happened
 * to a link of the domain between two runs. The rows of a link without an ID are counted and
 * not sent.
 */
export async function writeImport(
  dry: YourlsDryRun,
  writer: ImportWriter,
  options: ImportOptions = {},
): Promise<ImportSummary> {
  if (dry.report.blockers.length > 0) throw new ImportBlockedError(dry.report.blockers);
  const planned = dry.links.filter(imported);
  const summary: ImportSummary = {
    links: { created: 0, matched: 0, kept: 0, refused: 0 },
    linkBatches: 0,
    totalsBatches: 0,
    totalsBatchesSent: 0,
    totalsRows: 0,
  };

  const ids = new Map<string, number>();
  const batches = linkBatches(planned.map(importLink));
  let linkStart = 0;
  for (const [index, links] of batches.entries()) {
    const results: LinkWriteResult[] = await writer.writeLinks({ index, start: linkStart, links });
    linkStart += links.length;
    if (results.length !== links.length) {
      throw new Error("The writer must give one result for each link of a batch.");
    }
    results.forEach((r, i) => {
      const sent = links[i] as ImportLink;
      const status: LinkWriteStatus = r.slug === sent.slug ? r.status : "refused";
      summary.links[status] += 1;
      if ((status === "created" || status === "matched") && Number.isSafeInteger(r.id)) {
        ids.set(sent.slug, r.id as number);
      }
    });
    summary.linkBatches += 1;
  }

  const skip = options.skipTotalsBatches ?? 0;
  const skipRows = options.skipTotalsRows ?? 0;
  // 0 is never the ID of a link: the rows of a link without an ID.
  const NO_LINK = 0;
  const linkTotals = function* () {
    for (const link of dry.links) {
      const id = imported(link) ? ids.get(link.slug as string) : undefined;
      yield dry.totals.totals(link.keyword, id ?? NO_LINK);
    }
  };
  for (const batch of totalsBatches(linkTotals())) {
    const index = summary.totalsBatches;
    const start = summary.totalsRows;
    const end = start + batch.days.length + batch.dims.length;
    summary.totalsBatches += 1;
    summary.totalsRows = end;
    if (index < skip || end <= skipRows) continue;
    const days = batch.days.filter((d) => d.link !== NO_LINK);
    const dims = batch.dims.filter((d) => d.link !== NO_LINK);
    if (days.length + dims.length === 0) continue;
    await writer.writeTotals({ index, start, end, days, dims });
    summary.totalsBatchesSent += 1;
  }
  return summary;
}

export type { DetectResult };

/** The YOURLS importer: `detect`, `dryRun`, `import`, and `sync`. */
export const yourlsImporter: Importer<YourlsSettings, YourlsDryRun, DetectResult> = {
  detect: (input) => detect(input),
  dryRun: (input, settings, context) => dryRun(input, settings, context),
  import: async (input, settings, context, writer, options) =>
    writeImport(await dryRun(input, settings, context), writer, options),
  // A newer dump of the same install: the same steps. Links match on domain and slug, and
  // a matched link gets only its new offset (Task 12).
  sync: async (input, settings, context, writer, options) =>
    writeImport(await dryRun(input, settings, context), writer, options),
};
