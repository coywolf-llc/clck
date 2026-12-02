import {
  type ChecksLimits,
  FATHOM_DAYS_BACK,
  FATHOM_KEEP_DAYS,
  FATHOM_PRUNE_ROWS,
} from "../budget";
import {
  FATHOM_STATE_ROWS,
  type FathomDomainRow,
  fathomCountStatement,
  fathomStateStatement,
  fathomWriteStatements,
  pruneFathomStatement,
} from "../db/fathom";
import {
  type AggregationQuery,
  aggregate,
  aggregationQuery,
  FATHOM_ANSWER_MAX_BYTES,
  type FathomAnswer,
  type FathomFailure,
  type FathomResult,
} from "../fathom/client";
import { joinRows, type ReadAnswer, readAggregation } from "../fathom/pull";
import type { ChecksContext } from "./checks";
import { callsAfterSafety } from "./safety";
import type { CheckCode } from "./status";

/**
 * The Fathom steps of the checks run (docs/plan-phase-4.md, section 3, "Fathom", Q119). They
 * run only with `FATHOM_API_TOKEN`, for the domains with a Fathom site.
 *
 * 1. **Yesterday first, for every domain** (`fathomYesterdayStep()`, the step `fathom`, before
 *    Safe Browsing and link health). The domain with the oldest stored day goes first. One
 *    call (two with a conversion event) for the days after its stored day up to yesterday,
 *    UTC, at most `FATHOM_DAYS_BACK` days back. On a normal day that is one day. A new domain
 *    reads yesterday only.
 * 2. **Older days** (`fathomOlderStep()`, the step `fathom_old`, after link health), with the
 *    calls that are left: the domain with the newest first stored day goes first, one call (or
 *    two) for the days before it, back to `FATHOM_DAYS_BACK` days ago. Then the delete of rows
 *    older than 25 months (Q129).
 *
 * - The share of a run: `ChecksLimits.fathomCalls` calls (20 with the Free plan values, 200
 *   with the Paid plan values, because Fathom allows 600 calls an hour for the account), and
 *   `ChecksLimits.fathomBytes` bytes of answers. When the share is used up, the domains that are
 *   left wait for the next run (code `ok`), and read their missing days in one call then.
 * - Before each domain: the time of the run (`late`), the D1 calls (`calls`), and the rows that
 *   the run may still write (`budget`). The write of a domain is one D1 call whose gate counts
 *   the real rows (src/db/fathom.ts).
 * - `fathom_state` of a domain: `{ day, from, code, at }`. Every day from `from` to `day` is
 *   stored. Its code: `ok`, `capped` (a cut answer of one day was stored as it is),
 *   `event_error` (the visits were stored, the event call failed), `auth` (`401` or `403`),
 *   `site` (`404`, or a site ID or event that is not valid), `rate` (`429`), `large` (the answer
 *   was longer than allowed), `budget`, or `error`.
 * - `401` (the token) and `429` (the rate limit of the account) stop both steps for this run.
 *   So does an invocation without requests to other hosts left (`limit`).
 * - A domain with an event stores a day only with its conversions, except when Fathom refuses
 *   the event call for good (`event_error`: the visits are kept).
 * - Only days, a time, numbers, and fixed codes are stored. Nothing of an answer is logged.
 */

/** The codes of `fathom_state`. */
export const FATHOM_STATE_CODES = [
  "ok",
  "capped",
  "event_error",
  "auth",
  "site",
  "rate",
  "large",
  "budget",
  "error",
] as const;
export type FathomStateCode = (typeof FATHOM_STATE_CODES)[number];

/** The stored `fathom_state` of a domain. `day` and `from` are null before the first read. */
export interface FathomState {
  /** The newest day read. */
  day: number | null;
  /** The oldest day read. Every day from `from` to `day` is stored. */
  from: number | null;
  code: FathomStateCode;
  /** The time of the last call. */
  at: number;
}

/** A domain of the pull. */
export interface FathomDomain {
  id: number;
  /** The stored site ID. A value that is not valid is never sent. */
  siteId: string | null;
  event: string | null;
  state: FathomState | null;
}

function dayOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A stored `fathom_state`, or null when it is missing or not valid. */
export function parseFathomState(text: string | null | undefined): FathomState | null {
  if (typeof text !== "string") return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const day = dayOrNull(o.day);
  const from = dayOrNull(o.from);
  const at = dayOrNull(o.at);
  if (!(FATHOM_STATE_CODES as readonly unknown[]).includes(o.code) || at === null) return null;
  // Both days, or neither, with `from` not after `day`.
  if ((day === null) !== (from === null) || (day !== null && from !== null && from > day)) {
    return null;
  }
  return { day, from, code: o.code as FathomStateCode, at };
}

