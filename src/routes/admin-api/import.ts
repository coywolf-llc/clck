import type { Context } from "hono";
import { isShortHost } from "../../../shared/importers/bitly/columns";
import { LINKS_RUN_REPORT_COUNTS, type LinksRunReport } from "../../../shared/importers/csv/report";
import {
  type CheckedImportLink,
  checkImportLink,
  type ImportLinkInput,
} from "../../../shared/importers/link-row";
import {
  CLEARING,
  type ClickCounts,
  clickCountsOf,
  existingLinksStatement,
  type KindTarget,
  kindTarget,
} from "../../../shared/importers/sql";
import { TimeZone } from "../../../shared/importers/timezone";
import type {
  DayTotal,
  DimTotal,
  ImportDim,
  LinkWriteResult,
} from "../../../shared/importers/types";
import { PREFIX_PATTERN } from "../../../shared/importers/yourls/detect";
import { RUN_REPORT_COUNTS } from "../../../shared/importers/yourls/report";
import { TAGS_MAX } from "../../../shared/link-rules";
import { REFERRER_HOST_MAX } from "../../../shared/referrer";
import { SLUG_MAX_LENGTH } from "../../../shared/slug";
import { logEvent } from "../../auth/events";
import { readConfig } from "../../config";
import {
  findImportRun,
  findOpenRun,
  importHolder,
  listImportRuns,
  listOpenRuns,
  type OpenRunRow,
  yourlsReservation,
} from "../../db/import-runs";
import type { DomainRow, ImportRunRow } from "../../db/types";
import { json, jsonError } from "../../http/errors";
import {
  beginRun,
  ConfirmMismatch,
  clearStep,
  finishRun,
  ImportStop,
  LinkBatchError,
  nextMidnight,
  parseClearCursor,
  parseFinishCursor,
  pauseRun,
  readRunState,
  type StepContext,
  stopRun,
  TotalsBatchError,
  writeLinkBatch,
  writeTotalsBatch,
} from "../../importers/write";
import { onlyKnownFields, ServiceError } from "../../links/service";
import type { AdminApp, AdminEnv } from "./index";
import { readLimitedBody, requireFresh, requireOwner } from "./index";

/**
 * Imports in the admin (docs/plan-phase-2.md, Task 12, Q42, Q54 to Q56, Q64, and
 * docs/plan-phase-5.md, Task 5, Q131, Q132, Q139): a YOURLS dump (`yourls`), a Bitly export
 * (`bitly`), or a CSV file (`csv`). Owner only. The browser reads and parses the file: the
 * file never comes here, so no cell of a column that the importer does not read (an IP
 * column, for example) leaves the owner's computer. The browser sends links (and, for
 * YOURLS, click totals) in batches. The statements are in shared/importers/sql.ts, run by
 * src/importers/write.ts.
 *
 * Starting a run, stopping it, and `clear` need a session younger than 15 minutes and write
 * their audit event first. `clear`, and a start with the click counts set to 0 (`reset`),
 * also need the domain name, typed by the owner and checked here; an empty name never
 * confirms. The start of a CSV or Bitly run, its settings, its report, and every link of a
 * batch are checked with strict lists of keys: an unknown key is `400 unknown_field`.
 */

const LINKS_MAX = 100;
const TOTALS_MAX = 1000;
/** The largest request body of a batch, in bytes. A batch of the browser is far below it. */
const BODY_MAX = 2_000_000;
/** The largest settings of a run, as JSON. */
const SETTINGS_MAX = 1_000_000;
const COLLISIONS_MAX = 20_000;
/** The keys of a link in a batch. */
const LINK_KEYS = [
  "slug",
  "destination",
  "title",
  "note",
  "utm",
  "created_at",
  "imported_click_offset",
  "tags",
  "deleted",
] as const;
const UTM_KEYS = ["source", "medium", "campaign", "term", "content", "extra"] as const;
/** The keys of the start of a CSV or Bitly run, of its settings, and of its report. */
const LINKS_START_KEYS = [
  "kind",
  "fingerprint",
  "settings",
  "report",
  "linksTotal",
  "totalsTotal",
  "confirm",
] as const;
const CSV_SETTING_KEYS = ["timeZone", "clicks", "addTags", "choices", "maxRowsPerDay"] as const;
const BITLY_SETTING_KEYS = [
  "host",
  "dates",
  "deleted",
  "clicks",
  "choices",
  "maxRowsPerDay",
] as const;
const CHOICE_KEYS = ["reserved", "invalid", "caseCollisions"] as const;
const EXISTING_PAGE = 1000;
const DIMS: readonly ImportDim[] = ["referrer_host", "country", "device", "browser", "os"];
/** The counts that a run keeps: the same list as the command-line importer. */
const COUNT_KEYS = RUN_REPORT_COUNTS;

