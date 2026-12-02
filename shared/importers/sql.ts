import { dayStart } from "../day.ts";
import { TAGS_MAX } from "../link-rules.ts";
import type { ImportKind, ImportSource, LinkImportKind } from "./types.ts";

/**
 * The import statements (docs/plan-phase-2.md, Task 12, and docs/plan-phase-5.md, Task 1).
 * The Worker (src/importers/write.ts) and the CLI send these same statements to D1. They
 * differ only in how a statement reaches D1. No runtime APIs here: each function returns SQL
 * text and its parameters.
 *
 * Rules:
 * - Every statement on a domain table filters by `domain_id` (test/node/db-scope.test.ts
 *   reads this file).
 * - The kind of a run (`yourls`, `bitly`, `csv`) gives the source and the import kind of its
 *   links through one fixed map (`kindTarget`). They are never text of a request.
 * - Each write call is one batch, and D1 runs a batch as one transaction. The first
 *   statement of each write batch is the gate (`gateStatement`): it fails when the run cannot
 *   write the batch, so the whole batch rolls back and nothing of it is written. The gate
 *   checks the run (it is on the domain, it is open, it has the kind of the batch, the domain
 *   holds no other import, no other import of the domain is open) and the write budget of
 *   the day, in SQL, in the same transaction as the rows.
 * - The rows that a batch writes are counted before it runs (a read), and the batch adds
 *   that number to `write_usage.import_rows` and to the run's `rows_written`, in the same
 *   transaction. The count is exact or a little high, never low.
 * - Links: `INSERT … ON CONFLICT (domain_id, slug) DO NOTHING`. A link that exists, has the
 *   source and the import kind of the run, and has the same destination is `matched`: only
 *   its `imported_click_offset` and its `created_at` are set again (a null in the batch keeps
 *   the stored value), and its `sort_clicks` moves by the change of the offset (Q52).
 * - One open run that writes for a domain, for every kind (Q131): the gate of every write
 *   batch refuses a run while another run of the domain with another fingerprint is open.
 *   No run stops a run of another fingerprint. A links batch stops only an older open run
 *   with the same fingerprint, which it replaces. The owner stops a run (`stopRunStatement`).
 * - A link-only run (`bitly`, `csv`) writes links, tags, and offsets. It never writes the
 *   daily tables, `link_totals.imported`, or the domain's `import_fingerprint` (the holder),
 *   and it never matches a link of another kind.
 * - Totals go only to links of the domain with the source `yourls-import`, and only into the
 *   `imported` columns, with set semantics: a batch sent two times changes no number. The
 *   daily rollup never writes these columns, and the import never writes `clicks`,
 *   `uniques`, or `bots`.
 * - `finish` sets `link_totals` (with `sort_clicks` = offset + `clicks` + `imported`) and
 *   `daily_domain_stats` from `daily_link_stats`. It sets values; it does not add to them.
 *   Its last step reads the day totals one time and sends the changed days as JSON, so the
 *   domain's `daily_link_stats` is read once in that step, not for each statement.
 * - `clear` sets the `imported` numbers of the domain to 0 (and takes `imported` out of
 *   `sort_clicks`), in steps, inside the budget. A row that then holds no number at all is
 *   deleted. It also sets the `imported_click_offset` of the `yourls-import` links to 0 (the
 *   remainder of the YOURLS counter is an imported number too), and takes it out of
 *   `sort_clicks` in the same batch.
 * - The steps of `clear` have an order that the database checks, not the client: the first
 *   step sets the domain's `import_fingerprint` to `clearing`, every later step needs that
 *   value in its gate, and the last step also needs that no imported number is left.
 *
 * Numbers are bound as JavaScript numbers. D1 binds them as REAL, which compares as the same
 * value. A number that is stored goes through `CAST(… AS INTEGER)`.
 */

export type SqlParam = string | number | null;

export interface SqlStatement {
  sql: string;
  params: SqlParam[];
}