export function fathomDomains(rows: FathomDomainRow[]): FathomDomain[] {
  return rows.map((r) => ({
    id: r.id,
    siteId: r.site_id,
    event: r.event,
    state: parseFathomState(r.state),
  }));
}

/** The state of the pull in one run, shared by its two steps. */
export interface FathomRun {
  token: string;
  domains: FathomDomain[];
  /** Fathom calls left in the run. */
  callsLeft: number;
  /** Bytes of answers left in the run (`Infinity` with the Paid plan values). */
  bytesLeft: number;
  /** Set when the rest of the run may not call Fathom: `auth` (401), `rate`, or `limit`. */
  stopped: CheckCode | null;
  /** Domains that failed in this run: the older-days step skips them. */
  failed: Set<number>;
}

export function fathomRun(token: string, rows: FathomDomainRow[], limits: ChecksLimits): FathomRun {
  return {
    token,
    domains: fathomDomains(rows),
    callsLeft: limits.fathomCalls,
    bytesLeft: limits.fathomBytes,
    stopped: null,
    failed: new Set(),
  };
}

/**
 * The D1 calls that the steps after the yesterday step need: Safe Browsing (at least 2), and
 * the calls that Safe Browsing keeps for link health, the older days, and the end.
 */
export function callsAfterFathom(limits: Pick<ChecksLimits, "calls">): number {
  return callsAfterSafety(limits) + 2;
}

/** The calls that the older days keep: the delete of old rows, and the end of the run. */
const CALLS_AFTER_OLDER = 2;

/** The code of a step from the codes of its domains: the most serious one, else `ok`. */
const SEVERITY: readonly CheckCode[] = [
  "d1_error",
  "auth",
  "rate",
  "limit",
  "error",
  "budget",
  "calls",
  "late",
];

function stepCode(codes: CheckCode[]): CheckCode {
  return SEVERITY.find((c) => codes.includes(c)) ?? "ok";
}

/** The step code of a domain's state code. */
function checkCodeOf(code: FathomStateCode): CheckCode {
  if (code === "ok" || code === "capped") return "ok";
  if (code === "auth" || code === "rate" || code === "budget") return code;
  return "error";
}

/** The state code of a failed call. */
function stateCodeOf(code: FathomFailure): FathomStateCode {
  if (code === "auth" || code === "forbidden") return "auth";
  if (code === "site" || code === "rate" || code === "large") return code;
  return "error";
}

/** Failures of the event call that keep the visits: Fathom refused it for good. */
const EVENT_REFUSED: readonly FathomFailure[] = ["site", "refused", "forbidden"];

/** What stops the run's calls to Fathom after a failed call, or null. */
function stopOf(code: FathomFailure): CheckCode | null {
  if (code === "auth") return "auth";
  if (code === "rate") return "rate";
  if (code === "limit") return "limit";
  return null;
}

/** Why the next domain cannot start, or null when it can. `keep`: D1 calls for later steps. */
function blocked(
  ctx: ChecksContext,
  run: FathomRun,
  keep: number,
  calls: number,
): CheckCode | null {
  if (run.stopped) return run.stopped;
  // The share of calls or bytes is used up: the rest waits for the next run.
  if (run.callsLeft < calls || run.bytesLeft <= 0) return "ok";
  if (ctx.runtime.clock() - ctx.startedAt > ctx.limits.windowMs) return "late";
  if (!ctx.job.canCall(1, keep)) return "calls";
  if (ctx.job.rowsLeft() <= FATHOM_STATE_ROWS) return "budget";
  return null;
}

/** The most bytes of one answer: `FATHOM_ANSWER_MAX_BYTES`, and never more than the share. */
function answerCap(ctx: ChecksContext): number {
  return Math.min(FATHOM_ANSWER_MAX_BYTES, ctx.limits.fathomBytes);
}

/**
 * One call, with the share of the run. A call that was not sent (a bad site ID) costs nothing.
 * The visits are read up to what is left of the bytes share. When they are longer than that,
 * but not longer than `answerCap()`, the share is used up (`share`): the domain is not at fault,
 * and it waits for the next run, which starts with the full share and with the domain that is
 * the most behind. The conversions of the same days may use `answerCap()` whatever is left, so
 * the domain that starts a run with the full share always gets both answers: a run reads at
 * most the share and one answer more.
 */