const iso = (ms: number) => new Date(ms).toISOString();

const bad = (message: string, field?: string) =>
  new ServiceError(400, "invalid_request", message, field);

/** A whole number from `min` to `max`, or a 400 error. */
function int(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw bad(`${field} must be a whole number from ${min} to ${max}.`, field);
  }
  return value;
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length > max) {
    throw bad(`${field} must be a text of at most ${max} characters.`, field);
  }
  return value;
}

function nullableText(value: unknown, field: string, max: number): string | null {
  return value === null || value === undefined ? null : text(value, field, max);
}

/** A whole number, or null for null or no value ("keep"). */
function nullableInt(value: unknown, field: string, min: number, max: number): number | null {
  return value === null || value === undefined ? null : int(value, field, min, max);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw bad(`${field} must be an object.`, field);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw bad(`${field} must be a list of at most ${max} items.`, field);
  }
  return value;
}

/**
 * The body of a batch: JSON, at most `BODY_MAX` bytes. A `Content-Length` over the limit is
 * refused before any byte is read, and the read stops at the limit, so a body is never held
 * in memory beyond it.
 */
async function body(request: Request): Promise<Record<string, unknown>> {
  const raw = await readLimitedBody(request, BODY_MAX);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ServiceError(400, "invalid_json", "The request body is not valid JSON.");
  }
  return object(parsed, "body");
}

/** A positive integer ID from the path, or -1 (never a row). */
function idOf(value: string): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function runView(r: ImportRunRow) {
  return {
    ...openRunView(r),
    settings: parseJson(r.settings),
    report: parseJson(r.report),
  };
}

