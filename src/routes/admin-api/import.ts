import type { Context } from "hono";
import {
  type CheckedImportLink,
  checkImportLink,
  type ImportLinkInput,
} from "../../../shared/importers/link-row";
import { CLEARING, existingLinksStatement } from "../../../shared/importers/sql";
import { TimeZone } from "../../../shared/importers/timezone";
import type { DayTotal, DimTotal, ImportDim } from "../../../shared/importers/types";
import { PREFIX_PATTERN } from "../../../shared/importers/yourls/detect";
import { RUN_REPORT_COUNTS } from "../../../shared/importers/yourls/report";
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
} from "../../db/import-runs";
import type { DomainRow, ImportRunRow } from "../../db/types";
import { json, jsonError } from "../../http/errors";
import {
  clearStep,
  finishRun,
  ImportStop,
  nextMidnight,
  parseClearCursor,
  parseFinishCursor,
  pauseRun,
  readRunState,
  type StepContext,
  startRun,
  TotalsBatchError,
  writeLinkBatch,
  writeTotalsBatch,
} from "../../importers/write";
import { ServiceError } from "../../links/service";
import type { AdminApp, AdminEnv } from "./index";
import { readLimitedBody, requireFresh, requireOwner } from "./index";

/**
 * YOURLS import in the admin (docs/plan-phase-2.md, Task 12, Q42, Q54 to Q56, Q64). Owner
 * only. The browser reads and parses the dump: the file never comes here, so the IP columns
 * never leave the owner's computer. The browser sends links and click totals in batches.
 * The statements are in shared/importers/sql.ts, run by src/importers/write.ts.
 *
 * Starting a run and `clear` need a session younger than 15 minutes and write their audit
 * event first. `clear` also needs the domain name, typed by the owner and checked here.
 */

const LINKS_MAX = 100;
const TOTALS_MAX = 1000;
/** The largest request body of a batch, in bytes. A batch of the browser is far below it. */
const BODY_MAX = 2_000_000;
/** The largest settings of a run, as JSON. */
const SETTINGS_MAX = 1_000_000;
const COLLISIONS_MAX = 20_000;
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
  const choices: Record<string, unknown> = {};
  if (s.choices !== undefined) {
    const c = object(s.choices, "settings.choices");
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
        const keep = text(g.keep, "settings.choices.caseCollisions", SLUG_MAX_LENGTH);
        if (slug.length > SLUG_MAX_LENGTH || (g.others !== "skip" && g.others !== "rename")) {
          throw bad("A case collision choice is not valid.", "settings.choices.caseCollisions");
        }
        out[slug] = { keep, others: g.others };
      }
      choices.caseCollisions = out;
    }
  }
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

