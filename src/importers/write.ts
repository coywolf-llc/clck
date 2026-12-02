import { dayOf, dayStart } from "../../shared/day.ts";
import { LINKS_JSON_MAX, totalsBatchProblem } from "../../shared/importers/batches.ts";
import {
  CLEAR_ROWS_PER_STEP,
  CLEAR_TABLES,
  type ClearTable,
  clearEndStatement,
  clearLeftStatement,
  clearPlanStatement,
  clearRunsPlanStatement,
  clearStartStatements,
  clearStepStatements,
  clickCountsOf,
  type DayNumbers,
  doneStatement,
  eventStatement,
  FINISH_LINKS_PER_STEP,
  finishDomainChanges,
  finishDomainReadStatements,
  finishDomainRows,
  finishDomainStatements,
  finishLinksStatement,
  finishPlanStatement,
  firstKey,
  type GateMode,
  type GateProblem,
  gateProblem,
  gateStatement,
  holderStatement,
  type KindTarget,
  kindTarget,
  type LinkPlan,
  type LinkRowJson,
  type LinkStateRow,
  linkBatchRows,
  linkPlanStatement,
  linkStateStatement,
  linkStatus,
  linkWriteStatements,
  type NewRun,
  offsetFor,
  pauseStatement,
  progressStatement,
  ROWS,
  type RunScope,
  type RunStateRow,
  runStateStatement,
  type SqlParam,
  type SqlStatement,
  startRunStatements,
  stopOtherRunsStatement,
  stopRunStatement,
  tagEntries,
  tagWriteStatement,
  totalsBatchRows,
  totalsPlanStatement,
  totalsWriteStatements,
  usageStatement,
} from "../../shared/importers/sql.ts";
import type {
  DayTotal,
  DimTotal,
  ImportKind,
  LinkWriteResult,
} from "../../shared/importers/types.ts";
import { clickLimits } from "../budget.ts";
import type { Config } from "../config.ts";
import type { ImportRunRow } from "../db/types.ts";

/**
 * Runs the import statements of shared/importers/sql.ts on D1 (docs/plan-phase-2.md,
 * Task 12). Each step reads first (the run, the budget, and the rows that the step writes),
 * then sends one batch that starts with the gate. So the check and the rows are one
 * transaction: when the run cannot write the batch, nothing of it is written.
 *
 * The command-line importer (scripts/import-yourls.mjs, Task 13) runs this same file in
 * Node.js, with a `db` that sends each statement to the D1 `query` API, or with the local D1
 * of `wrangler dev`. So the Worker and the CLI differ only in how a statement reaches D1.
 * For Node.js type stripping (Q57), every import that is not type-only names its `.ts` file,
 * and this file uses only `prepare().bind()`, `first()`, `run()`, and `batch()` of D1.
 */

/**
 * Why a step did not write. `bad_cursor`: the position of a `finish` or `clear` step is not
 * valid, or a `clear` step came out of order.
 */
export type StopProblem = Exclude<GateProblem, "not_clearing"> | "bad_cursor";

/** Why a step did not write. The route turns it into an answer. */
export class ImportStop extends Error {
  readonly problem: StopProblem;
  /** For `budget`: the next 00:00 UTC, in ms. */
  readonly retryAt: number | null;
  constructor(problem: StopProblem, retryAt: number | null = null) {
    super(problem);
    this.problem = problem;
    this.retryAt = retryAt;
  }
}

/** What a step needs: the database, the vars, the clock, and the run. */
export interface StepContext {
  db: D1Database;
  config: Pick<Config, "d1WriteBudget" | "maxClicksPerDay">;
  now: number;
  domainId: number;
  runId: number;
  /**
   * The kind of the run, when the caller knows it (the CLI started the run). It saves one read
   * of the run for each links batch. It decides nothing alone: the run's stored kind must be
   * the same (else `wrong_kind`), and the gate of the batch checks it again in SQL.
   */
  kind?: ImportKind;
}

function prep(db: D1Database, s: SqlStatement): D1PreparedStatement {
  return db.prepare(s.sql).bind(...s.params);
}