async function call(
  ctx: ChecksContext,
  run: FathomRun,
  q: AggregationQuery,
): Promise<FathomResult<FathomAnswer> | { ok: false; code: "share" }> {
  const sent = aggregationQuery(q) !== null;
  const cap = answerCap(ctx);
  const maxBytes = q.entity === "event" ? cap : Math.min(cap, run.bytesLeft);
  const result = await aggregate(q, { token: run.token, runtime: ctx.runtime.outbound, maxBytes });
  if (sent) {
    run.callsLeft -= 1;
    ctx.counts.requests += 1;
    ctx.counts.fathom_calls += 1;
  }
  if (result.ok) run.bytesLeft = Math.max(0, run.bytesLeft - result.value.bytes);
  else if (result.code === "large") {
    run.bytesLeft = 0;
    if (maxBytes < cap) return { ok: false, code: "share" };
  }
  return result;
}

/**
 * Reads the days `from` to `to` of a domain and stores them. `older`: the days before the stored
 * range (the stored `day` stays). Returns the code of the step for this domain.
 */
async function pullDomain(
  ctx: ChecksContext,
  run: FathomRun,
  d: FathomDomain,
  from: number,
  to: number,
  older: boolean,
): Promise<CheckCode> {
  const { job } = ctx;
  const at = ctx.runtime.clock();
  const old = d.state;
  const keepState = (code: FathomStateCode): FathomState => ({
    day: old?.day ?? null,
    from: old?.from ?? null,
    code,
    at,
  });
  const saveState = async (state: FathomState): Promise<void> => {
    await job.batch([fathomStateStatement(job.db, d.id, JSON.stringify(state))]);
    d.state = state;
  };
  const fail = async (code: FathomStateCode): Promise<CheckCode> => {
    run.failed.add(d.id);
    await saveState(keepState(code));
    return checkCodeOf(code);
  };

  const siteId = d.siteId ?? "";
  const visits = await call(ctx, run, { entity: "pageview", siteId, from, to });
  if (!visits.ok && visits.code === "share") return "ok";
  if (!visits.ok) {
    const stop = stopOf(visits.code);
    if (stop) run.stopped = stop;
    // No more requests in this invocation: the domain is not at fault, its state stays.
    if (visits.code === "limit") return "limit";
    return fail(stateCodeOf(visits.code));
  }
  const readVisits = readAggregation(visits.value.data, "visits", from, to);
  if (!readVisits) return fail("error");

  // The conversions. A call that Fathom refused for good (the event, its grouping, or its
  // answer) keeps the visits, with the code `event_error`. A call that may work later (no
  // answer, the rate limit, no requests or share left) stores nothing: the days are read
  // again with both calls in a later run, so no day is stored without its conversions.
  let readConversions: ReadAnswer | null = null;
  let eventFailed = false;
  if (d.event !== null) {
    if (run.stopped) return run.stopped;
    if (run.callsLeft < 1) return "ok";
    const conversions = await call(ctx, run, {
      entity: "event",
      siteId,
      event: d.event,
      from,
      to,
    });
    if (conversions.ok) {
      readConversions = readAggregation(conversions.value.data, "conversions", from, to);
      eventFailed = readConversions === null;
    } else if (conversions.code === "share") {
      return "ok";
    } else if (EVENT_REFUSED.includes(conversions.code)) {
      eventFailed = true;
    } else {
      const stop = stopOf(conversions.code);
      if (stop) run.stopped = stop;
      if (conversions.code === "limit") return "limit";
      return fail(stateCodeOf(conversions.code));
    }
  }

  const joined = joinRows(readVisits, readConversions, from);
  const code: FathomStateCode = eventFailed ? "event_error" : joined.capped ? "capped" : "ok";
  // The stored range: the days of this read join the stored ones when they touch them.
  const state: FathomState = older
    ? { day: old?.day ?? to, from: joined.from, code, at }
    : {
        day: to,
        from:
          old?.day !== null &&
          old?.day !== undefined &&
          old.from !== null &&
          joined.from <= old.day + 1
            ? old.from
            : joined.from,
        code,
        at,
      };
  const write = {
    domainId: d.id,
    from: joined.from,
    to,
    rowsJson: JSON.stringify(joined.rows),
    stateJson: JSON.stringify(state),
    today: job.today,
    rowsLeft: job.rowsLeft(),
  };
  try {
    await job.batch(fathomWriteStatements(job.db, write));
  } catch (error) {
    // The gate refused the batch, or D1 failed: one more call tells which. Nothing was
    // written. A failure of this call too is a D1 error of the step.
    if (!job.canCall(1, 1)) throw error;
    const [count] = await job.batch([
      fathomCountStatement(job.db, write),
      fathomStateStatement(job.db, d.id, JSON.stringify(keepState("budget"))),
    ]);
    const n = Number((count?.results[0] as { n?: number } | undefined)?.n ?? 0);
    if (n <= write.rowsLeft) throw error;
    d.state = keepState("budget");
    run.failed.add(d.id);
    return "budget";
  }
  d.state = state;
  ctx.counts.fathom_days += to - joined.from + 1;
  if (code !== "ok" && code !== "capped") run.failed.add(d.id);
  return run.stopped ?? checkCodeOf(code);
}