/** A run without its settings and report: the open run that refuses another (Q131). */
function openRunView(r: OpenRunRow) {
  return {
    id: r.id,
    kind: r.kind,
    source: r.source,
    status: r.status,
    fingerprint: r.fingerprint,
    linksTotal: r.links_total,
    linksDone: r.links_done,
    totalsTotal: r.totals_total,
    totalsDone: r.totals_done,
    rowsWritten: r.rows_written,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** The settings of a run (what changes its numbers, and its own daily limit, Q64). */
function parseSettings(value: unknown): Record<string, unknown> {
  const s = object(value, "settings");
  const prefix = text(s.prefix, "settings.prefix", 60);
  if (!PREFIX_PATTERN.test(prefix)) {
    throw bad("The table prefix can have only letters, digits, _ and $.", "settings.prefix");
  }
  if (s.convert !== 36 && s.convert !== 62) {
    throw bad("YOURLS_URL_CONVERT is 36 or 62.", "settings.convert");
  }
  const php = text(s.phpTimeZone, "settings.phpTimeZone", 64);
  if (!TimeZone.parse(php))
    throw bad("The PHP time zone is not a time zone.", "settings.phpTimeZone");
  const mysql = nullableText(s.mysqlTimeZone, "settings.mysqlTimeZone", 64);
  if (mysql !== null && !TimeZone.parse(mysql)) {
    throw bad("The MySQL time zone is not a time zone.", "settings.mysqlTimeZone");
  }
  if (s.dims !== "basic" && s.dims !== "all") throw bad("dims is basic or all.", "settings.dims");
  const choices = s.choices === undefined ? {} : parseChoices(s.choices, false);
  const maxRows = s.maxRowsPerDay === undefined ? 0 : s.maxRowsPerDay;
  return {
    prefix,
    convert: s.convert,
    phpTimeZone: php,
    mysqlTimeZone: mysql,
    dims: s.dims,
    choices,
    maxRowsPerDay: int(maxRows, "settings.maxRowsPerDay", 0, 1_000_000_000),
  };
}

/**
 * The choices of the slug plan (shared/importers/plan.ts). `strict` (a CSV or Bitly run):
 * a key that is not known is `400 unknown_field`. The YOURLS start keeps its Phase 2 form,
 * which reads only the known keys and stores nothing else.
 */
function parseChoices(value: unknown, strict: boolean): Record<string, unknown> {
  const c = object(value, "settings.choices");
  if (strict) onlyKnownFields(c, CHOICE_KEYS);
  const choices: Record<string, unknown> = {};
  for (const key of ["reserved", "invalid"] as const) {
    if (c[key] === undefined) continue;
    if (c[key] !== "skip" && c[key] !== "rename") {
      throw bad(`${key} is skip or rename.`, `settings.choices.${key}`);
    }
    choices[key] = c[key];
  }
  if (c.caseCollisions !== undefined) {
    const groups = object(c.caseCollisions, "settings.choices.caseCollisions");
    const entries = Object.entries(groups);
    if (entries.length > COLLISIONS_MAX) {
      throw bad(
        `At most ${COLLISIONS_MAX.toLocaleString("en-US")} case collisions can be chosen one by one. Make the domain case-sensitive while it has no links, or import with the command line.`,
        "settings.choices.caseCollisions",
      );
    }
    const out: Record<string, { keep: string; others: "skip" | "rename" }> = {};
    for (const [slug, choice] of entries) {
      const g = object(choice, "settings.choices.caseCollisions");
      if (strict) onlyKnownFields(g, ["keep", "others"]);
      const keep = text(g.keep, "settings.choices.caseCollisions", SLUG_MAX_LENGTH);
      if (slug.length > SLUG_MAX_LENGTH || (g.others !== "skip" && g.others !== "rename")) {
        throw bad("A case collision choice is not valid.", "settings.choices.caseCollisions");
      }
      // A key such as `__proto__` is a plain key of the stored JSON, never a prototype.
      Object.defineProperty(out, slug, {
        value: { keep, others: g.others },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    choices.caseCollisions = out;
  }
  return choices;
}

/**
 * The settings of a CSV or Bitly run, with a strict list of keys for each kind (the
 * `CsvSettings` and `BitlySettings` of the importers, and the run's own daily limit, Q64).
 * `clicks` decides the offsets of every batch (Q132), and `addTags` the tags of matched links
 * (Q138): the writer reads both from the stored settings, never from a batch.
 */
function parseLinksSettings(value: unknown, kind: "csv" | "bitly"): Record<string, unknown> {
  const s = object(value, "settings");
  onlyKnownFields(s, kind === "csv" ? CSV_SETTING_KEYS : BITLY_SETTING_KEYS);
  const clicks = s.clicks as ClickCounts;
  if (clicks !== "import" && clicks !== "keep" && clicks !== "reset") {
    throw bad("The click counts are import, keep, or reset.", "settings.clicks");
  }
  const choices = s.choices === undefined ? {} : parseChoices(s.choices, true);
  const maxRowsPerDay = int(s.maxRowsPerDay ?? 0, "settings.maxRowsPerDay", 0, 1_000_000_000);
  if (kind === "csv") {
    const timeZone = text(s.timeZone, "settings.timeZone", 64);
    if (!TimeZone.parse(timeZone))
      throw bad("The time zone is not a time zone.", "settings.timeZone");
    if (typeof s.addTags !== "boolean") {
      throw bad("Add tags to links that exist is true or false.", "settings.addTags");
    }
    return { timeZone, clicks, addTags: s.addTags, choices, maxRowsPerDay };
  }
  const host = nullableText(s.host, "settings.host", 253);
  if (host !== null && !isShortHost(host)) {
    throw bad("The short domain is not a host name.", "settings.host");
  }
  if (s.dates !== "mdy" && s.dates !== "dmy") throw bad("dates is mdy or dmy.", "settings.dates");
  if (s.deleted !== "tombstone" && s.deleted !== "skip") {
    throw bad("deleted is tombstone or skip.", "settings.deleted");
  }
  return { host, dates: s.dates, deleted: s.deleted, clicks, choices, maxRowsPerDay };
}

/**
 * What a CSV or Bitly run keeps of its dry run (`linksRunReport()`): numbers only, with a
 * strict list of keys. No text of the file is stored.
 */
function parseLinksReport(value: unknown): LinksRunReport {
  const r = object(value, "report");
  onlyKnownFields(r, ["counts", "writes", "safety"]);
  const countsIn = object(r.counts, "report.counts");
  onlyKnownFields(countsIn, LINKS_RUN_REPORT_COUNTS);
  const counts = {} as LinksRunReport["counts"];
  for (const key of LINKS_RUN_REPORT_COUNTS) {
    counts[key] = int(countsIn[key], `report.counts.${key}`, 0, 1_000_000_000);
  }
  const writes = object(r.writes, "report.writes");
  onlyKnownFields(writes, ["rows"]);
  const safety = object(r.safety, "report.safety");
  onlyKnownFields(safety, ["days"]);
  return {
    counts,
    writes: { rows: int(writes.rows, "report.writes.rows", 0, 10_000_000_000) },
    safety: { days: int(safety.days, "report.safety.days", 0, 10_000_000) },
  };
}

/**
 * The numbers of the dry run that the run keeps. Only numbers and short fixed texts: no
 * list of the dump (keywords, URLs, titles) is stored.
 */
function parseReport(value: unknown): Record<string, unknown> {
  const r = object(value, "report");
  const countsIn = object(r.counts, "report.counts");
  const counts: Record<string, number> = {};
  for (const key of COUNT_KEYS) {
    counts[key] = int(countsIn[key], `report.counts.${key}`, 0, 1_000_000_000);
  }
  const span = object(r.span, "report.span");
  const day = (v: unknown, field: string) => {
    const t = nullableText(v, field, 10);
    if (t !== null && !/^\d{4}-\d{2}-\d{2}$/.test(t)) throw bad(`${field} is a date.`, field);
    return t;
  };
  const writes = object(r.writes, "report.writes");
  const sequential = object(r.sequential, "report.sequential");
  const number = (v: unknown, field: string) => {
    const t = nullableText(v, field, 30);
    if (t !== null && !/^\d{1,30}$/.test(t)) throw bad(`${field} is a whole number.`, field);
    return t;
  };
  const version = nullableText(r.yourlsVersion, "report.yourlsVersion", 20);
  return {
    yourlsVersion: version !== null && /^[0-9A-Za-z.\-+]{1,20}$/.test(version) ? version : null,
    counts,
    span: {
      first: day(span.first, "report.span.first"),
      last: day(span.last, "report.span.last"),
      days: int(span.days, "report.span.days", 0, 1_000_000),
    },
    writes: { rows: int(writes.rows, "report.writes.rows", 0, 10_000_000_000) },
    sequential: {
      nextId: number(sequential.nextId, "report.sequential.nextId"),
      reservedWithoutLink: number(
        sequential.reservedWithoutLink,
        "report.sequential.reservedWithoutLink",
      ),
    },
  };
}

/** A link of a batch, checked with the link rules, or the rule that it breaks (`refused`). */
type CheckedBatchLink = CheckedImportLink & { sentSlug: string };

/**
 * A link of a batch, with a strict list of keys. `created_at` and `imported_click_offset` can
 * be null ("keep": a new link gets the run's date and 0, a matched link keeps its values).
 * `tags` (at most 20) and `deleted: true` (a tombstone) are for a CSV or Bitly run only; the
 * writer refuses them for a YOURLS run.
 */
function parseLink(value: unknown, domain: DomainRow): CheckedBatchLink {
  const l = object(value, "links");
  onlyKnownFields(l, LINK_KEYS);
  const slug = text(l.slug, "links.slug", 200);
  const destination = text(l.destination, "links.destination", 4096);
  const title = nullableText(l.title, "links.title", 1000);
  const note = nullableText(l.note, "links.note", 2000);
  const createdAt = nullableInt(l.created_at, "links.created_at", 0, Date.now() + 86_400_000);
  const offset = nullableInt(l.imported_click_offset, "links.imported_click_offset", 0, 1e15);
  const utm = l.utm === undefined || l.utm === null ? null : object(l.utm, "links.utm");
  if (utm !== null) onlyKnownFields(utm, UTM_KEYS);
  const tags =
    l.tags === undefined || l.tags === null
      ? null
      : list(l.tags, "links.tags", TAGS_MAX).map((t) => text(t, "links.tags", 200));
  if (l.deleted !== undefined && typeof l.deleted !== "boolean") {
    throw bad("links.deleted is true or false.", "links.deleted");
  }
  // The same rules and the same row as the command-line importer (shared/importers/link-row.ts,
  // which uses shared/link-rules.ts). The slug is stored as the domain stores it: lowercase on
  // a domain that is not case-sensitive. A tag that breaks a tag rule refuses the link.
  const check = checkImportLink(
    {
      slug,
      destination,
      title,
      note,
      utm: utm as ImportLinkInput["utm"],
      created_at: createdAt,
      imported_click_offset: offset,
      tags,
      deleted: l.deleted === true,
    },
    domain.case_sensitive === 1,
  );
  return { ...check, sentSlug: slug };
}

function parseDays(value: unknown, today: number): DayTotal[] {
  return list(value, "days", TOTALS_MAX).map((item) => {
    const d = object(item, "days");
    return {
      link: int(d.link, "days.link", 1, Number.MAX_SAFE_INTEGER),
      day: int(d.day, "days.day", 0, today + 1),
      imported: int(d.imported, "days.imported", 0, 1_000_000_000),
      imported_bots: int(d.imported_bots, "days.imported_bots", 0, 1_000_000_000),
    };
  });
}

function parseDims(value: unknown, today: number): DimTotal[] {
  return list(value, "dims", TOTALS_MAX).map((item) => {
    const d = object(item, "dims");
    const dim = d.dim as ImportDim;
    if (!DIMS.includes(dim)) throw bad("dims.dim is not a breakdown.", "dims.dim");
    return {
      link: int(d.link, "dims.link", 1, Number.MAX_SAFE_INTEGER),
      day: int(d.day, "dims.day", 0, today + 1),
      dim,
      value: text(d.value, "dims.value", REFERRER_HOST_MAX),
      imported: int(d.imported, "dims.imported", 0, 1_000_000_000),
    };
  });
}

/**
 * The answer for a step that did not write. `wrongKind` is the answer of the route for a run
 * of another kind (`no_totals`, `no_clear`).
 */
function stopResponse(
  stop: ImportStop,
  wrongKind: { code: string; message: string } = {
    code: "wrong_kind",
    message: "This step is not for an import of this kind.",
  },
): Response {
  switch (stop.problem) {
    case "no_run":
      return jsonError(404, "not_found", "There is no such import run.");
    case "wrong_kind":
      return jsonError(400, wrongKind.code, wrongKind.message);
    case "import_open":
      return jsonError(
        409,
        "import_open",
        "Another import of this domain is open. Finish it or stop it first. Nothing of this batch was written.",
      );
    case "clearing":
      return jsonError(
        409,
        "import_clearing",
        "The imported clicks of the YOURLS import are being removed. This import goes on when that is done. Nothing of this batch was written.",
      );
    case "not_open":
      return jsonError(
        409,
        "run_closed",
        "This import is finished, stopped, or cleared. Choose the file again to start a new one.",
      );
    case "clear_needed":
      return jsonError(
        409,
        "clear_needed",
        "This domain holds the clicks of another import. Remove them first.",
      );
    case "bad_cursor":
      return jsonError(400, "invalid_cursor", "The position of the step is not valid.");
    case "budget": {
      const at = stop.retryAt ?? nextMidnight(Date.now());
      return json(
        {
          error: {
            code: "budget_reached",
            message: "Today's limit is reached. Come back tomorrow and select Resume.",
            retryAt: iso(at),
          },
        },
        429,
        { "Retry-After": String(Math.max(1, Math.ceil((at - Date.now()) / 1000))) },
      );
    }
  }
}

function stepContext(c: Context<AdminEnv>, runId: number): StepContext {
  return {
    db: c.env.DB,
    config: readConfig(c.env),
    now: Date.now(),
    domainId: c.get("domain").id,
    runId,
  };
}

/**
 * Runs a write step. A step that the budget stops pauses the run (a small write of the admin,
 * inside the reserve), and the answer is 429 with the next 00:00 UTC.
 */
async function step(
  ctx: StepContext,
  run: () => Promise<Response>,
  pauseOnBudget = true,
  wrongKind?: { code: string; message: string },
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ImportStop)) throw error;
    if (error.problem === "budget" && pauseOnBudget) await pauseRun(ctx);
    return stopResponse(error, wrongKind);
  }
}

/** A link-only run has no click totals. */
const NO_TOTALS = {
  code: "no_totals",
  message: "A CSV or Bitly import has no click totals.",
};

/**
 * `clear` removes the numbers of the YOURLS import only. A CSV or Bitly import has its own
 * way back: run the file again with the click counts set to 0 (Q132).
 */
const NO_CLEAR = {
  code: "no_clear",
  message:
    "Remove imported clicks is for the YOURLS import only. To set the click counts of a CSV or Bitly import to 0, import the file again with the click counts set to 0.",
};

/** What the start of a run of each kind keeps. */
interface StartParts {
  settings: Record<string, unknown>;
  report: unknown;
  totalsTotal: number;
  nextId: string | null;
  convert: 36 | 62;
}

/** The start of a YOURLS run: its Phase 2 form. */
function yourlsStart(b: Record<string, unknown>): StartParts {
  const settings = parseSettings(b.settings);
  const report = parseReport(b.report);
  return {
    settings,
    report,
    totalsTotal: int(b.totalsTotal, "totalsTotal", 0, 1_000_000_000),
    nextId: (report.sequential as { nextId: string | null }).nextId,
    convert: settings.convert as 36 | 62,
  };
}

/** The start of a CSV or Bitly run: strict keys, no click totals, no YOURLS numbers. */
function linksStart(b: Record<string, unknown>, target: Readonly<KindTarget>): StartParts {
  const kind = target.kind === "bitly" ? "bitly" : "csv";
  return {
    settings: parseLinksSettings(b.settings, kind),
    report: parseLinksReport(b.report),
    // A link-only run has no click totals (Q131): only 0 is a valid number.
    totalsTotal: int(b.totalsTotal, "totalsTotal", 0, 0),
    nextId: null,
    convert: 36,
  };
}

export function importRoutes(app: AdminApp): void {
  // manageRoutes() has checked the session and the access to the domain. Import is for the
  // owner only (Q65 and Task 9).
  app.use("/domains/:domainId/import/*", requireOwner);

  // The domain's links for the dry run, by slug: the ID, slug, destination, source, deleted,
  // the import kind, the offset, and `created_at`. With `tags=1` also the tags of a link with
  // an import kind (the only links that a CSV or Bitly run can match): the admin asks for them
  // only for a CSV dry run with "Add tags to links that exist", because each tag is one more
  // row read. Owner only, like every import route.
  app.get("/domains/:domainId/import/links", async (c) => {
    const domain = c.get("domain");
    const after = c.req.query("after") ?? "";
    if (after.length > SLUG_MAX_LENGTH)
      return jsonError(400, "invalid_cursor", "after is too long.");
    const withTags = c.req.query("tags");
    if (withTags !== undefined && withTags !== "1" && withTags !== "0") {
      return jsonError(400, "invalid_request", "tags is 1 or 0.");
    }
    const s = existingLinksStatement(domain.id, after, EXISTING_PAGE + 1, {
      tags: withTags === "1",
    });
    const rows = (
      await c.env.DB.prepare(s.sql)
        .bind(...s.params)
        .all<{
          id: number;
          slug: string;
          destination: string;
          source: string;
          deleted: number;
          import_kind: string | null;
          offset: number;
          created_at: number;
          tags: string | null;
        }>()
    ).results;
    const page = rows.slice(0, EXISTING_PAGE);
    return json({
      links: page.map((r) => {
        const tags = r.tags === null ? null : (parseJson(r.tags) as string[] | null);
        return {
          id: r.id,
          slug: r.slug,
          destination: r.destination,
          source: r.source,
          deleted: r.deleted === 1,
          importKind: r.import_kind,
          offset: r.offset,
          createdAt: r.created_at,
          ...(Array.isArray(tags) ? { tags } : {}),
        };
      }),
      next: rows.length > EXISTING_PAGE ? (page[page.length - 1]?.slug ?? null) : null,
    });
  });

  // The runs of the domain, the import that the domain holds, today's budget, and the YOURLS
  // keyword numbers of the domain (Q54): the dry run of a CSV or Bitly file skips a slug that
  // YOURLS gave out and that is not a link.
  app.get("/domains/:domainId/import/runs", async (c) => {
    const domain = c.get("domain");
    const ctx = stepContext(c, 0);
    const [runs, state, reservation] = await Promise.all([
      listImportRuns(c.env.DB, domain.id),
      readRunState(ctx),
      yourlsReservation(c.env.DB, domain.id),
    ]);
    const holder = state.holder;
    const holderRun =
      holder === null || holder === CLEARING
        ? null
        : (runs.find((r) => r.fingerprint === holder && r.status !== "cleared") ?? null);
    const config = readConfig(c.env);
    return json({
      runs: runs.map(runView),
      holder: {
        state: holder === null ? "none" : holder === CLEARING ? "clearing" : "import",
        runId: holderRun?.id ?? null,
      },
      budget: {
        allowed: config.d1WriteBudget === 0 ? null : Math.max(0, Math.floor(state.allowed)),
        resetsAt: iso(nextMidnight(ctx.now)),
      },
      yourls: reservation
        ? { nextId: reservation.nextId.toString(), convert: reservation.convert }
        : null,
    });
  });

  app.get("/domains/:domainId/import/runs/:runId", async (c) => {
    const run = await findImportRun(c.env.DB, c.get("domain").id, idOf(c.req.param("runId")));
    if (!run) return jsonError(404, "not_found", "There is no such import run.");
    return json({ run: runView(run) });
  });

  // Starts a run, or returns the open run with the same fingerprint and kind (resume). While
  // another run with another fingerprint is open, nothing is written: `409 import_open` with
  // that run (Q131). The owner finishes it or stops it. The audit rows come first
  // (`beginRun`): `import_offsets_reset` for the click counts `reset` (the typed domain name,
  // Q132), then `import_started`, then the run row. A CSV or Bitly run never stores YOURLS
  // keyword numbers (`nextId` is null) and has no click totals (`totalsTotal` is 0).
  app.post("/domains/:domainId/import/runs", requireFresh, async (c) => {
    const domain = c.get("domain");
    const b = await body(c.req.raw);
    const target = kindTarget(typeof b.kind === "string" ? b.kind : null);
    if (!target) {
      return jsonError(400, "invalid_kind", "The importer is yourls, bitly, or csv.");
    }
    if (target.linkOnly) onlyKnownFields(b, LINKS_START_KEYS);
    const fingerprint = typeof b.fingerprint === "string" ? b.fingerprint : "";
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
      return jsonError(400, "invalid_fingerprint", "The fingerprint is not valid.");
    }
    const start = target.linkOnly ? linksStart(b, target) : yourlsStart(b);
    const settingsJson = JSON.stringify(start.settings);
    if (settingsJson.length > SETTINGS_MAX) {
      return jsonError(413, "too_large", "The settings are too large.");
    }
    const linksTotal = int(b.linksTotal, "linksTotal", 0, 10_000_000);
    // The typed domain name of `reset` is checked before anything is read or written.
    const confirm = nullableText(b.confirm, "confirm", 300);
    if (clickCountsOf(settingsJson) === "reset") {
      const typed = (confirm ?? "").trim();
      if (typed === "" || typed !== domain.hostname) {
        return jsonError(400, "confirm_mismatch", `To confirm, type ${domain.hostname} exactly.`);
      }
    }
    const holder = target.linkOnly ? null : await importHolder(c.env.DB, domain.id);
    // A link-only run never needs `clear`: it does not use the holder (Q131).
    const needsClear = (run: ImportRunRow) =>
      !target.linkOnly && holder !== null && holder !== run.fingerprint;

    const open = await findOpenRun(c.env.DB, domain.id, fingerprint);
    if (open && open.kind === target.kind) {
      return json({ run: runView(open), needsClear: needsClear(open), resumed: true });
    }
    const other = open ?? (await listOpenRuns(c.env.DB, domain.id))[0];
    if (other) {
      return json(
        {
          error: {
            code: "import_open",
            message:
              "Another import of this domain is open. Finish it first (choose its file with the same settings, and select Resume the import), or stop it. Nothing was written.",
          },
          run: openRunView(other),
        },
        409,
      );
    }

    const session = c.get("session");
    let run: ImportRunRow;
    try {
      run = await beginRun(
        c.env.DB,
        {
          domainId: domain.id,
          kind: target.kind,
          source: "admin",
          fingerprint,
          settingsJson,
          reportJson: JSON.stringify(start.report),
          linksTotal,
          totalsTotal: start.totalsTotal,
          createdBy: session.user_id,
          now: Date.now(),
          nextId: start.nextId,
          convert: start.convert,
        },
        { hostname: domain.hostname, userId: session.user_id, ua: c.get("ua"), confirm },
      );
    } catch (error) {
      if (error instanceof ConfirmMismatch) {
        return jsonError(400, "confirm_mismatch", error.message);
      }
      throw error;
    }
    return json({ run: runView(run), needsClear: needsClear(run), resumed: false }, 201);
  });

  // Stops an open run of any kind ("Stop this import", Q131): a fresh session, and the
  // `import_stopped` audit row before the status changes. A stopped run takes no batch. Its
  // links stay; the same file and settings again start a new run that matches them.
  app.post("/domains/:domainId/import/runs/:runId/stop", requireFresh, async (c) => {
    const domain = c.get("domain");
    onlyKnownFields(await body(c.req.raw), []);
    const runId = idOf(c.req.param("runId"));
    const run = await findImportRun(c.env.DB, domain.id, runId);
    if (!run) return jsonError(404, "not_found", "There is no such import run.");
    const stopped = await stopRun(
      c.env.DB,
      { domainId: domain.id, runId, now: Date.now() },
      { userId: c.get("session").user_id, ua: c.get("ua") },
    );
    if (!stopped) {
      return jsonError(
        409,
        "run_closed",
        "This import is not open: it is finished, stopped, or cleared. Nothing changed.",
      );
    }
    const after = await findImportRun(c.env.DB, domain.id, runId);
    return json({ run: runView(after ?? run) });
  });

  // At most 100 links, checked with the rules of the links service.
  app.post("/domains/:domainId/import/runs/:runId/links", async (c) => {
    const domain = c.get("domain");
    const ctx = stepContext(c, idOf(c.req.param("runId")));
    const b = await body(c.req.raw);
    const start = int(b.start, "start", 0, 10_000_000);
    const sent = list(b.links, "links", LINKS_MAX);
    const checked = sent.map((l) => parseLink(l, domain));
    const slugs = new Set<string>();
    for (const l of checked) {
      if (!l.ok) continue;
      if (slugs.has(l.link.slug)) {
        return jsonError(400, "duplicate_slug", "A slug is twice in the batch.");
      }
      slugs.add(l.link.slug);
    }
    const ok = checked.flatMap((l) => (l.ok ? [l.link] : []));
    return step(ctx, async () => {
      let written: LinkWriteResult[] = [];
      try {
        if (ok.length > 0) {
          written = await writeLinkBatch(ctx, ok, start + sent.length, c.get("session").user_id);
        }
      } catch (error) {
        if (error instanceof LinkBatchError) throw bad(error.message, "links");
        throw error;
      }
      const bySlug = new Map(written.map((r) => [r.slug, r]));
      // One result for each link sent, in order, with the slug as it was sent.
      return json({
        results: checked.map((l) => {
          if (!l.ok) {
            return {
              slug: l.sentSlug,
              id: null,
              status: "refused" as const,
              code: l.code,
              field: l.field,
              message: l.message,
            };
          }
          const r = bySlug.get(l.link.slug);
          // A matched link that keeps its tags, because it would have more than 20 (Q138).
          return {
            slug: l.sentSlug,
            id: r?.id ?? null,
            status: r?.status ?? "kept",
            ...(r?.tagsOverLimit ? { tagsOverLimit: true } : {}),
          };
        }),
      });
    });
  });

  // At most 1,000 rows of daily totals, by link ID.
  app.post("/domains/:domainId/import/runs/:runId/totals", async (c) => {
    const ctx = stepContext(c, idOf(c.req.param("runId")));
    const b = await body(c.req.raw);
    const today = Math.floor(ctx.now / 86_400_000);
    const start = int(b.start, "start", 0, 1_000_000_000);
    const days = parseDays(b.days ?? [], today);
    const dims = parseDims(b.dims ?? [], today);
    if (days.length + dims.length > TOTALS_MAX) {
      return jsonError(400, "too_many_rows", `A batch has at most ${TOTALS_MAX} rows.`);
    }
    // The position after the batch. The browser counts the rows of every planned link, also
    // of a link that got no ID (they are not in the batch), so `end` can be past the rows sent.
    const sent = start + days.length + dims.length;
    const end = b.end === undefined ? sent : int(b.end, "end", sent, 1_000_000_000);
    return step(
      ctx,
      async () => {
        try {
          await writeTotalsBatch(ctx, days, dims, end);
        } catch (error) {
          if (error instanceof TotalsBatchError) throw bad(error.message, "days");
          throw error;
        }
        return json({ ok: true });
      },
      true,
      NO_TOTALS,
    );
  });

  // Computes the imported totals again, in steps. The last step marks the run as done. A
  // link-only run ends in its first step (no cursor).
  app.post("/domains/:domainId/import/runs/:runId/finish", async (c) => {
    const ctx = stepContext(c, idOf(c.req.param("runId")));
    const b = await body(c.req.raw);
    return step(ctx, async () => {
      const result = await finishRun(ctx, parseFinishCursor(b.cursor), {
        userId: c.get("session").user_id,
        ua: c.get("ua"),
      });
      return json(result);
    });
  });

  // Sets the imported numbers of the domain to 0, in steps (Q56: also "Remove imported
  // clicks"). The owner types the domain name; an empty name never confirms. The audit
  // event comes before the first step.
  app.post("/domains/:domainId/import/runs/:runId/clear", requireFresh, async (c) => {
    const domain = c.get("domain");
    const ctx = stepContext(c, idOf(c.req.param("runId")));
    const b = await body(c.req.raw);
    const typed = typeof b.confirm === "string" ? b.confirm.trim() : "";
    if (typed === "" || typed !== domain.hostname) {
      return jsonError(400, "confirm_mismatch", `To confirm, type ${domain.hostname} exactly.`);
    }
    return step(
      ctx,
      async () => {
        const cursor = parseClearCursor(b.cursor);
        if (cursor.phase === "start") {
          const run = await findImportRun(c.env.DB, domain.id, ctx.runId);
          if (!run) throw new ImportStop("no_run");
          // Before the audit event: a link-only run has no `clear` (Q132).
          if (run.kind !== "yourls") throw new ImportStop("wrong_kind");
          await logEvent(
            c.env.DB,
            c.get("session").user_id,
            "import_cleared",
            c.get("ua"),
            ctx.now,
            domain.hostname,
          );
        }
        return json(await clearStep(ctx, cursor));
      },
      false,
      NO_CLEAR,
    );
  });
}