function scopeOf(ctx: StepContext): RunScope {
  return {
    domainId: ctx.domainId,
    runId: ctx.runId,
    today: dayOf(ctx.now),
    // The same numbers as the click statements and the daily job (src/budget.ts).
    limits: clickLimits(ctx.config),
  };
}

/** The next 00:00 UTC after `now`. */
export function nextMidnight(now: number): number {
  return dayStart(dayOf(now) + 1);
}

/** The run, the domain's import, and the rows that an import may still write today. */
export async function readRunState(ctx: StepContext): Promise<RunStateRow> {
  const row = await prep(ctx.db, runStateStatement(scopeOf(ctx))).first<RunStateRow>();
  if (!row) throw new Error("The run state was not read.");
  return row;
}

function stopFor(problem: GateProblem, now: number): ImportStop {
  // A later `clear` step without the first one: the client made up its position.
  if (problem === "not_clearing") return new ImportStop("bad_cursor");
  return new ImportStop(problem, problem === "budget" ? nextMidnight(now) : null);
}

/**
 * Sends one write batch: the gate, the rows for `write_usage`, then `statements`. When the
 * batch fails, the run is read again: if the gate refused it, the reason is thrown as an
 * ImportStop. Any other error goes up as it is. `kind` is the kind that the batch is for (a
 * link-only kind for `links`).
 */
async function guardedBatch(
  ctx: StepContext,
  rows: number,
  mode: GateMode,
  statements: SqlStatement[],
  kind: ImportKind = "yourls",
): Promise<D1Result[]> {
  const scope = scopeOf(ctx);
  const all = [
    gateStatement(scope, rows, mode, kind),
    usageStatement(scope.today, rows),
    ...statements,
  ];
  try {
    return await ctx.db.batch(all.map((s) => prep(ctx.db, s)));
  } catch (error) {
    const problem = gateProblem(await readRunState(ctx), rows, mode);
    if (problem) throw stopFor(problem, ctx.now);
    throw error;
  }
}

/** Throws an ImportStop when the run cannot write `rows` rows now. */
function check(ctx: StepContext, state: RunStateRow, rows: number, mode: GateMode): void {
  const problem = gateProblem(state, rows, mode);
  if (problem) throw stopFor(problem, ctx.now);
}

/** Marks a running run as paused, after the budget stopped it for today. */
export async function pauseRun(ctx: StepContext): Promise<void> {
  await prep(ctx.db, pauseStatement(ctx.domainId, ctx.runId, ctx.now)).run();
}

/**
 * Stops an open run of the domain (the owner's "Stop this import", or `npm run import:stop`).
 * The caller has checked the owner (a fresh session, or the typed domain name). The
 * `import_stopped` audit row is written first, then the status (AGENTS.md). Returns false, and
 * writes nothing, when the run is not open. A stopped run takes no batch (the gate).
 */
export async function stopRun(
  db: D1Database,
  run: { domainId: number; runId: number; now: number },
  event: { userId: number | null; ua: string | null },
): Promise<boolean> {
  const state = await prep(
    db,
    runStateStatement({
      domainId: run.domainId,
      runId: run.runId,
      today: dayOf(run.now),
      limits: { budget: 0, reserve: 0, maxClicks: 0 },
    }),
  ).first<RunStateRow>();
  if (!state || state.id === null || !(state.status === "running" || state.status === "paused")) {
    return false;
  }
  await prep(
    db,
    eventStatement(run.domainId, "import_stopped", event.userId, event.ua, run.now),
  ).run();
  const result = await prep(db, stopRunStatement(run.domainId, run.runId, run.now)).run();
  return (result.meta.changes ?? 0) > 0;
}

const KIND_YOURLS = kindTarget("yourls") as Readonly<KindTarget>;

/** The target of the run's stored kind, or an ImportStop (no run, or a kind that is not known). */
function targetOf(state: RunStateRow, wanted?: ImportKind): Readonly<KindTarget> {
  if (state.id === null) throw new ImportStop("no_run");
  const target = kindTarget(state.kind);
  if (!target || (wanted !== undefined && target.kind !== wanted)) {
    throw new ImportStop("wrong_kind");
  }
  return target;
}