function parseLink(value: unknown, domain: DomainRow): CheckedBatchLink {
  const l = object(value, "links");
  const slug = text(l.slug, "links.slug", 200);
  const destination = text(l.destination, "links.destination", 4096);
  const title = nullableText(l.title, "links.title", 1000);
  const note = nullableText(l.note, "links.note", 2000);
  const createdAt = int(l.created_at, "links.created_at", 0, Date.now() + 86_400_000);
  const offset = int(l.imported_click_offset, "links.imported_click_offset", 0, 1e15);
  const utm = l.utm === undefined || l.utm === null ? null : object(l.utm, "links.utm");
  // The same rules and the same row as the command-line importer (shared/importers/link-row.ts,
  // which uses shared/link-rules.ts). The slug is stored as the domain stores it: lowercase on
  // a domain that is not case-sensitive.
  const check = checkImportLink(
    {
      slug,
      destination,
      title,
      note,
      utm: utm as ImportLinkInput["utm"],
      created_at: createdAt,
      imported_click_offset: offset,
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
        "Another import of this domain is open. Finish it first. Nothing of this batch was written.",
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

export function importRoutes(app: AdminApp): void {
  // manageRoutes() has checked the session and the access to the domain. Import is for the
  // owner only (Q65 and Task 9).
  app.use("/domains/:domainId/import/*", requireOwner);

  // The domain's links for the dry run: slug, destination, source, and deleted. By slug.
  app.get("/domains/:domainId/import/links", async (c) => {
    const domain = c.get("domain");
    const after = c.req.query("after") ?? "";
    if (after.length > SLUG_MAX_LENGTH)
      return jsonError(400, "invalid_cursor", "after is too long.");
    const s = existingLinksStatement(domain.id, after, EXISTING_PAGE + 1);
    const rows = (
      await c.env.DB.prepare(s.sql)
        .bind(...s.params)
        .all<{ slug: string; destination: string; source: string; deleted: number }>()
    ).results;
    const page = rows.slice(0, EXISTING_PAGE);
    return json({
      links: page.map((r) => ({
        slug: r.slug,
        destination: r.destination,
        source: r.source,
        deleted: r.deleted === 1,
      })),
      next: rows.length > EXISTING_PAGE ? (page[page.length - 1]?.slug ?? null) : null,
    });
  });

  // The runs of the domain, the import that the domain holds, and today's budget.
  app.get("/domains/:domainId/import/runs", async (c) => {
    const domain = c.get("domain");
    const ctx = stepContext(c, 0);
    const [runs, state] = await Promise.all([
      listImportRuns(c.env.DB, domain.id),
      readRunState(ctx),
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
    });
  });

  app.get("/domains/:domainId/import/runs/:runId", async (c) => {
    const run = await findImportRun(c.env.DB, c.get("domain").id, idOf(c.req.param("runId")));
    if (!run) return jsonError(404, "not_found", "There is no such import run.");
    return json({ run: runView(run) });
  });

  // Starts a run, or returns the open run with the same fingerprint (resume). The audit
  // event comes first. While another run with another fingerprint is open, nothing is
  // written: `409 import_open` with that run (Q131). The owner finishes it or stops it.
  app.post("/domains/:domainId/import/runs", requireFresh, async (c) => {
    const domain = c.get("domain");
    const b = await body(c.req.raw);
    if (b.kind !== "yourls") return jsonError(400, "invalid_kind", "The importer is yourls.");
    const fingerprint = typeof b.fingerprint === "string" ? b.fingerprint : "";
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
      return jsonError(400, "invalid_fingerprint", "The fingerprint is not valid.");
    }
    const settings = parseSettings(b.settings);
    const settingsJson = JSON.stringify(settings);
    if (settingsJson.length > SETTINGS_MAX) {
      return jsonError(413, "too_large", "The settings are too large.");
    }
    const report = parseReport(b.report);
    const linksTotal = int(b.linksTotal, "linksTotal", 0, 10_000_000);
    const totalsTotal = int(b.totalsTotal, "totalsTotal", 0, 1_000_000_000);
    const holder = await importHolder(c.env.DB, domain.id);
    const needsClear = (run: ImportRunRow) => holder !== null && holder !== run.fingerprint;

    const open = await findOpenRun(c.env.DB, domain.id, fingerprint);
    if (open) return json({ run: runView(open), needsClear: needsClear(open), resumed: true });
    const other = (await listOpenRuns(c.env.DB, domain.id))[0];
    if (other) {
      return json(
        {
          error: {
            code: "import_open",
            message:
              "Another import of this domain is open. Finish it first: choose its file with the same settings, and select Resume the import. Nothing was written.",
          },
          run: openRunView(other),
        },
        409,
      );
    }

    const session = c.get("session");
    const now = Date.now();
    await logEvent(c.env.DB, session.user_id, "import_started", c.get("ua"), now, domain.hostname);
    const run = await startRun(c.env.DB, {
      domainId: domain.id,
      kind: "yourls",
      source: "admin",
      fingerprint,
      settingsJson,
      reportJson: JSON.stringify(report),
      linksTotal,
      totalsTotal,
      createdBy: session.user_id,
      now,
      nextId: (report.sequential as { nextId: string | null }).nextId,
      convert: settings.convert as 36 | 62,
    });
    return json({ run: runView(run), needsClear: needsClear(run), resumed: false }, 201);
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
      const written =
        ok.length > 0
          ? await writeLinkBatch(ctx, ok, start + sent.length, c.get("session").user_id)
          : [];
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
          return { slug: l.sentSlug, id: r?.id ?? null, status: r?.status ?? "kept" };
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