/** The import statuses. `running` and `paused` are open: only an open run writes. */
export const RUN_STATUSES = ["running", "paused", "done", "stopped", "cleared"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const OPEN_STATUSES: readonly RunStatus[] = ["running", "paused"];

/**
 * The `import_fingerprint` setting while a `clear` is going on. It matches no run, so no run
 * writes until the clear is done.
 */
export const CLEARING = "clearing";

/**
 * Rows that the daily job plans for each click of yesterday (src/budget.ts,
 * `ROLLUP_ESTIMATE_PER_CLICK`): 9, and 1 more for the `variant` row of a click that a
 * targeting rule or an A/B variant sent (Phase 4). A test checks that the two numbers are the
 * same.
 */
export const CRON_ROWS_PER_CLICK = 10;

/**
 * The share of visitor password checks: 1 row in this many of the budget after the reserve
 * (src/budget.ts, `ATTEMPT_SHARE_DIVISOR`, Phase 4 review S1). An import keeps the part of the
 * share that today's checks have not used. A test checks that the two numbers are the same.
 */
export const ATTEMPT_SHARE_DIVISOR = 40;

/** Written rows, measured on the local D1 (docs/plan-phase-2.md, Q52, and Phase 5, Task 1). */
export const ROWS = {
  /** The link row, its two index rows, its `link_totals` row and that row's index row. */
  newLink: 5,
  /** A tombstone (a link made as deleted): the same rows as a new link. */
  newTombstone: 5,
  /** A `link_tags` row, its primary key, and its index row (`link_tags_domain_tag`). */
  tag: 3,
  /** The offset of a matched link, and its `sort_clicks` with the index row. */
  changedOffset: 3,
  /** The `created_at` of a matched link, and the index row of the links by date. */
  changedCreated: 2,
  /** `write_usage` and the run row, for each call. */
  call: 2,
  /** A `settings` row (the table has an index on its primary key). */
  setting: 2,
  /** An `auth_events` row and its index row. */
  event: 2,
  /** A `link_totals` row and the index row of `sort_clicks`. */
  linkTotals: 2,
} as const;

/** Links for each `finish` step. */
export const FINISH_LINKS_PER_STEP = 500;
/** Rows for each `clear` step and table. */
export const CLEAR_ROWS_PER_STEP = 2000;

/** No limit, in SQL. */
const NO_LIMIT = "9007199254740991";

/** The numbers of the write budget (src/budget.ts). `0` means no limit. */
export interface BudgetNumbers {
  /** `D1_WRITE_BUDGET`. */
  budget: number;
  /** The rows kept for the admin and the APIs. */
  reserve: number;
  /** `MAX_CLICKS_PER_DAY`. */
  maxClicks: number;
}

// ---------------------------------------------------------------------------------------
// Kinds

/** What the kind of a run means for the links that it writes (Q130). */
export interface KindTarget {
  kind: ImportKind;
  /** `links.source` of its links. */
  source: ImportSource;
  /** `links.import_kind` of its links. Null for YOURLS. */
  importKind: LinkImportKind | null;
  /** Links, tags, and offsets only: no daily totals, no holder, no `clear`. */
  linkOnly: boolean;
}

/**
 * The one fixed map from the kind of a run to the source and the import kind of its links.
 * A Bitly link has the source `csv-import` too: `import_kind` tells the two apart, so a run
 * never matches a link of the other link-only kind.
 */
const KIND_TARGETS: Readonly<Record<ImportKind, Readonly<KindTarget>>> = Object.freeze({
  yourls: Object.freeze({
    kind: "yourls",
    source: "yourls-import",
    importKind: null,
    linkOnly: false,
  } as const),
  bitly: Object.freeze({
    kind: "bitly",
    source: "csv-import",
    importKind: "bitly",
    linkOnly: true,
  } as const),
  csv: Object.freeze({
    kind: "csv",
    source: "csv-import",
    importKind: "csv",
    linkOnly: true,
  } as const),
});

export const IMPORT_KINDS: readonly ImportKind[] = ["yourls", "bitly", "csv"];

/** The target of a kind, or null when the text is not a kind. */
export function kindTarget(kind: string | null | undefined): Readonly<KindTarget> | null {
  return kind === "yourls" || kind === "bitly" || kind === "csv" ? KIND_TARGETS[kind] : null;
}

/** True for a link-only kind (`bitly`, `csv`). */
export function isLinkOnly(kind: string | null | undefined): boolean {
  return kindTarget(kind)?.linkOnly === true;
}

/**
 * The click-count setting of a link-only run (Q132), `clicks` in its settings:
 * - `import`: the offsets of the batch as they are (an empty or bad count is null: keep).
 * - `keep`: a new link gets 0, a matched link keeps its offset.
 * - `reset`: every link of the file gets 0. The owner types the domain name to start such a
 *   run, and the `import_offsets_reset` audit row is written first (`beginRun`).
 * The stored setting decides, not the batch: the writer applies it to every batch.
 */
export type ClickCounts = "import" | "keep" | "reset";

/** The click-count setting of a run's settings JSON. A run without it (YOURLS) is `import`. */
export function clickCountsOf(settingsJson: string | null): ClickCounts {
  if (settingsJson === null) return "import";
  try {
    const value = (JSON.parse(settingsJson) as { clicks?: unknown } | null)?.clicks;
    return value === "keep" || value === "reset" ? value : "import";
  } catch {
    return "import";
  }
}

/** The offset of a batch link under the click-count setting. */
export function offsetFor(offset: number | null, clicks: ClickCounts): number | null {
  if (clicks === "reset") return 0;
  if (clicks === "keep") return null;
  return offset;
}

/** One run of one domain, on one UTC day. */
export interface RunScope {
  domainId: number;
  /** 0 when there is no run (to read the budget only). */
  runId: number;
  today: number;
  limits: BudgetNumbers;
}

/** The first 9 parameters of a gate and of the budget read. */
function scopeParams(scope: RunScope, rows: number): SqlParam[] {
  return [
    scope.domainId,
    scope.runId,
    rows,
    scope.today,
    scope.today - 1,
    dayStart(scope.today),
    scope.limits.budget,
    scope.limits.reserve,
    scope.limits.maxClicks,
  ];
}

/** The run's own limit of rows for one UTC day (Q64), from its settings, or NULL. */
const RUN_MAX = `(SELECT CAST(json_extract(m.settings, '$.maxRowsPerDay') AS INTEGER)
    FROM import_runs m WHERE m.domain_id = ?1 AND m.id = ?2 AND json_valid(m.settings))`;

/**
 * The rows that an import may still write today (docs/plan-phase-2.md, "Write budget"):
 * `D1_WRITE_BUDGET` minus the reserve, minus the rows used today, minus the clicks that can
 * still come today (`MAX_CLICKS_PER_DAY - click_rows`), minus the part of the share of
 * visitor password checks that today's checks have not used (`ATTEMPT_SHARE_DIVISOR`, Phase 4
 * review S1), and minus `CRON_ROWS_PER_CLICK` (10) rows for each click of yesterday when the
 * daily job has not run today. With
 * `D1_WRITE_BUDGET = 0` there is no budget. The run's own limit (Q64, `maxRowsPerDay` in its
 * settings; 0 or none: no limit) counts the import rows of the day. Can be below 0.
 *
 * Parameters: ?1 the domain, ?2 the run, ?4 today, ?5 yesterday, ?6 the start of today in
 * ms, ?7 the budget, ?8 the reserve, ?9 the click limit.
 */
const ALLOWED = `MIN(
    CASE WHEN ?7 > 0 THEN
      ?7 - ?8
      - COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                  FROM write_usage u WHERE u.day = ?4), 0)
      - CASE WHEN ?9 > 0
          THEN MAX(0, ?9 - COALESCE((SELECT u.click_rows FROM write_usage u WHERE u.day = ?4), 0))
          ELSE 0 END
      - MAX(0, (?7 - ?8) / ${ATTEMPT_SHARE_DIVISOR}
               - COALESCE((SELECT u.attempt_rows FROM write_usage u WHERE u.day = ?4), 0))
      - CASE WHEN COALESCE((SELECT CASE WHEN json_valid(c.value)
                                   THEN json_extract(c.value, '$.ended_at') END
                            FROM settings c WHERE c.domain_id = 0 AND c.key = 'cron_status'), 0) >= ?6
          THEN 0
          ELSE ${CRON_ROWS_PER_CLICK} * COALESCE((SELECT u.click_rows FROM write_usage u
                                                 WHERE u.day = ?5), 0) END
    ELSE ${NO_LIMIT} END,
    CASE WHEN COALESCE(${RUN_MAX}, 0) > 0
      THEN ${RUN_MAX} - COALESCE((SELECT u.import_rows FROM write_usage u WHERE u.day = ?4), 0)
      ELSE ${NO_LIMIT} END)`;

/**
 * The budget of an import as SQL, for bulk create, which has the same budget
 * (docs/plan-phase-3.md, Q79; `apiBudgetGate()` in src/db/write-usage.ts). `allowed` is the
 * rows that may still be written today. It uses the parameters ?1 to ?9 of `params`, with
 * `rows` as ?3. There is no run (?2 is 0), so no run limit applies.
 */
export function importAllowance(
  scope: Omit<RunScope, "runId">,
  rows: number,
): { allowed: string; params: SqlParam[] } {
  return { allowed: ALLOWED, params: scopeParams({ ...scope, runId: 0 }, rows) };
}

/** The domain's `import_fingerprint`: the import whose numbers are in the `imported` columns. */
const HOLDER = `(SELECT f.value FROM settings f
    WHERE f.domain_id = ?1 AND f.key = 'import_fingerprint')`;

/** The open runs of the domain (?1) other than the run `r`, with another fingerprint. */
const OTHER_OPEN = `(SELECT COUNT(*) FROM import_runs o
    WHERE o.domain_id = ?1 AND o.id <> ?2 AND o.status IN ('running', 'paused')
      AND o.fingerprint <> r.fingerprint)`;

/**
 * The state of a run, the domain's import, and the rows that an import may write today.
 * With `runId` 0, only `holder` and `allowed` have values (`other_open` is 0).
 */
export interface RunStateRow {
  id: number | null;
  /** The kind of the run: `yourls`, `bitly`, or `csv`. */
  kind: string | null;
  status: string | null;
  fingerprint: string | null;
  settings: string | null;
  links_total: number | null;
  links_done: number | null;
  totals_total: number | null;
  totals_done: number | null;
  rows_written: number | null;
  holder: string | null;
  /** Other open runs of the domain with another fingerprint (Q131). */
  other_open: number;
  allowed: number;
}

export function runStateStatement(scope: RunScope): SqlStatement {
  return {
    sql: `SELECT r.id, r.kind, r.status, r.fingerprint, r.settings, r.links_total, r.links_done,
        r.totals_total, r.totals_done, r.rows_written, ${HOLDER} AS holder,
        COALESCE(${OTHER_OPEN}, 0) AS other_open, ${ALLOWED} AS allowed, ?3 AS rows
      FROM (SELECT ?2 AS run_id) one
      LEFT JOIN import_runs r ON r.domain_id = ?1 AND r.id = one.run_id`,
    params: scopeParams(scope, 0),
  };
}

/**
 * What a batch is, for its gate:
 * - `write`: links, totals, and `finish` of a YOURLS run.
 * - `links`: links and `finish` of a link-only run (`bitly`, `csv`).
 * - `clear`: the first step of `clear` (YOURLS only).
 * - `clearing`: a later step of `clear`. The first step must have run.
 * - `clear_end`: the last step of `clear`. Also, no imported number may be left.
 */
export type GateMode = "write" | "links" | "clear" | "clearing" | "clear_end";

/**
 * Why a run cannot write, or null when it can. The same test as `gateStatement`.
 * - `wrong_kind`: the step is not for a run of this kind (totals, `finish` with a cursor, or
 *   `clear` of a link-only run; links of the YOURLS kind as a link-only batch).
 * - `import_open`: another run of the domain with another fingerprint is open (Q131).
 * - `clearing`: a link-only run waits while the YOURLS numbers are removed.
 */
export type GateProblem =
  | "no_run"
  | "wrong_kind"
  | "not_open"
  | "import_open"
  | "clear_needed"
  | "clearing"
  | "not_clearing"
  | "budget";

/** True when a run of this kind may write a batch of this mode. */
export function kindFits(kind: string | null, mode: GateMode): boolean {
  return mode === "links" ? isLinkOnly(kind) : kind === "yourls";
}

/**
 * The problem that the state shows. For `clear_end` it cannot show imported numbers that are
 * left: `clearLeftStatement` reads that.
 */
export function gateProblem(state: RunStateRow, rows: number, mode: GateMode): GateProblem | null {
  if (state.id === null) return "no_run";
  if (!kindFits(state.kind, mode)) return "wrong_kind";
  if (mode === "write" || mode === "links") {
    if (!(OPEN_STATUSES as readonly (string | null)[]).includes(state.status)) return "not_open";
    if (state.other_open > 0) return "import_open";
    if (mode === "write" && state.holder !== null && state.holder !== state.fingerprint) {
      return "clear_needed";
    }
    if (mode === "links" && state.holder === CLEARING) return "clearing";
  }
  if ((mode === "clearing" || mode === "clear_end") && state.holder !== CLEARING) {
    return "not_clearing";
  }
  if (rows > state.allowed) return "budget";
  return null;
}

/** No other run of the domain with another fingerprint than the run `g` is open (Q131). */
const NO_OTHER_OPEN = `NOT EXISTS (SELECT 1 FROM import_runs o
           WHERE o.domain_id = ?1 AND o.id <> ?2 AND o.status IN ('running', 'paused')
             AND o.fingerprint <> g.fingerprint)`;

/** A YOURLS run: it is open, and the domain holds no other import (no `clear` needed or going on). */
const OPEN_WRITE = `AND g.status IN ('running', 'paused')
         AND NOT EXISTS (SELECT 1 FROM settings f
           WHERE f.domain_id = ?1 AND f.key = 'import_fingerprint' AND f.value <> g.fingerprint)`;

/** A link-only run: it is open, and the YOURLS numbers of the domain are not being removed. */
const OPEN_LINKS = `AND g.status IN ('running', 'paused')
         AND NOT EXISTS (SELECT 1 FROM settings f
           WHERE f.domain_id = ?1 AND f.key = 'import_fingerprint' AND f.value = '${CLEARING}')`;

/**
 * The first statement of every write batch. It writes nothing when the run may write
 * `rows` rows. Else it tries to write a `write_usage` row with `clicks_stopped = 2`, which
 * the CHECK of that column refuses: the statement fails, and D1 rolls back the whole batch.
 *
 * `write`: the run is on the domain, it is a YOURLS run, it is open, the domain holds no other
 * import (no `clear` needed and none going on), no other run with another fingerprint is open,
 * and `rows` fit in today's budget. `links`: the run is on the domain, it has the link-only
 * kind `kind` (?10), it is open, the domain is not in `clearing`, no other run with another
 * fingerprint is open, and `rows` fit. It does not look at the holder. `clear`: the run is a
 * YOURLS run on the domain, and `rows` fit. `clearing`: also, the domain is in `clearing` (the
 * first step of `clear` ran, with its audit event). `clear_end`: also, no row of the domain
 * has an imported number. So a client cannot skip a step with a position that it made up.
 */
export function gateStatement(
  scope: RunScope,
  rows: number,
  mode: GateMode,
  kind: ImportKind = "yourls",
): SqlStatement {
  if (!kindFits(kind, mode)) throw new RangeError(`A ${mode} batch is not for a ${kind} run.`);
  const params = scopeParams(scope, rows);
  let runTest: string;
  if (mode === "links") {
    runTest = `AND g.kind = ?10 ${OPEN_LINKS} AND ${NO_OTHER_OPEN}`;
    params.push(kind);
  } else if (mode === "write") {
    runTest = `AND g.kind = 'yourls' ${OPEN_WRITE} AND ${NO_OTHER_OPEN}`;
  } else {
    runTest = "AND g.kind = 'yourls'";
  }
  const clearing =
    mode === "clearing" || mode === "clear_end"
      ? `AND EXISTS (SELECT 1 FROM settings f
           WHERE f.domain_id = ?1 AND f.key = 'import_fingerprint' AND f.value = '${CLEARING}')`
      : "";
  const nothingLeft = mode === "clear_end" ? CLEAR_NOTHING_LEFT : "";
  return {
    sql: `INSERT INTO write_usage (day, clicks_stopped)
      SELECT ?4, 2
      WHERE NOT (
        EXISTS (SELECT 1 FROM import_runs g WHERE g.domain_id = ?1 AND g.id = ?2 ${runTest})
        ${clearing} ${nothingLeft}
        AND ?3 <= ${ALLOWED})`,
    params,
  };
}

/** Adds the rows of a batch to today's `import_rows`. Not a domain table. */
export function usageStatement(today: number, rows: number): SqlStatement {
  return {
    sql: `INSERT INTO write_usage (day, import_rows) VALUES (?1, ?2)
      ON CONFLICT (day) DO UPDATE SET import_rows = import_rows + excluded.import_rows`,
    params: [today, rows],
  };
}

/**
 * The counters of a run: the rows written, and the links and total rows done. A count only
 * goes up, so a batch sent two times does not change it. `status` (when given) replaces an
 * open status.
 */
export function progressStatement(
  domainId: number,
  runId: number,
  p: { rows: number; now: number; linksEnd?: number; totalsEnd?: number; status?: RunStatus },
): SqlStatement {
  return {
    sql: `UPDATE import_runs SET rows_written = rows_written + ?3, updated_at = ?4,
        links_done = MAX(links_done, MIN(links_total, ?5)),
        totals_done = MAX(totals_done, MIN(totals_total, ?6)),
        status = CASE WHEN ?7 IS NOT NULL AND status IN ('running', 'paused') THEN ?7
                      ELSE status END
      WHERE domain_id = ?1 AND id = ?2`,
    params: [domainId, runId, p.rows, p.now, p.linksEnd ?? 0, p.totalsEnd ?? 0, p.status ?? null],
  };
}

/** Sets the domain's `import_fingerprint` to the run's, when the domain has none. */
export function holderStatement(domainId: number, runId: number): SqlStatement {
  return {
    sql: `INSERT INTO settings (domain_id, key, value)
      SELECT r.domain_id, 'import_fingerprint', r.fingerprint FROM import_runs r
      WHERE r.domain_id = ?1 AND r.id = ?2
      ON CONFLICT (domain_id, key) DO NOTHING`,
    params: [domainId, runId],
  };
}

/** A run that the budget stopped for today. Only a running run. */
export function pauseStatement(domainId: number, runId: number, now: number): SqlStatement {
  return {
    sql: `UPDATE import_runs SET status = 'paused', updated_at = ?3
      WHERE domain_id = ?1 AND id = ?2 AND status = 'running'`,
    params: [domainId, runId, now],
  };
}

// ---------------------------------------------------------------------------------------
// Start a run

export interface NewRun {
  domainId: number;
  kind: ImportKind;
  source: "admin" | "cli";
  fingerprint: string;
  settingsJson: string;
  reportJson: string | null;
  linksTotal: number;
  totalsTotal: number;
  createdBy: number | null;
  now: number;
  /**
   * YOURLS `next_id` as decimal text, and `YOURLS_URL_CONVERT` (Q54). Null: not in the dump.
   * Only a YOURLS run stores them: for a link-only run they are never written.
   */
  nextId: string | null;
  convert: 36 | 62;
}

/**
 * Starts a run: the run row, and for a YOURLS run the YOURLS keyword numbers of the domain
 * (Q54). The run row is the result of the first statement. A link-only run never writes
 * `yourls_next_id` or `yourls_convert`, whatever `nextId` is.
 *
 * It does not stop another open run. The gate of every write batch refuses a run while
 * another run with another fingerprint is open (Q131), so the owner finishes or stops the
 * open run first. The first `clear` step stops the open YOURLS runs, which the owner confirms.
 */
export function startRunStatements(run: NewRun): SqlStatement[] {
  if (!kindTarget(run.kind))
    throw new RangeError("The kind of an import is yourls, bitly, or csv.");
  const out: SqlStatement[] = [
    {
      sql: `INSERT INTO import_runs (domain_id, kind, source, status, fingerprint, settings,
          report, links_total, totals_total, created_by, created_at, updated_at)
        VALUES (?1, ?2, ?3, 'running', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
        RETURNING *`,
      params: [
        run.domainId,
        run.kind,
        run.source,
        run.fingerprint,
        run.settingsJson,
        run.reportJson,
        run.linksTotal,
        run.totalsTotal,
        run.createdBy,
        run.now,
      ],
    },
  ];
  if (run.kind === "yourls" && run.nextId !== null) {
    for (const [key, value] of [
      ["yourls_next_id", run.nextId],
      ["yourls_convert", String(run.convert)],
    ] as const) {
      out.push({
        sql: `INSERT INTO settings (domain_id, key, value) VALUES (?1, ?2, ?3)
          ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value
          WHERE settings.value <> excluded.value`,
        params: [run.domainId, key, value],
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Links

/** A link as the statements read it from JSON. Values are checked and normalized. */
export interface LinkRowJson {
  slug: string;
  destination: string;
  title: string | null;
  /** YOURLS has no notes. Other importers may have one. */
  note: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  /** JSON text of the custom parameters, or null. */
  utm_extra: string | null;
  /** Null: a new link gets the `created_at` of its run row, a matched link keeps its date. */
  created_at: number | null;
  /** Null: a new link gets 0, a matched link keeps its offset. */
  offset: number | null;
  /** Link-only runs: the tags (checked, lowercase, at most 20). Never on a tombstone. */
  tags?: string[];
  /** Link-only runs: a tombstone, made as a deleted link when the slug is free. */
  deleted?: true;
}

/** A link of the domain with one of the slugs of a batch, as it is now. */
export interface LinkStateRow {
  slug: string;
  id: number | null;
  source: string | null;
  import_kind: string | null;
  destination: string | null;
  deleted: number | null;
  offset: number | null;
}

/** The links with the slugs of `slugsJson` (a JSON array of slugs), one row for each slug. */
export function linkStateStatement(domainId: number, slugsJson: string): SqlStatement {
  return {
    sql: `SELECT j.value AS slug, l.id, l.source, l.import_kind, l.destination,
        l.deleted_at IS NOT NULL AS deleted, l.imported_click_offset AS offset
      FROM json_each(?2) j
      LEFT JOIN links l ON l.domain_id = ?1 AND l.slug = j.value
      ORDER BY j.key`,
    params: [domainId, slugsJson],
  };
}

/*
 * The parameters of the link statements: ?1 the domain, ?2 the links of the batch (JSON),
 * ?3 the source and ?4 the import kind of the run's links (from `kindTarget`; ?4 is NULL for
 * YOURLS). Each statement names the others it has.
 *
 * Reads: a batch reads its own links, never every link of the domain. Every join of the
 * batch JSON (?2) with the links is a CROSS JOIN with the JSON on the left (`BATCH_LINKS`).
 * So the JSON is the outer loop, and each link is one lookup by `(domain_id, slug)`. With a
 * plain `JOIN`, SQLite walks every link of the domain and reads the JSON for each one: one
 * statement read about 500,000 rows at 5,000 links. The tags statement does the same with its
 * entries (?5), and the totals statements with `TOTALS_LINK`. A count of the tags of one link
 * names `+y.domain_id`, so it is a lookup by `(link_id, tag)` and not every tag of the domain.
 * test/worker/import-reads.test.ts measures the rows read at 100 and at 5,000 links, for a
 * YOURLS batch and for a link-only batch with tags.
 */

/** The batch links `j` with the link `l` of the same slug, if there is one. */
const BATCH_LINKS = `json_each(?2) j
          CROSS JOIN links l ON l.domain_id = ?1 AND l.slug = json_extract(j.value, '$.slug')`;
/** A link of the batch (`j`) that is live, not a tombstone. */
const LIVE_ITEM = `json_extract(j.value, '$.deleted') IS NOT 1`;
/** A link of the batch (`j`) that is a tombstone. */
const TOMBSTONE_ITEM = `json_extract(j.value, '$.deleted') IS 1`;
/**
 * A link of the batch (`j`) that is `matched` with the link `l`: `l` has the source and the
 * import kind of the run (?3, ?4), is not deleted, and has the same destination, and `j` is
 * live. A tombstone never matches a link: an import never deletes a link.
 */
const MATCHED = `l.source = ?3 AND l.import_kind IS ?4 AND l.deleted_at IS NULL
      AND l.destination = json_extract(j.value, '$.destination') AND ${LIVE_ITEM}`;
/**
 * The same without the destination: a live link of the run's own kind on the slug. Only for
 * the offset of a run with the click counts set to 0 (`reset`, Q132, Phase 5 review, I6): the
 * owner may have changed the destination of an imported link in CLCK, and "set to 0" must
 * still reach its count. The date and the tags of such a link do not change (`MATCHED`).
 */
const MATCHED_ANY_DESTINATION = `l.source = ?3 AND l.import_kind IS ?4 AND l.deleted_at IS NULL
      AND ${LIVE_ITEM}`;
/** The links whose offset a batch can change. `reset`: the run sets click counts to 0. */
const offsetMatch = (reset: boolean | undefined) => (reset ? MATCHED_ANY_DESTINATION : MATCHED);
/** A null offset or date in the batch is "keep": `<>` with NULL is not true, so no change. */
const OFFSET_CHANGES = `l.imported_click_offset <> CAST(json_extract(j.value, '$.offset') AS INTEGER)`;
const CREATED_CHANGES = `l.created_at <> CAST(json_extract(j.value, '$.created_at') AS INTEGER)`;

/**
 * The setting "Add tags to links that exist" (Q138) of the run ?5: `addTags` in its settings.
 * It is fixed when the run starts, and part of its fingerprint.
 */
const ADD_TAGS = `COALESCE((SELECT json_extract(m.settings, '$.addTags') FROM import_runs m
      WHERE m.domain_id = ?1 AND m.id = ?5 AND json_valid(m.settings)), 0) IS 1`;

/**
 * The matched links of the batch that can get tags (`m`), only with "Add tags to links that
 * exist": for each one, the number of tags that it has (`had`) and the tags of the batch link
 * that it does not have yet (`missing`, a JSON array; the tags of a batch link are distinct).
 *
 * It is a materialized CTE, so the tags of a matched link are read one time: a count of the
 * tags that it has, and one lookup for each tag of the file. The 20-tag rule and both lists of
 * the plan then read `m` only. Without it, each use ran the subqueries again, and a batch of
 * 100 links with 20 tags read about 9,500 rows (Phase 5 review, I2).
 */
const MATCHED_TAGS = `m AS MATERIALIZED (
        SELECT l.slug AS slug, l.destination AS destination,
          (SELECT COUNT(*) FROM link_tags y
            WHERE +y.domain_id = ?1 AND y.link_id = l.id) AS had,
          json((SELECT json_group_array(t.value)
            FROM json_each(json_extract(j.value, '$.tags')) t
            WHERE NOT EXISTS (SELECT 1 FROM link_tags x
              WHERE +x.domain_id = ?1 AND x.link_id = l.id AND x.tag = t.value))) AS missing
        FROM ${BATCH_LINKS}
        WHERE ${ADD_TAGS} AND ${MATCHED}
          AND json_array_length(json_extract(j.value, '$.tags')) > 0)`;
/** A link of `m` has at most 20 tags after the batch (Q138). */
const TAGS_FIT = `m.had + json_array_length(m.missing) <= ${TAGS_MAX}`;

/** A slug of the batch (`j`) that is no link of the domain. */
const NEW_SLUG = `NOT EXISTS (SELECT 1 FROM links l
            WHERE l.domain_id = ?1 AND l.slug = json_extract(j.value, '$.slug'))`;

/** What a links batch changes: the numbers for `linkBatchRows`. */
export interface LinkPlan {
  /** Live links that the batch makes. */
  new_links: number;
  /** Tombstones that the batch makes. */
  new_tombstones: number;
  /** Matched links whose offset changes. */
  changed_links: number;
  /** Matched links whose `created_at` changes. */
  created_links: number;
  /** Older open runs of the domain with the same fingerprint, which the batch stops. */
  other_runs: number;
  /**
   * JSON `[slug, …]`: the slugs of the batch that are no link of the domain. The batch makes
   * the `link_totals` row of these links only, so the rows counted are the rows written.
   */
  new_slugs: string;
  /** JSON `[{slug, destination, tags}, …]`: the tags of the links that the batch makes. */
  new_tags: string;
  /**
   * JSON `[{slug, destination, tags}, …]`: the tags that matched links get, only with "Add
   * tags to links that exist", only the tags that they do not have, and only for a link that
   * keeps at most 20 tags.
   */
  matched_tags: string;
  /** JSON `[slug, …]`: matched links that would have more than 20 tags. They get none. */
  tags_over: string;
}

/**
 * The links of a batch that the batch makes or changes, the tags that it adds, and the runs
 * that it stops. `reset`: the run sets click counts to 0, so the offset of a link of the run's
 * own kind changes also when its destination is another one (`MATCHED_ANY_DESTINATION`).
 * Parameters: ?1 to ?4 (above), ?5 the run.
 */
export function linkPlanStatement(
  domainId: number,
  runId: number,
  linksJson: string,
  target: Pick<KindTarget, "source" | "importKind">,
  options: { reset?: boolean } = {},
): SqlStatement {
  return {
    sql: `WITH ${MATCHED_TAGS}
      SELECT
        (SELECT COUNT(*) FROM json_each(?2) j
          WHERE ${LIVE_ITEM} AND ${NEW_SLUG}) AS new_links,
        (SELECT COUNT(*) FROM json_each(?2) j
          WHERE ${TOMBSTONE_ITEM} AND ${NEW_SLUG}) AS new_tombstones,
        (SELECT COUNT(*) FROM ${BATCH_LINKS}
          WHERE ${offsetMatch(options.reset)} AND ${OFFSET_CHANGES}) AS changed_links,
        (SELECT COUNT(*) FROM ${BATCH_LINKS}
          WHERE ${MATCHED} AND ${CREATED_CHANGES}) AS created_links,
        (SELECT COUNT(*) FROM import_runs r
          WHERE r.domain_id = ?1 AND r.id <> ?5 AND r.status IN ('running', 'paused')
            AND r.fingerprint = (SELECT k.fingerprint FROM import_runs k
              WHERE k.domain_id = ?1 AND k.id = ?5)) AS other_runs,
        (SELECT json_group_array(json_extract(j.value, '$.slug')) FROM json_each(?2) j
          WHERE ${NEW_SLUG}) AS new_slugs,
        (SELECT json_group_array(json_object('slug', json_extract(j.value, '$.slug'),
            'destination', json_extract(j.value, '$.destination'),
            'tags', json(json_extract(j.value, '$.tags'))))
          FROM json_each(?2) j
          WHERE ${LIVE_ITEM} AND json_array_length(json_extract(j.value, '$.tags')) > 0
            AND ${NEW_SLUG}) AS new_tags,
        (SELECT json_group_array(json_object('slug', m.slug, 'destination', m.destination,
            'tags', json(m.missing)))
          FROM m WHERE ${TAGS_FIT} AND json_array_length(m.missing) > 0) AS matched_tags,
        (SELECT json_group_array(m.slug) FROM m WHERE NOT (${TAGS_FIT})) AS tags_over`,
    params: [domainId, linksJson, target.source, target.importKind, runId],
  };
}

/** The tags that a links batch adds: one entry for each link, from its plan. */
export interface TagEntry {
  slug: string;
  destination: string;
  tags: string[];
}

/** The tag entries of a plan (`new_tags` and `matched_tags`), checked. */
export function tagEntries(plan: Pick<LinkPlan, "new_tags" | "matched_tags">): TagEntry[] {
  const read = (text: string): TagEntry[] => {
    const value: unknown = JSON.parse(text || "[]");
    if (!Array.isArray(value)) throw new Error("The tag plan is not a list.");
    return value.map((e) => {
      const entry = e as Partial<TagEntry> | null;
      if (
        typeof entry?.slug !== "string" ||
        typeof entry.destination !== "string" ||
        !Array.isArray(entry.tags) ||
        !entry.tags.every((t) => typeof t === "string")
      ) {
        throw new Error("The tag plan is not a list of links and tags.");
      }
      return { slug: entry.slug, destination: entry.destination, tags: entry.tags };
    });
  };
  return [...read(plan.new_tags), ...read(plan.matched_tags)];
}

/** The tags that a links batch adds, from its plan. */
export function tagCount(plan: Pick<LinkPlan, "new_tags" | "matched_tags">): number {
  return tagEntries(plan).reduce((n, e) => n + e.tags.length, 0);
}

/**
 * The rows that a links batch writes, from `linkPlanStatement`. `setsHolder`: a YOURLS batch
 * on a domain that holds no import, which sets the holder (a `settings` row). A link-only
 * batch never sets it. The offset and the date of a matched link change in two statements,
 * so a link with both changes writes the rows of each (measured).
 */
export function linkBatchRows(plan: LinkPlan, setsHolder: boolean): number {
  return (
    ROWS.newLink * plan.new_links +
    ROWS.newTombstone * plan.new_tombstones +
    ROWS.tag * tagCount(plan) +
    ROWS.changedOffset * plan.changed_links +
    ROWS.changedCreated * plan.created_links +
    plan.other_runs +
    ROWS.call +
    (setsHolder ? ROWS.setting : 0)
  );
}

/**
 * Stops the other open runs of the domain with the same fingerprint: an older run of the same
 * file and settings, which this run replaces. It is part of a links batch, after the gate. A
 * run with another fingerprint is never stopped here: the gate refuses the batch while one is
 * open (Q131), and the owner stops it.
 */
export function stopOtherRunsStatement(domainId: number, runId: number, now: number): SqlStatement {
  return {
    sql: `UPDATE import_runs SET status = 'stopped', updated_at = ?3
      WHERE domain_id = ?1 AND id <> ?2 AND status IN ('running', 'paused')
        AND fingerprint = (SELECT r.fingerprint FROM import_runs r
          WHERE r.domain_id = ?1 AND r.id = ?2)`,
    params: [domainId, runId, now],
  };
}

/** A slug that is safe in a JSON path as `$."<slug>"`: the characters of every slug. */
const PATH_SAFE_SLUG = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The offset and the date of each link of a batch, by slug, as a JSON object. The `UPDATE`
 * statements read the value of a row with one `json_extract`, instead of reading every link of
 * the batch for each row.
 */
function bySlugJson(links: readonly LinkRowJson[]): string {
  const out: Record<string, { offset: number | null; created_at: number | null }> = {};
  for (const l of links) {
    if (!PATH_SAFE_SLUG.test(l.slug)) throw new RangeError("A slug of the batch is not valid.");
    // A slug such as `__proto__` is a key like any other.
    Object.defineProperty(out, l.slug, {
      value: { offset: l.offset, created_at: l.created_at },
      enumerable: true,
    });
  }
  return JSON.stringify(out);
}

/** The value of the link `<table>.slug` in the object of ?5 (`bySlugJson`). */
const byslug = (table: string, field: "offset" | "created_at") =>
  `CAST(json_extract(?5, '$."' || ${table}.slug || '".${field}') AS INTEGER)`;

/**
 * The data statements of a links batch, in order: `sort_clicks` of the matched links moves
 * by the change of the offset (before the offset changes), the offset of the matched links,
 * their `created_at`, the new links and tombstones, and the `link_totals` row of each new
 * link (`sort_clicks` = the offset). An existing link that is not matched does not change.
 *
 * The offset and the date are two statements, each with only its column in `SET`: SQLite
 * writes the index entry of `links_domain_created` again for every row whose `created_at` is
 * in `SET`, also when the value stays the same. So a change of the offset alone writes 3 rows
 * (`ROWS.changedOffset`), not 4 (Phase 2 had one statement and counted 1 row low). The rows to
 * change are found by ID (`+domain_id` keeps SQLite from walking the domain's links by its
 * index), and the value of each comes from the object of ?5.
 *
 * A null offset or `created_at` in the batch keeps the value of a matched link (`COALESCE`).
 * A new link with a null offset gets 0, and with a null `created_at` the `created_at` of its
 * run row, so a batch sent again and a resumed run store the same date. A tombstone gets
 * `deleted_at` = `updated_at` = the time of the batch, and the offset 0.
 *
 * `created_at` of a matched link is the date of the link in the file, as this dry run read it.
 * So a second import with the right time zone corrects the dates of the links.
 *
 * The `link_totals` row is made only for the slugs that were no link when the plan was read
 * (`newSlugsJson`, the `new_slugs` of the plan): the links that the batch makes. An older link
 * without the row (made by the Worker of an older release during an update) gets it from the
 * daily job, and the batch writes no row that its plan did not count (Phase 5 review, I9).
 *
 * `linksJson` is the JSON text of `links`, made one time by the caller, which also gives it
 * to the plan (I8).
 *
 * Parameters: ?1 to ?4 (above); the updates: ?5 the batch by slug; the insert: ?5 the user,
 * ?6 the time of the batch, ?7 the run; the `link_totals` insert: ?2 the new slugs.
 */
export function linkWriteStatements(
  domainId: number,
  links: readonly LinkRowJson[],
  target: Pick<KindTarget, "source" | "importKind">,
  run: { runId: number; createdBy: number | null; now: number },
  json: { linksJson: string; newSlugsJson: string },
  options: { reset?: boolean } = {},
): SqlStatement[] {
  const { linksJson } = json;
  // The links whose offset changes: with `reset`, also a link with another destination.
  const offsetMatched = offsetMatch(options.reset);
  const own: SqlParam[] = [domainId, linksJson, target.source, target.importKind];
  const update = [...own, bySlugJson(links)];
  return [
    {
      sql: `UPDATE link_totals SET sort_clicks = sort_clicks + (
          SELECT COALESCE(${byslug("l", "offset")}, l.imported_click_offset)
            - l.imported_click_offset
          FROM links l WHERE l.domain_id = ?1 AND l.id = link_totals.link_id)
        WHERE domain_id = ?1 AND link_id IN (
          SELECT l.id FROM ${BATCH_LINKS}
          WHERE ${offsetMatched} AND ${OFFSET_CHANGES})`,
      params: update,
    },
    {
      sql: `UPDATE links
        SET imported_click_offset = COALESCE(${byslug("links", "offset")}, imported_click_offset)
        WHERE +domain_id = ?1 AND id IN (
          SELECT l.id FROM ${BATCH_LINKS}
          WHERE ${offsetMatched} AND ${OFFSET_CHANGES})`,
      params: update,
    },
    {
      sql: `UPDATE links SET created_at = COALESCE(${byslug("links", "created_at")}, created_at)
        WHERE +domain_id = ?1 AND id IN (
          SELECT l.id FROM ${BATCH_LINKS}
          WHERE ${MATCHED} AND ${CREATED_CHANGES})`,
      params: update,
    },
    {
      sql: `INSERT INTO links (domain_id, slug, destination, title, note, status_code, query_mode,
          utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, source,
          import_kind, imported_click_offset, created_by, created_at, updated_at, deleted_at)
        SELECT ?1, json_extract(j.value, '$.slug'), json_extract(j.value, '$.destination'),
          json_extract(j.value, '$.title'), json_extract(j.value, '$.note'), d.default_status,
          'pass',
          json_extract(j.value, '$.utm_source'), json_extract(j.value, '$.utm_medium'),
          json_extract(j.value, '$.utm_campaign'), json_extract(j.value, '$.utm_term'),
          json_extract(j.value, '$.utm_content'), json_extract(j.value, '$.utm_extra'),
          ?3, ?4,
          CASE WHEN ${TOMBSTONE_ITEM} THEN 0
            ELSE COALESCE(CAST(json_extract(j.value, '$.offset') AS INTEGER), 0) END,
          ?5,
          COALESCE(CAST(json_extract(j.value, '$.created_at') AS INTEGER),
            (SELECT r.created_at FROM import_runs r WHERE r.domain_id = ?1 AND r.id = ?7)),
          ?6,
          CASE WHEN ${TOMBSTONE_ITEM} THEN ?6 END
        FROM json_each(?2) j JOIN domains d ON d.id = ?1
        WHERE true
        ON CONFLICT (domain_id, slug) DO NOTHING`,
      params: [...own, run.createdBy, run.now, run.runId],
    },
    {
      sql: `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
        SELECT l.domain_id, l.id, l.imported_click_offset
        FROM json_each(?2) n CROSS JOIN links l ON l.domain_id = ?1 AND l.slug = n.value
        WHERE true
        ON CONFLICT (domain_id, link_id) DO NOTHING`,
      params: [domainId, json.newSlugsJson],
    },
  ];
}

/**
 * The tags of a link-only batch: the entries of its plan (`tagEntries`, as JSON in ?5), each
 * on the link of its slug when that link is of the run's own kind, live, and has the
 * destination of the entry (a link that the batch made is such a link), and only when the
 * link then has at most 20 tags. A tag that is there already writes nothing. So the rows
 * written are at most the rows counted.
 *
 * The entries that pass are a materialized CTE: the test of a link (its kind, and its count
 * of 20) runs one time for each entry, before any tag is inserted, not one time for each tag.
 * So the count of 20 is the count before the batch, for every tag.
 *
 * Parameters: ?1, ?3, ?4 (above; ?2 is not used), ?5 the entries.
 */
export function tagWriteStatement(
  domainId: number,
  target: Pick<KindTarget, "source" | "importKind">,
  entriesJson: string,
): SqlStatement {
  return {
    sql: `WITH e AS MATERIALIZED (
        SELECT l.id AS id, json_extract(p.value, '$.tags') AS tags
        FROM json_each(?5) p
        CROSS JOIN links l ON l.domain_id = ?1 AND l.slug = json_extract(p.value, '$.slug')
        WHERE l.source = ?3 AND l.import_kind IS ?4 AND l.deleted_at IS NULL
          AND l.destination = json_extract(p.value, '$.destination')
          AND (SELECT COUNT(*) FROM link_tags y WHERE +y.domain_id = ?1 AND y.link_id = l.id)
            + (SELECT COUNT(*) FROM json_each(json_extract(p.value, '$.tags')) u
              WHERE NOT EXISTS (SELECT 1 FROM link_tags z
                WHERE +z.domain_id = ?1 AND z.link_id = l.id AND z.tag = u.value)) <= ${TAGS_MAX})
      INSERT INTO link_tags (domain_id, link_id, tag)
      SELECT ?1, e.id, t.value FROM e CROSS JOIN json_each(e.tags) t
      WHERE true
      ON CONFLICT DO NOTHING`,
    params: [domainId, null, target.source, target.importKind, entriesJson],
  };
}

/**
 * What a links batch did with one link, from the rows before and after the batch. `reset`: the
 * run sets click counts to 0, and a live link of the run's own kind with another destination
 * is `matched` too (its count went to 0, and nothing else of it changed).
 */
export function linkStatus(
  sent: { destination: string; deleted?: boolean },
  before: LinkStateRow | undefined,
  after: LinkStateRow | undefined,
  target: Pick<KindTarget, "source" | "importKind">,
  options: { reset?: boolean } = {},
): { id: number | null; status: "created" | "matched" | "kept" } {
  // The run's own kind, the same destination, and live (or, for a tombstone, deleted).
  const tombstone = sent.deleted === true;
  const ours = (row: LinkStateRow | undefined, anyDestination = false) =>
    row !== undefined &&
    row.id !== null &&
    row.source === target.source &&
    (row.import_kind ?? null) === target.importKind &&
    Boolean(row.deleted) === tombstone &&
    (anyDestination || row.destination === sent.destination);
  if (before?.id === null || before === undefined) {
    return ours(after)
      ? { id: after?.id ?? null, status: "created" }
      : { id: null, status: "kept" };
  }
  return ours(before, options.reset === true && !tombstone)
    ? { id: before.id, status: "matched" }
    : { id: null, status: "kept" };
}

// ---------------------------------------------------------------------------------------
// Totals

/**
 * The link of a total row (`j`): a `yourls-import` link of this domain that is not deleted.
 * A `CROSS JOIN` after the batch JSON, so each row is one lookup by ID (see `BATCH_LINKS`).
 */
const TOTALS_LINK = `CROSS JOIN links l ON l.domain_id = ?1
      AND l.id = CAST(json_extract(j.value, '$.link') AS INTEGER)
      AND l.source = 'yourls-import' AND l.deleted_at IS NULL`;

/**
 * The data statements of a totals batch: the `imported` columns of `daily_link_stats` and
 * `daily_dim_stats`, with set semantics. A row whose link is not a `yourls-import` link of
 * this domain (or is deleted) is dropped by the join.
 */
export function totalsWriteStatements(
  domainId: number,
  daysJson: string,
  dimsJson: string,
): SqlStatement[] {
  const link = TOTALS_LINK;
  return [
    {
      sql: `INSERT INTO daily_link_stats (domain_id, link_id, day, imported, imported_bots)
        SELECT ?1, l.id, CAST(json_extract(j.value, '$.day') AS INTEGER),
          CAST(json_extract(j.value, '$.imported') AS INTEGER),
          CAST(json_extract(j.value, '$.imported_bots') AS INTEGER)
        FROM json_each(?2) j ${link}
        WHERE true
        ON CONFLICT (domain_id, link_id, day) DO UPDATE SET imported = excluded.imported,
          imported_bots = excluded.imported_bots
        WHERE daily_link_stats.imported <> excluded.imported
          OR daily_link_stats.imported_bots <> excluded.imported_bots`,
      params: [domainId, daysJson],
    },
    {
      sql: `INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, imported)
        SELECT ?1, l.id, CAST(json_extract(j.value, '$.day') AS INTEGER),
          json_extract(j.value, '$.dim'), json_extract(j.value, '$.value'),
          CAST(json_extract(j.value, '$.imported') AS INTEGER)
        FROM json_each(?2) j ${link}
        WHERE true
        ON CONFLICT (domain_id, link_id, day, dim, value) DO UPDATE SET imported = excluded.imported
        WHERE daily_dim_stats.imported <> excluded.imported`,
      params: [domainId, dimsJson],
    },
  ];
}

/**
 * The rows of a totals batch that the batch changes: a row that is not stored yet, or that
 * is stored with other numbers. A row that is stored as it is changes nothing (the write
 * statements skip it), so it is not counted against the budget. So a batch that is sent
 * again, and the same file imported again, cost only the rows of each call.
 *
 * ?2 is the day rows and ?3 the breakdown rows, as in `totalsWriteStatements`.
 */
export function totalsPlanStatement(
  domainId: number,
  daysJson: string,
  dimsJson: string,
): SqlStatement {
  return {
    sql: `SELECT
        (SELECT COUNT(*) FROM json_each(?2) j ${TOTALS_LINK}
          LEFT JOIN daily_link_stats s ON s.domain_id = ?1 AND s.link_id = l.id
            AND s.day = CAST(json_extract(j.value, '$.day') AS INTEGER)
          WHERE s.link_id IS NULL
            OR s.imported <> CAST(json_extract(j.value, '$.imported') AS INTEGER)
            OR s.imported_bots <> CAST(json_extract(j.value, '$.imported_bots') AS INTEGER))
          AS days,
        (SELECT COUNT(*) FROM json_each(?3) j ${TOTALS_LINK}
          LEFT JOIN daily_dim_stats s ON s.domain_id = ?1 AND s.link_id = l.id
            AND s.day = CAST(json_extract(j.value, '$.day') AS INTEGER)
            AND s.dim = json_extract(j.value, '$.dim')
            AND s.value = json_extract(j.value, '$.value')
          WHERE s.link_id IS NULL
            OR s.imported <> CAST(json_extract(j.value, '$.imported') AS INTEGER)) AS dims`,
    params: [domainId, daysJson, dimsJson],
  };
}

/** The rows that a totals batch writes, from `totalsPlanStatement` and the domain's import. */
export function totalsBatchRows(plan: { days: number; dims: number }, holder: boolean): number {
  return plan.days + plan.dims + ROWS.call + (holder ? 0 : ROWS.setting);
}

// ---------------------------------------------------------------------------------------
// Finish

/** The next `yourls-import` links after `after`, by ID, and whether `finish` changes each. */
export function finishPlanStatement(domainId: number, after: number, limit: number): SqlStatement {
  return {
    sql: `SELECT p.id, (p.missing OR p.t_imported <> p.imported OR p.t_bots <> p.imported_bots
          OR p.t_sort <> p.offset + p.t_clicks + p.imported) AS changes
      FROM (
        SELECT l.id, l.imported_click_offset AS offset, t.link_id IS NULL AS missing,
          COALESCE(t.imported, 0) AS t_imported, COALESCE(t.imported_bots, 0) AS t_bots,
          COALESCE(t.sort_clicks, 0) AS t_sort, COALESCE(t.clicks, 0) AS t_clicks,
          COALESCE(s.imported, 0) AS imported, COALESCE(s.imported_bots, 0) AS imported_bots
        FROM links l
        LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id
        LEFT JOIN (
          SELECT x.link_id, SUM(x.imported) AS imported, SUM(x.imported_bots) AS imported_bots
          FROM daily_link_stats x
          WHERE x.domain_id = ?1 AND x.link_id IN (
            SELECT k.id FROM links k
            WHERE k.domain_id = ?1 AND k.source = 'yourls-import' AND k.id > ?2
            ORDER BY k.id LIMIT ?3)
          GROUP BY x.link_id) s ON s.link_id = l.id
        WHERE l.domain_id = ?1 AND l.source = 'yourls-import' AND l.id > ?2
        ORDER BY l.id LIMIT ?3) p`,
    params: [domainId, after, limit],
  };
}

/**
 * Sets `imported`, `imported_bots`, and `sort_clicks` of the `yourls-import` links with an ID
 * in (`after`, `upTo`], from `daily_link_stats`. A row that does not change is not written.
 */
export function finishLinksStatement(domainId: number, after: number, upTo: number): SqlStatement {
  return {
    sql: `INSERT INTO link_totals (domain_id, link_id, imported, imported_bots, sort_clicks)
      SELECT ?1, l.id, COALESCE(s.imported, 0), COALESCE(s.imported_bots, 0),
        l.imported_click_offset + COALESCE(t.clicks, 0) + COALESCE(s.imported, 0)
      FROM links l
      LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id
      LEFT JOIN (
        SELECT x.link_id, SUM(x.imported) AS imported, SUM(x.imported_bots) AS imported_bots
        FROM daily_link_stats x
        WHERE x.domain_id = ?1 AND x.link_id > ?2 AND x.link_id <= ?3
        GROUP BY x.link_id) s ON s.link_id = l.id
      WHERE l.domain_id = ?1 AND l.id > ?2 AND l.id <= ?3 AND l.source = 'yourls-import'
      ON CONFLICT (domain_id, link_id) DO UPDATE SET imported = excluded.imported,
        imported_bots = excluded.imported_bots, sort_clicks = excluded.sort_clicks
      WHERE link_totals.imported <> excluded.imported
        OR link_totals.imported_bots <> excluded.imported_bots
        OR link_totals.sort_clicks <> excluded.sort_clicks`,
    params: [domainId, after, upTo],
  };
}

/** The imported numbers of one day of a domain. */
export interface DayNumbers {
  day: number;
  imported: number;
  imported_bots: number;
}

/**
 * The reads of the last `finish` step. Each table is read one time, so the step stays inside
 * the row limit of a D1 query on the Free plan, also for a large import:
 * 1. The imported totals of each day of the domain, from the rows of `daily_link_stats` of
 *    its `yourls-import` links that have an imported number.
 * 2. The days of `daily_domain_stats` that have an imported number now.
 * `finishDomainChanges` compares the two lists.
 */
export function finishDomainReadStatements(domainId: number): SqlStatement[] {
  return [
    {
      sql: `SELECT x.day, SUM(x.imported) AS imported, SUM(x.imported_bots) AS imported_bots
        FROM daily_link_stats x
        WHERE x.domain_id = ?1 AND (x.imported <> 0 OR x.imported_bots <> 0)
          AND x.link_id IN (
            SELECT l.id FROM links l WHERE l.domain_id = ?1 AND l.source = 'yourls-import')
        GROUP BY x.day`,
      params: [domainId],
    },
    {
      sql: `SELECT day, imported, imported_bots FROM daily_domain_stats
        WHERE domain_id = ?1 AND (imported <> 0 OR imported_bots <> 0)`,
      params: [domainId],
    },
  ];
}

/** What the last `finish` step changes in `daily_domain_stats`. */
export interface DomainDayChanges {
  /** Days that get these numbers: a new row, or other numbers. */
  set: DayNumbers[];
  /** Days that have imported numbers and no imported clicks any more: they become 0. */
  zero: number[];
}

/** Compares the totals of `daily_link_stats` (`sums`) with `daily_domain_stats` (`current`). */
export function finishDomainChanges(
  sums: readonly DayNumbers[],
  current: readonly DayNumbers[],
): DomainDayChanges {
  const now = new Map(current.map((d) => [d.day, d]));
  const wanted = new Set(sums.map((d) => d.day));
  return {
    set: sums
      .filter((d) => {
        const row = now.get(d.day);
        return !row || row.imported !== d.imported || row.imported_bots !== d.imported_bots;
      })
      .map((d) => ({ day: d.day, imported: d.imported, imported_bots: d.imported_bots })),
    zero: current.filter((d) => !wanted.has(d.day)).map((d) => d.day),
  };
}

/** The rows of `daily_domain_stats` that `finishDomainStatements` writes. */
export function finishDomainRows(changes: DomainDayChanges): number {
  return changes.set.length + changes.zero.length;
}

/**
 * Sets the `imported` numbers of `daily_domain_stats`: each day of `changes.set` gets its
 * numbers, and each day of `changes.zero` gets 0. A row that then holds no number is deleted.
 * A row that already has its numbers is not written, so the statements can run two times.
 */
export function finishDomainStatements(
  domainId: number,
  changes: DomainDayChanges,
): SqlStatement[] {
  const live0 = "clicks = 0 AND uniques = 0 AND bots = 0";
  const stale = `(imported <> 0 OR imported_bots <> 0)
          AND day IN (SELECT CAST(j.value AS INTEGER) FROM json_each(?2) j)`;
  const zero = JSON.stringify(changes.zero);
  return [
    {
      sql: `INSERT INTO daily_domain_stats (domain_id, day, imported, imported_bots)
        SELECT ?1, CAST(json_extract(j.value, '$.day') AS INTEGER),
          CAST(json_extract(j.value, '$.imported') AS INTEGER),
          CAST(json_extract(j.value, '$.imported_bots') AS INTEGER)
        FROM json_each(?2) j
        WHERE true
        ON CONFLICT (domain_id, day) DO UPDATE SET imported = excluded.imported,
          imported_bots = excluded.imported_bots
        WHERE daily_domain_stats.imported <> excluded.imported
          OR daily_domain_stats.imported_bots <> excluded.imported_bots`,
      params: [domainId, JSON.stringify(changes.set)],
    },
    {
      sql: `DELETE FROM daily_domain_stats WHERE domain_id = ?1 AND ${stale} AND ${live0}`,
      params: [domainId, zero],
    },
    {
      sql: `UPDATE daily_domain_stats SET imported = 0, imported_bots = 0
        WHERE domain_id = ?1 AND ${stale}`,
      params: [domainId, zero],
    },
  ];
}

/** Sets an open run to `stopped` (the owner's "Stop this import"). Nothing else changes. */
export function stopRunStatement(domainId: number, runId: number, now: number): SqlStatement {
  return {
    sql: `UPDATE import_runs SET status = 'stopped', updated_at = ?3
      WHERE domain_id = ?1 AND id = ?2 AND status IN ('running', 'paused')`,
    params: [domainId, runId, now],
  };
}

/** Marks the run as done. */
export function doneStatement(domainId: number, runId: number, now: number): SqlStatement {
  return {
    sql: `UPDATE import_runs SET status = 'done', updated_at = ?3
      WHERE domain_id = ?1 AND id = ?2 AND status IN ('running', 'paused')`,
    params: [domainId, runId, now],
  };
}

/** An audit event with the domain name as the target, in the same batch as the change. */
export function eventStatement(
  domainId: number,
  type:
    | "import_started"
    | "import_cleared"
    | "import_finished"
    | "import_stopped"
    | "import_offsets_reset",
  userId: number | null,
  uaSummary: string | null,
  now: number,
): SqlStatement {
  return {
    sql: `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
      SELECT ?2, ?3, ?4, ?5, d.hostname FROM domains d WHERE d.id = ?1`,
    params: [domainId, userId, type, now, uaSummary],
  };
}

// ---------------------------------------------------------------------------------------
// Clear

/**
 * A table that `clear` sets to 0, with the key that orders its rows inside the domain (its
 * primary key after `domain_id`; for `links`, the ID).
 */
export interface ClearTable {
  name: "daily_dim_stats" | "daily_link_stats" | "link_totals" | "daily_domain_stats" | "links";
  key: readonly string[];
  /** The key types, to check a cursor. */
  keyTypes: readonly ("int" | "text")[];
  /** A row with imported numbers. */
  nonzero: string;
  /** A row that holds no number when its imported numbers are 0. Null: never deleted. */
  empty: string | null;
  set: string;
  /** Written rows for each changed row. */
  rowsEach: number;
}

export const CLEAR_TABLES: readonly ClearTable[] = [
  {
    name: "daily_dim_stats",
    key: ["link_id", "day", "dim", "value"],
    keyTypes: ["int", "int", "text", "text"],
    nonzero: "imported <> 0",
    empty: "clicks = 0",
    set: "imported = 0",
    rowsEach: 1,
  },
  {
    name: "daily_link_stats",
    key: ["link_id", "day"],
    keyTypes: ["int", "int"],
    nonzero: "(imported <> 0 OR imported_bots <> 0)",
    empty: "clicks = 0 AND uniques = 0 AND bots = 0",
    set: "imported = 0, imported_bots = 0",
    rowsEach: 1,
  },
  {
    name: "link_totals",
    key: ["link_id"],
    keyTypes: ["int"],
    nonzero: "(imported <> 0 OR imported_bots <> 0)",
    empty: null,
    // Every link keeps its row (Q52). `sort_clicks` loses the imported clicks.
    set: "sort_clicks = sort_clicks - imported, imported = 0, imported_bots = 0",
    rowsEach: ROWS.linkTotals,
  },
  {
    name: "daily_domain_stats",
    key: ["day"],
    keyTypes: ["int"],
    nonzero: "(imported <> 0 OR imported_bots <> 0)",
    empty: "clicks = 0 AND uniques = 0 AND bots = 0",
    set: "imported = 0, imported_bots = 0",
    rowsEach: 1,
  },
  {
    // The remainder of the YOURLS counter of an imported link (the counter minus the log
    // rows). Its step also takes it out of `sort_clicks` (`clearStepStatements`).
    name: "links",
    key: ["id"],
    keyTypes: ["int"],
    nonzero: "(imported_click_offset <> 0 AND source = 'yourls-import')",
    empty: null,
    set: "imported_click_offset = 0",
    rowsEach: ROWS.changedOffset,
  },
];

/** True in SQL when one row of the domain (?1) still has an imported number. */
const CLEAR_LEFT = CLEAR_TABLES.map(
  (t) => `EXISTS (SELECT 1 FROM ${t.name} WHERE domain_id = ?1 AND ${t.nonzero})`,
).join(" OR ");
/** For the gate of the last `clear` step. */
const CLEAR_NOTHING_LEFT = `AND NOT (${CLEAR_LEFT})`;

/** Whether a row of the domain still has an imported number (`left` is 1 or 0). */
export function clearLeftStatement(domainId: number): SqlStatement {
  return {
    sql: `SELECT (${CLEAR_LEFT}) AS left`,
    params: [domainId],
  };
}

/** A key that is lower than every key of the table: the start of a clear. */
export function firstKey(table: ClearTable): SqlParam[] {
  return table.keyTypes.map((t) => (t === "int" ? -1 : ""));
}

// No template literal inside another one here: the scope test reads the SQL template
// literals of this file.
const tuple = (cols: readonly string[]) => `(${cols.join(", ")})`;
const param = (index: number) => `?${index}`;
const placeholders = (from: number, n: number) =>
  `(${Array.from({ length: n }, (_, i) => param(from + i)).join(", ")})`;

/** Up to `limit` rows with imported numbers after `after`, in key order: their keys. */
export function clearPlanStatement(
  domainId: number,
  table: ClearTable,
  after: readonly SqlParam[],
  limit: number,
): SqlStatement {
  const n = table.key.length;
  return {
    sql: `SELECT ${table.key.join(", ")} FROM ${table.name}
      WHERE domain_id = ?1 AND ${tuple(table.key)} > ${placeholders(2, n)} AND ${table.nonzero}
      ORDER BY ${table.key.join(", ")} LIMIT ?${n + 2}`,
    params: [domainId, ...after, limit],
  };
}

/**
 * Sets the imported numbers of the rows with a key in (`after`, `upTo`] to 0. A row that
 * then holds no number is deleted (first statement).
 */
export function clearStepStatements(
  domainId: number,
  table: ClearTable,
  after: readonly SqlParam[],
  upTo: readonly SqlParam[],
): SqlStatement[] {
  const n = table.key.length;
  const range = `${tuple(table.key)} > ${placeholders(2, n)}
      AND ${tuple(table.key)} <= ${placeholders(n + 2, n)} AND ${table.nonzero}`;
  const params = [domainId, ...after, ...upTo];
  const out: SqlStatement[] = [];
  if (table.name === "links") {
    // Before the offset becomes 0: `sort_clicks` loses it, so the sum stays right (Q52).
    out.push({
      sql: `UPDATE link_totals SET sort_clicks = sort_clicks - (
          SELECT l.imported_click_offset FROM links l
          WHERE l.domain_id = ?1 AND l.id = link_totals.link_id)
        WHERE domain_id = ?1 AND link_id IN (
          SELECT id FROM links WHERE domain_id = ?1 AND ${range})`,
      params,
    });
  }
  if (table.empty !== null) {
    out.push({
      sql: `DELETE FROM ${table.name} WHERE domain_id = ?1 AND ${range} AND ${table.empty}`,
      params,
    });
  }
  out.push({
    sql: `UPDATE ${table.name} SET ${table.set} WHERE domain_id = ?1 AND ${range}`,
    params,
  });
  return out;
}

/** The runs that the first `clear` step changes. */
export function clearRunsPlanStatement(domainId: number, runId: number): SqlStatement {
  return {
    sql: `SELECT
        (SELECT COUNT(*) FROM import_runs r
          WHERE r.domain_id = ?1 AND r.kind = 'yourls' AND r.status <> 'cleared'
            AND r.fingerprint = ${HOLDER})
        + (SELECT COUNT(*) FROM import_runs r
          WHERE r.domain_id = ?1 AND r.kind = 'yourls' AND r.id <> ?2
            AND r.status IN ('running', 'paused') AND r.fingerprint IS NOT ${HOLDER}) AS runs`,
    params: [domainId, runId],
  };
}

/**
 * The first `clear` step: the runs of the import that the domain holds become `cleared`,
 * every other open YOURLS run except this one stops, and the domain's `import_fingerprint`
 * becomes `clearing`, so no run writes until the clear is done. A link-only run is not
 * changed (Q131, Q132): `clear` removes the numbers of the YOURLS import only, and while the
 * domain is `clearing` the gate holds the link-only run back. It goes on after the last step.
 */
export function clearStartStatements(domainId: number, runId: number, now: number): SqlStatement[] {
  return [
    {
      sql: `UPDATE import_runs SET status = 'cleared', updated_at = ?2
        WHERE domain_id = ?1 AND kind = 'yourls' AND status <> 'cleared'
          AND fingerprint = ${HOLDER}`,
      params: [domainId, now],
    },
    {
      sql: `UPDATE import_runs SET status = 'stopped', updated_at = ?3
        WHERE domain_id = ?1 AND kind = 'yourls' AND id <> ?2
          AND status IN ('running', 'paused')`,
      params: [domainId, runId, now],
    },
    {
      sql: `INSERT INTO settings (domain_id, key, value) VALUES (?1, 'import_fingerprint', ?2)
        ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value
        WHERE settings.value <> excluded.value`,
      params: [domainId, CLEARING],
    },
  ];
}

/**
 * The last `clear` step: the domain holds no import. Only from `clearing`: the gate of the
 * step (`clear_end`) has checked it, and that no imported number is left.
 */
export function clearEndStatement(domainId: number): SqlStatement {
  return {
    sql: "DELETE FROM settings WHERE domain_id = ?1 AND key = 'import_fingerprint' AND value = ?2",
    params: [domainId, CLEARING],
  };
}

// ---------------------------------------------------------------------------------------
// Reads before a run

/**
 * The open runs of a domain, oldest first, with their kind and progress (no settings and no
 * report). One of them with another fingerprint stops a new run (Q131).
 */
export function openRunsStatement(domainId: number): SqlStatement {
  return {
    sql: `SELECT id, kind, source, status, fingerprint, links_total, links_done, totals_total,
        totals_done, rows_written, created_at, updated_at FROM import_runs
      WHERE domain_id = ?1 AND status IN ('running', 'paused')
      ORDER BY id`,
    params: [domainId],
  };
}

/** The open run of a domain with this fingerprint: the run to resume. */
export function openRunStatement(domainId: number, fingerprint: string): SqlStatement {
  return {
    sql: `SELECT * FROM import_runs
      WHERE domain_id = ?1 AND fingerprint = ?2 AND status IN ('running', 'paused')
      ORDER BY id DESC LIMIT 1`,
    params: [domainId, fingerprint],
  };
}

/** A domain by its hostname (the command-line importer names the domain this way). */
export function domainByHostnameStatement(hostname: string): SqlStatement {
  return {
    sql: "SELECT id, hostname, case_sensitive FROM domains WHERE hostname = ?1",
    params: [hostname],
  };
}

/** Today's `write_usage` numbers. Not a domain table: the budget is for the whole install. */
export function usageReadStatement(today: number): SqlStatement {
  return {
    sql: "SELECT click_rows, import_rows, cron_rows, api_rows, attempt_rows FROM write_usage WHERE day = ?1",
    params: [today],
  };
}

// ---------------------------------------------------------------------------------------
// The domain's links, for the dry run

/**
 * One page of the domain's links by slug, for the dry run: the ID, slug, destination, source,
 * deleted, the import kind, the offset, and `created_at`. With them, the dry run counts the
 * rows of a changed offset and date exactly, and finds the links that an import does not
 * change (a run that goes on does not send their batches again).
 *
 * `tags`: also the tags of each link with an import kind (a JSON array; NULL for every other
 * link, which no link-only run can match). Each tag is one more row read, so the caller asks
 * for them only when the dry run uses them: a CSV dry run with "Add tags to links that exist"
 * (Phase 5 review, I7: a page of 1,000 links with 20 tags read 22,022 rows, for every dry run
 * of every kind). Without them the column is NULL for every link.
 */
export function existingLinksStatement(
  domainId: number,
  afterSlug: string,
  limit: number,
  options: { tags?: boolean } = {},
): SqlStatement {
  const tags = options.tags
    ? `CASE WHEN import_kind IS NOT NULL THEN (SELECT json_group_array(t.tag) FROM link_tags t
          WHERE +t.domain_id = ?1 AND t.link_id = links.id) END`
    : "NULL";
  return {
    sql: `SELECT id, slug, destination, source, deleted_at IS NOT NULL AS deleted, import_kind,
        imported_click_offset AS offset, created_at, ${tags} AS tags
      FROM links
      WHERE domain_id = ?1 AND slug > ?2 ORDER BY slug LIMIT ?3`,
    params: [domainId, afterSlug, limit],
  };
}