// ---------------------------------------------------------------------------------------
// Start

/** Starts a run. Returns the new run row. */
export async function startRun(db: D1Database, run: NewRun): Promise<ImportRunRow> {
  const results = await db.batch<ImportRunRow>(startRunStatements(run).map((s) => prep(db, s)));
  const row = results[0]?.results[0];
  if (!row) throw new Error("The import run was not saved.");
  return row;
}

/** The owner did not type the domain name exactly. Nothing was written. */
export class ConfirmMismatch extends Error {}

/**
 * Starts a run the way the admin and the CLI must: the audit rows first, then the run row
 * (AGENTS.md). A link-only run never stores YOURLS keyword numbers (`nextId` is null, whatever
 * the caller sent). The click-count setting `reset` (Q132) needs the domain name, typed by the
 * owner and compared here: an empty or other text never passes, and nothing is written. Its
 * `import_offsets_reset` row comes before `import_started` and before the run row.
 */
export async function beginRun(
  db: D1Database,
  run: NewRun,
  owner: { hostname: string; userId: number | null; ua: string | null; confirm?: string | null },
): Promise<ImportRunRow> {
  const target = kindTarget(run.kind);
  if (!target) throw new RangeError("The kind of an import is yourls, bitly, or csv.");
  if (clickCountsOf(run.settingsJson) === "reset") {
    if (!target.linkOnly)
      throw new RangeError("Only a CSV or Bitly import sets click counts to 0.");
    const typed = (owner.confirm ?? "").trim();
    if (typed === "" || typed !== owner.hostname) {
      throw new ConfirmMismatch(`To confirm, type ${owner.hostname} exactly.`);
    }
    await prep(
      db,
      eventStatement(run.domainId, "import_offsets_reset", owner.userId, owner.ua, run.now),
    ).run();
  }
  await prep(
    db,
    eventStatement(run.domainId, "import_started", owner.userId, owner.ua, run.now),
  ).run();
  return startRun(db, { ...run, nextId: target.linkOnly ? null : run.nextId });
}

// ---------------------------------------------------------------------------------------
// Links

/**
 * A links batch that the write step does not take: tags or tombstones for a YOURLS run, or a
 * batch whose JSON text is over `LINKS_JSON_MAX`.
 */
export class LinkBatchError extends RangeError {}

/**
 * The JSON text of a links batch. A batch over `LINKS_JSON_MAX` characters is refused before
 * its plan is read and before any write: the importers send at most `BATCH_MAX_CHARS`
 * (shared/importers/batches.ts), so a larger one is not theirs, and its text is what the CPU
 * time of the step grows with.
 */
function linksText(links: readonly LinkRowJson[]): string {
  const text = JSON.stringify(links);
  if (text.length > LINKS_JSON_MAX) {
    throw new LinkBatchError(
      "The links of this batch are too large together. Send fewer links in one batch. Nothing of this batch was written.",
    );
  }
  return text;
}

/**
 * Writes one batch of links that passed the link rules. Returns one result for each link,
 * in order. `linksEnd` is the position after the batch among all links of the run.
 *
 * The kind of the run decides the batch: a YOURLS run writes links with the source
 * `yourls-import` and sets the holder (gate `write`); a link-only run writes links with the
 * source `csv-import` and its import kind, their tags, and tombstones, and never touches the
 * holder (gate `links`). The kind is read from the run (or given by the caller and checked).
 */