/** The newest stored day of a domain, or -1 before its first read: the oldest goes first. */
function newestDay(d: FathomDomain): number {
  return d.state?.day ?? -1;
}

/**
 * The step `fathom`: yesterday's numbers for every domain with a site, the domain with the
 * oldest stored day first, before the other steps of the run.
 */
export async function fathomYesterdayStep(ctx: ChecksContext, run: FathomRun): Promise<CheckCode> {
  const yesterday = ctx.job.today - 1;
  const oldest = ctx.job.today - FATHOM_DAYS_BACK;
  const keep = callsAfterFathom(ctx.limits);
  const due = run.domains
    .filter((d) => newestDay(d) < yesterday)
    .sort((a, b) => newestDay(a) - newestDay(b) || a.id - b.id);
  const codes: CheckCode[] = [];
  for (const d of due) {
    const stop = blocked(ctx, run, keep, d.event !== null ? 2 : 1);
    if (stop) {
      codes.push(stop);
      break;
    }
    const day = d.state?.day;
    const from = day === null || day === undefined ? yesterday : Math.max(day + 1, oldest);
    codes.push(await pullDomain(ctx, run, d, from, yesterday, false));
    if (codes.includes("budget") || run.stopped) break;
  }
  if (run.stopped && !codes.includes(run.stopped)) codes.push(run.stopped);
  return stepCode(codes);
}

/**
 * The step `fathom_old`: the days before the stored range of each domain, back to
 * `FATHOM_DAYS_BACK` days ago, with the calls that are left; the domain with the newest first
 * stored day goes first. Then the delete of rows older than 25 months (Q129), within the
 * budget.
 */
export async function fathomOlderStep(ctx: ChecksContext, run: FathomRun): Promise<CheckCode> {
  const { job } = ctx;
  const oldest = job.today - FATHOM_DAYS_BACK;
  const codes: CheckCode[] = [];
  for (;;) {
    const next = run.domains
      .filter(
        (d) =>
          !run.failed.has(d.id) &&
          d.state?.from !== null &&
          d.state?.from !== undefined &&
          d.state.from > oldest,
      )
      .sort((a, b) => (b.state?.from ?? 0) - (a.state?.from ?? 0) || a.id - b.id)[0];
    if (!next?.state || next.state.from === null) break;
    const stop = blocked(ctx, run, CALLS_AFTER_OLDER, next.event !== null ? 2 : 1);
    if (stop) {
      codes.push(stop);
      break;
    }
    const before = next.state.from;
    codes.push(await pullDomain(ctx, run, next, oldest, before - 1, true));
    // A read that stored no older day (it cannot happen, but it must not loop).
    if ((next.state?.from ?? before) >= before) run.failed.add(next.id);
    if (codes.includes("budget") || run.stopped) break;
  }
  if (run.stopped && !codes.includes(run.stopped)) codes.push(run.stopped);

  // The delete of rows older than 25 months: one D1 call, at most FATHOM_PRUNE_ROWS rows, and
  // never more rows than the run may still write.
  if (!job.canCall(1, 1)) codes.push("calls");
  else {
    const left = job.rowsLeft();
    if (left < 1) codes.push("budget");
    else {
      const limit = Math.min(
        FATHOM_PRUNE_ROWS,
        Number.isFinite(left) ? Math.floor(left) : FATHOM_PRUNE_ROWS,
      );
      await job.batch([pruneFathomStatement(job.db, job.today - FATHOM_KEEP_DAYS, limit)]);
    }
  }
  return stepCode(codes);
}