export async function writeLinkBatch(
  ctx: StepContext,
  links: LinkRowJson[],
  linksEnd: number,
  createdBy: number | null,
): Promise<LinkWriteResult[]> {
  const slugsJson = JSON.stringify(links.map((l) => l.slug));
  let sent: readonly LinkRowJson[] = links;
  // The JSON text of the batch is made one time, for the plan and for every write statement
  // (Phase 5 review, I8: it was made three times, and it is the largest text of the request).
  let linksJson: string;
  let state: RunStateRow | undefined;
  let plan: LinkPlan | undefined;
  let target: Readonly<KindTarget>;
  // A link-only run with the click counts set to 0 (`reset`): the offset of a link of the
  // run's kind changes also when its destination is another one (Phase 5 review, I6).
  let reset = false;
  if (ctx.kind === "yourls") {
    // The caller knows the kind: the run and the plan in one call, as before Phase 5.
    const wanted = KIND_YOURLS;
    linksJson = linksText(sent);
    const [stateResult, planResult] = await ctx.db.batch([
      prep(ctx.db, runStateStatement(scopeOf(ctx))),
      prep(ctx.db, linkPlanStatement(ctx.domainId, ctx.runId, linksJson, wanted)),
    ]);
    state = stateResult?.results[0] as RunStateRow | undefined;
    plan = planResult?.results[0] as LinkPlan | undefined;
    if (!state || !plan) throw new Error("The import state was not read.");
    target = targetOf(state, ctx.kind);
  } else {
    state = await readRunState(ctx);
    target = targetOf(state, ctx.kind);
    if (target.linkOnly) {
      // The stored click-count setting decides the offsets (Q132), not the batch.
      const clicks = clickCountsOf(state.settings);
      reset = clicks === "reset";
      sent = links.map((l) => ({ ...l, offset: offsetFor(l.offset, clicks) }));
    }
    linksJson = linksText(sent);
    plan =
      (await prep(
        ctx.db,
        linkPlanStatement(ctx.domainId, ctx.runId, linksJson, target, { reset }),
      ).first<LinkPlan>()) ?? undefined;
    if (!plan) throw new Error("The import state was not read.");
  }
  // Tags and tombstones are for a link-only run (a YOURLS dump has neither). Nothing is written.
  if (!target.linkOnly && links.some((l) => l.tags !== undefined || l.deleted === true)) {
    throw new LinkBatchError(
      "Tags and deleted links are for a CSV or Bitly import only. Nothing of this batch was written.",
    );
  }
  const mode: GateMode = target.linkOnly ? "links" : "write";
  const rows = linkBatchRows(plan, !target.linkOnly && state.holder === null);
  check(ctx, state, rows, mode);

  const write = linkWriteStatements(
    ctx.domainId,
    sent,
    target,
    { runId: ctx.runId, createdBy, now: ctx.now },
    { linksJson, newSlugsJson: plan.new_slugs || "[]" },
    { reset },
  );
  const statements: SqlStatement[] = [
    progressStatement(ctx.domainId, ctx.runId, {
      rows,
      now: ctx.now,
      linksEnd,
      status: "running",
    }),
    linkStateStatement(ctx.domainId, slugsJson),
    ...write,
    target.linkOnly
      ? tagWriteStatement(ctx.domainId, target, JSON.stringify(tagEntries(plan)))
      : holderStatement(ctx.domainId, ctx.runId),
    stopOtherRunsStatement(ctx.domainId, ctx.runId, ctx.now),
    linkStateStatement(ctx.domainId, slugsJson),
  ];
  const results = await guardedBatch(ctx, rows, mode, statements, target.kind);
  // The gate, the usage, the progress, then the links before the batch; the links after it
  // are last.
  const before = (results[3]?.results ?? []) as LinkStateRow[];
  const after = (results[results.length - 1]?.results ?? []) as LinkStateRow[];
  const over = new Set(JSON.parse(plan.tags_over || "[]") as string[]);
  return links.map((link, i) => {
    const result: LinkWriteResult = {
      slug: link.slug,
      ...linkStatus(link, before[i], after[i], target, { reset }),
    };
    if (result.status === "matched" && over.has(link.slug)) result.tagsOverLimit = true;
    return result;
  });
}

/**
 * The end of a link-only run: one batch that marks the run as done and writes the
 * `import_finished` audit row. There is nothing to compute: each new link got its
 * `link_totals` row with `sort_clicks` = its offset in its own batch. No cursor.
 */
export async function finishLinksRun(
  ctx: StepContext,
  event: { userId: number | null; ua: string | null },
): Promise<StepResult> {
  const state = await readRunState(ctx);
  const target = targetOf(state);
  // The run row is written two times in this batch: its counters, and `done`.
  const rows = ROWS.event + ROWS.call + 1;
  check(ctx, state, rows, "links");
  await guardedBatch(
    ctx,
    rows,
    "links",
    [
      progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
      eventStatement(ctx.domainId, "import_finished", event.userId, event.ua, ctx.now),
      doneStatement(ctx.domainId, ctx.runId, ctx.now),
    ],
    target.kind,
  );
  return { done: true, cursor: null };
}

/**
 * One step of `finish` for a run of any kind. The first step (no cursor) reads the run: a
 * link-only run ends in that step (`finishLinksRun`). A YOURLS run goes on with `finishStep`.
 */
export async function finishRun(
  ctx: StepContext,
  cursor: FinishCursor,
  event: { userId: number | null; ua: string | null },
): Promise<StepResult> {
  if (cursor.phase === "links" && cursor.after === 0) {
    const state = await readRunState(ctx);
    if (targetOf(state).linkOnly) return finishLinksRun(ctx, event);
  }
  return finishStep(ctx, cursor, event);
}

// ---------------------------------------------------------------------------------------
// Totals

/** A totals batch that the write step does not take: a day out of range, or a row two times. */
export class TotalsBatchError extends RangeError {}

/**
 * Writes one batch of total rows, by link ID. `totalsEnd` is the position after the batch.
 * Only the rows that change are counted against the budget (`totalsPlanStatement`).
 */
export async function writeTotalsBatch(
  ctx: StepContext,
  days: DayTotal[],
  dims: DimTotal[],
  totalsEnd: number,
): Promise<void> {
  const problem = totalsBatchProblem(days, dims, dayOf(ctx.now) + 1);
  if (problem) throw new TotalsBatchError(`${problem} Nothing of this batch was written.`);
  const daysJson = JSON.stringify(days);
  const dimsJson = JSON.stringify(dims);
  const [stateResult, planResult] = await ctx.db.batch([
    prep(ctx.db, runStateStatement(scopeOf(ctx))),
    prep(ctx.db, totalsPlanStatement(ctx.domainId, daysJson, dimsJson)),
  ]);
  const state = stateResult?.results[0] as RunStateRow | undefined;
  const plan = planResult?.results[0] as { days: number; dims: number } | undefined;
  if (!state || !plan) throw new Error("The import state was not read.");
  const rows = totalsBatchRows(plan, state.holder !== null);
  check(ctx, state, rows, "write");
  await guardedBatch(ctx, rows, "write", [
    progressStatement(ctx.domainId, ctx.runId, {
      rows,
      now: ctx.now,
      totalsEnd,
      status: "running",
    }),
    ...totalsWriteStatements(ctx.domainId, daysJson, dimsJson),
    holderStatement(ctx.domainId, ctx.runId),
  ]);
}

// ---------------------------------------------------------------------------------------
// Finish

/**
 * The position of `finish`: `l:<link ID>` (the links after that ID are next), or `d` (the
 * domain totals and the end). Null is the start.
 */
export type FinishCursor = { phase: "links"; after: number } | { phase: "domain" };

export function parseFinishCursor(value: unknown): FinishCursor {
  if (value === null || value === undefined || value === "") return { phase: "links", after: 0 };
  if (value === "d") return { phase: "domain" };
  const m = typeof value === "string" ? /^l:(\d{1,15})$/.exec(value) : null;
  if (!m) throw new ImportStop("bad_cursor");
  return { phase: "links", after: Number(m[1]) };
}

function finishCursorText(c: FinishCursor): string {
  return c.phase === "domain" ? "d" : `l:${c.after}`;
}

export interface StepResult {
  done: boolean;
  cursor: string | null;
}

/**
 * One step of `finish`: `link_totals` of up to 500 `yourls-import` links, or, at the end,
 * `daily_domain_stats` and the run marked as done (with the audit event).
 */
export async function finishStep(
  ctx: StepContext,
  cursor: FinishCursor,
  event: { userId: number | null; ua: string | null },
): Promise<StepResult> {
  if (cursor.phase === "links") {
    const [stateResult, planResult] = await ctx.db.batch([
      prep(ctx.db, runStateStatement(scopeOf(ctx))),
      prep(ctx.db, finishPlanStatement(ctx.domainId, cursor.after, FINISH_LINKS_PER_STEP)),
    ]);
    const state = stateResult?.results[0] as RunStateRow | undefined;
    const plan = (planResult?.results ?? []) as { id: number; changes: number }[];
    if (!state) throw new Error("The import state was not read.");
    const last = plan[plan.length - 1];
    if (!last) return finishStep(ctx, { phase: "domain" }, event);
    const rows = ROWS.linkTotals * plan.filter((p) => p.changes).length + ROWS.call;
    check(ctx, state, rows, "write");
    await guardedBatch(ctx, rows, "write", [
      progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
      finishLinksStatement(ctx.domainId, cursor.after, last.id),
    ]);
    const next: FinishCursor =
      plan.length < FINISH_LINKS_PER_STEP
        ? { phase: "domain" }
        : { phase: "links", after: last.id };
    return { done: false, cursor: finishCursorText(next) };
  }

  // The day totals are read one time, here. Only an open run of the import that the domain
  // holds writes imported numbers (the gate), and its totals are written before `finish`.
  const [stateResult, sumsResult, currentResult] = await ctx.db.batch([
    prep(ctx.db, runStateStatement(scopeOf(ctx))),
    ...finishDomainReadStatements(ctx.domainId).map((s) => prep(ctx.db, s)),
  ]);
  const state = stateResult?.results[0] as RunStateRow | undefined;
  if (!state || !sumsResult || !currentResult) throw new Error("The import state was not read.");
  const changes = finishDomainChanges(
    sumsResult.results as DayNumbers[],
    currentResult.results as DayNumbers[],
  );
  // The run row is written two times in this batch: its counters, and `done`.
  const rows =
    finishDomainRows(changes) +
    ROWS.event +
    ROWS.call +
    1 +
    (state.holder !== null ? 0 : ROWS.setting);
  check(ctx, state, rows, "write");
  await guardedBatch(ctx, rows, "write", [
    progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
    ...finishDomainStatements(ctx.domainId, changes),
    holderStatement(ctx.domainId, ctx.runId),
    eventStatement(ctx.domainId, "import_finished", event.userId, event.ua, ctx.now),
    doneStatement(ctx.domainId, ctx.runId, ctx.now),
  ]);
  return { done: true, cursor: null };
}

// ---------------------------------------------------------------------------------------
// Clear

/**
 * The position of `clear`: the table (its index in CLEAR_TABLES) and the key of the last row
 * that was set to 0, or the end. Null is the start.
 */
export type ClearCursor =
  | { phase: "start" }
  | { phase: "table"; table: number; after: SqlParam[] }
  | { phase: "end" };

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,4000}$/.test(text)) return null;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(bin, (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

function clearCursorText(c: ClearCursor): string | null {
  if (c.phase === "start") return null;
  if (c.phase === "end") return "end";
  return base64url(JSON.stringify([c.table, c.after]));
}

/** A cursor from the client. Each key value must have the type of its column. */
export function parseClearCursor(value: unknown): ClearCursor {
  if (value === null || value === undefined || value === "") return { phase: "start" };
  if (value === "end") return { phase: "end" };
  const text = typeof value === "string" ? fromBase64url(value) : null;
  let parsed: unknown = null;
  try {
    parsed = text === null ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed) && parsed.length === 2 && Array.isArray(parsed[1])) {
    const [index, after] = parsed as [unknown, unknown[]];
    const table = typeof index === "number" ? CLEAR_TABLES[index] : undefined;
    if (
      table &&
      after.length === table.key.length &&
      after.every((v, i) =>
        table.keyTypes[i] === "int"
          ? Number.isSafeInteger(v) && (v as number) >= -1
          : typeof v === "string" && v.length <= 300,
      )
    ) {
      return { phase: "table", table: index as number, after: after as SqlParam[] };
    }
  }
  throw new ImportStop("bad_cursor");
}

function keyOf(table: ClearTable, row: Record<string, unknown>): SqlParam[] {
  return table.key.map((k) => row[k] as SqlParam);
}

/**
 * One step of `clear`. The first step stops the other runs and marks the domain as
 * `clearing`. Then each step sets the imported numbers of up to 2,000 rows of one table to 0.
 * The last step removes `import_fingerprint`, so a new run can write.
 *
 * The cursor comes from the client, so it decides nothing alone. A step after the first one
 * runs only while the domain is `clearing` (the first step set it, after its audit event),
 * and the last step only when no imported number is left. Both are checked in the gate of
 * the batch. A step out of order writes nothing and stops with `bad_cursor`.
 */
export async function clearStep(ctx: StepContext, cursor: ClearCursor): Promise<StepResult> {
  if (cursor.phase === "start") {
    const [stateResult, planResult] = await ctx.db.batch([
      prep(ctx.db, runStateStatement(scopeOf(ctx))),
      prep(ctx.db, clearRunsPlanStatement(ctx.domainId, ctx.runId)),
    ]);
    const state = stateResult?.results[0] as RunStateRow | undefined;
    const plan = planResult?.results[0] as { runs: number } | undefined;
    if (!state || !plan) throw new Error("The import state was not read.");
    const rows = plan.runs + ROWS.setting + ROWS.call;
    check(ctx, state, rows, "clear");
    await guardedBatch(ctx, rows, "clear", [
      progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
      ...clearStartStatements(ctx.domainId, ctx.runId, ctx.now),
    ]);
    const first = CLEAR_TABLES[0] as ClearTable;
    return {
      done: false,
      cursor: clearCursorText({ phase: "table", table: 0, after: firstKey(first) }),
    };
  }

  if (cursor.phase === "table") {
    // The next table with rows to change, from the cursor on.
    let index = cursor.table;
    let after = cursor.after;
    for (; index < CLEAR_TABLES.length; index++) {
      const table = CLEAR_TABLES[index] as ClearTable;
      const [stateResult, planResult] = await ctx.db.batch([
        prep(ctx.db, runStateStatement(scopeOf(ctx))),
        prep(ctx.db, clearPlanStatement(ctx.domainId, table, after, CLEAR_ROWS_PER_STEP)),
      ]);
      const state = stateResult?.results[0] as RunStateRow | undefined;
      const plan = (planResult?.results ?? []) as Record<string, unknown>[];
      if (!state) throw new Error("The import state was not read.");
      const last = plan[plan.length - 1];
      if (!last) {
        const nextTable = CLEAR_TABLES[index + 1];
        if (nextTable) after = firstKey(nextTable);
        continue;
      }
      const upTo = keyOf(table, last);
      const rows = plan.length * table.rowsEach + ROWS.call;
      check(ctx, state, rows, "clearing");
      await guardedBatch(ctx, rows, "clearing", [
        progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
        ...clearStepStatements(ctx.domainId, table, after, upTo),
      ]);
      const next: ClearCursor =
        plan.length < CLEAR_ROWS_PER_STEP
          ? CLEAR_TABLES[index + 1]
            ? {
                phase: "table",
                table: index + 1,
                after: firstKey(CLEAR_TABLES[index + 1] as ClearTable),
              }
            : { phase: "end" }
          : { phase: "table", table: index, after: upTo };
      return { done: false, cursor: clearCursorText(next) };
    }
  }

  // The end: the domain holds no import. The gate refuses it while a number is left.
  const state = await readRunState(ctx);
  const rows = ROWS.setting + ROWS.call;
  check(ctx, state, rows, "clear_end");
  try {
    await guardedBatch(ctx, rows, "clear_end", [
      progressStatement(ctx.domainId, ctx.runId, { rows, now: ctx.now }),
      clearEndStatement(ctx.domainId),
    ]);
  } catch (error) {
    if (error instanceof ImportStop) throw error;
    const left = await prep(ctx.db, clearLeftStatement(ctx.domainId)).first<{ left: number }>();
    if (left?.left) throw new ImportStop("bad_cursor");
    throw error;
  }
  return { done: true, cursor: null };
}
