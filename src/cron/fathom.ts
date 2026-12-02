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
import { type FathomState, type FathomStateCode, parseFathomState } from "../fathom/state";
import type { ChecksContext } from "./checks";
import { callsAfterSafety } from "./safety";
import type { CheckCode } from "./status";

export {
  FATHOM_STATE_CODES,
  type FathomState,
  type FathomStateCode,
  parseFathomState,
} from "../fathom/state";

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
 *    two) for the days before it, back to `FATHOM_DAYS_BACK` days ago. An answer that is too
 *    long for the run is asked again for half of the days, the newest ones, down to one day
 *    (Phase 4 review, K3), and `fathom_state.span` keeps that number of days for the next
 *    calls. Then the delete of rows older than 25 months (Q129).
 *
 * - The share of a run: `ChecksLimits.fathomCalls` calls (6 with the Free plan values, 200
 *   with the Paid plan values, because Fathom allows 600 calls an hour for the account), and
 *   `ChecksLimits.fathomBytes` bytes of answers for the yesterday step. The older days have
 *   their own bytes (`ChecksLimits.fathomOldBytes`), so a long answer of yesterday never stops
 *   them, and the whole run reads at most twice `fathomBytes`. When the share is used up, the
 *   domains that are left wait for the next run (code `ok`), and read their missing days in one
 *   call then. Older days that got no byte at all, because the run was at its total, have the
 *   step code `share`.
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

/** A domain of the pull. */
export interface FathomDomain {
  id: number;
  /** The stored site ID. A value that is not valid is never sent. */
  siteId: string | null;
  event: string | null;
  state: FathomState | null;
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
  /** Bytes of answers left for the yesterday step (`Infinity` with the Paid plan values). */
  bytesLeft: number;
  /** Bytes of answers left for the older days (`Infinity` with the Paid plan values). */
  oldBytesLeft: number;
  /** Bytes of answers that the run may still read in all: twice `fathomBytes` at the start. */
  totalLeft: number;
  /** Set when the rest of the run may not call Fathom: `auth` (401), `rate`, or `limit`. */
  stopped: CheckCode | null;
  /** Domains that failed in this run: the older-days step skips them. */
  failed: Set<number>;
  /** Answers of older days that may still be too long in this run (`fathomShorter`). */
  shorterLeft: number;
}

export function fathomRun(token: string, rows: FathomDomainRow[], limits: ChecksLimits): FathomRun {
  return {
    token,
    domains: fathomDomains(rows),
    callsLeft: limits.fathomCalls,
    bytesLeft: limits.fathomBytes,
    oldBytesLeft: limits.fathomOldBytes,
    totalLeft: 2 * limits.fathomBytes,
    stopped: null,
    failed: new Set(),
    shorterLeft: limits.fathomShorter,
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
  "share",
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

/**
 * Why the next domain cannot start, or null when it can. `keep`: D1 calls for later steps.
 * `older`: the older-days step, with its own bytes.
 */
function blocked(
  ctx: ChecksContext,
  run: FathomRun,
  keep: number,
  calls: number,
  older = false,
): CheckCode | null {
  if (run.stopped) return run.stopped;
  // The share of calls or bytes is used up: the rest waits for the next run.
  if (run.callsLeft < calls || (older ? run.oldBytesLeft : run.bytesLeft) <= 0) return "ok";
  // The older days got no byte of this run: the answers before them were as long as a run may
  // read in all. A code that the owner sees, not `ok` (K3).
  if (older && run.totalLeft <= 0) return "share";
  if (ctx.runtime.clock() - ctx.startedAt > ctx.limits.windowMs) return "late";
  if (!ctx.job.canCall(1, keep)) return "calls";
  if (ctx.job.rowsLeft() <= FATHOM_STATE_ROWS) return "budget";
  return null;
}

/** The most bytes of one answer: `FATHOM_ANSWER_MAX_BYTES`, and never more than the share. */
function answerCap(ctx: ChecksContext, older: boolean): number {
  return Math.min(
    FATHOM_ANSWER_MAX_BYTES,
    older ? ctx.limits.fathomOldBytes : ctx.limits.fathomBytes,
  );
}

/** A call whose answer was longer than the run could read: `full` when it had the full cap. */
type TooLong = { ok: false; code: "share"; full: boolean };

/**
 * One call, with the share of the run. A call that was not sent (a bad site ID) costs nothing.
 *
 * The yesterday step (`older` false): the visits are read up to what is left of the bytes
 * share. When they are longer than that, but not longer than `answerCap()`, the share is used up
 * (`share`): the domain is not at fault, and it waits for the next run, which starts with the
 * full share and with the domain that is the most behind. The conversions of the same days may
 * use `answerCap()` whatever is left, so the domain that starts a run with the full share
 * always gets both answers: a run reads at most the share and one answer more.
 *
 * The older days (`older` true) have the same rules with their own bytes, and never more than
 * what the run may still read in all. An answer that is too long is always `share` there, with
 * `full` when the call had the full cap of an answer: the caller then asks for fewer days.
 */
async function call(
  ctx: ChecksContext,
  run: FathomRun,
  q: AggregationQuery,
  older: boolean,
): Promise<FathomResult<FathomAnswer> | TooLong> {
  const sent = aggregationQuery(q) !== null;
  const cap = answerCap(ctx, older);
  const left = older ? run.oldBytesLeft : run.bytesLeft;
  const maxBytes = Math.max(
    0,
    older
      ? Math.min(cap, run.totalLeft, q.entity === "event" ? cap : left)
      : q.entity === "event"
        ? cap
        : Math.min(cap, left),
  );
  const result = await aggregate(q, { token: run.token, runtime: ctx.runtime.outbound, maxBytes });
  if (sent) {
    run.callsLeft -= 1;
    ctx.counts.requests += 1;
    ctx.counts.fathom_calls += 1;
  }
  if (result.ok) {
    const bytes = result.value.bytes;
    if (older) run.oldBytesLeft = Math.max(0, run.oldBytesLeft - bytes);
    else run.bytesLeft = Math.max(0, run.bytesLeft - bytes);
    run.totalLeft = Math.max(0, run.totalLeft - bytes);
  } else if (result.code === "large") {
    if (older) return { ok: false, code: "share", full: maxBytes >= cap };
    run.bytesLeft = 0;
    if (maxBytes < cap) return { ok: false, code: "share", full: false };
  }
  return result;
}

/** The answer of an older read that was too long: the caller asks for fewer days. */
type Shorter = { shorter: true; full: boolean };

/**
 * Reads the days `from` to `to` of a domain and stores them. `older`: the days before the stored
 * range (the stored `day` stays), and `span`, the value of `fathom_state.span` to store with
 * them. Returns the code of the step for this domain, or `Shorter` for an older read whose
 * answer was too long (nothing was stored).
 */
async function pullDomain(
  ctx: ChecksContext,
  run: FathomRun,
  d: FathomDomain,
  from: number,
  to: number,
  older: boolean,
  span: number | undefined = d.state?.span,
): Promise<CheckCode | Shorter> {
  const { job } = ctx;
  const at = ctx.runtime.clock();
  const old = d.state;
  const spanOf = span === undefined ? {} : { span };
  const keepState = (code: FathomStateCode): FathomState => ({
    day: old?.day ?? null,
    from: old?.from ?? null,
    code,
    at,
    ...spanOf,
  });
  const saveState = async (state: FathomState): Promise<void> => {
    const [saved] = await job.batch([fathomStateStatement(job.db, d.id, JSON.stringify(state), d)]);
    // No change: the owner gave the domain another site or event. Its state is not this one.
    if ((saved?.meta?.changes ?? 0) > 0) d.state = state;
  };
  const fail = async (code: FathomStateCode): Promise<CheckCode> => {
    run.failed.add(d.id);
    await saveState(keepState(code));
    return checkCodeOf(code);
  };

  const siteId = d.siteId ?? "";
  const visits = await call(ctx, run, { entity: "pageview", siteId, from, to }, older);
  if (!visits.ok && visits.code === "share") {
    return older ? { shorter: true, full: visits.full } : "ok";
  }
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
    const conversions = await call(
      ctx,
      run,
      { entity: "event", siteId, event: d.event, from, to },
      older,
    );
    if (conversions.ok) {
      readConversions = readAggregation(conversions.value.data, "conversions", from, to);
      eventFailed = readConversions === null;
    } else if (conversions.code === "share") {
      return older ? { shorter: true, full: conversions.full } : "ok";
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
    ? { day: old?.day ?? to, from: joined.from, code, at, ...spanOf }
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
        ...spanOf,
      };
  const write = {
    domainId: d.id,
    from: joined.from,
    to,
    rowsJson: JSON.stringify(joined.rows),
    stateJson: JSON.stringify(state),
    siteId: d.siteId,
    event: d.event,
    today: job.today,
    rowsLeft: job.rowsLeft(),
  };
  let results: D1Result[];
  try {
    results = await job.batch(fathomWriteStatements(job.db, write));
  } catch (error) {
    // The gate refused the batch, or D1 failed: one more call tells which, and it only reads
    // (Phase 4 review, K6). Nothing was written. The state `budget` is written only when the
    // count says that the rows did not fit: a D1 error never leaves `budget` behind. A failure
    // of the count too is a D1 error of the step.
    if (!job.canCall(1, 1)) throw error;
    const [count] = await job.batch([fathomCountStatement(job.db, write)]);
    const n = Number((count?.results[0] as { n?: number } | undefined)?.n ?? 0);
    if (n <= write.rowsLeft) throw error;
    run.failed.add(d.id);
    if (job.canCall(1, 1)) await saveState(keepState("budget"));
    return "budget";
  }
  // The domain has another site or event now (K4): nothing was written, and the next run
  // reads the days of the new one.
  if ((results[results.length - 1]?.meta?.changes ?? 0) === 0) {
    run.failed.add(d.id);
    return "ok";
  }
  d.state = state;
  ctx.counts.fathom_days += to - joined.from + 1;
  if (code !== "ok" && code !== "capped") run.failed.add(d.id);
  return run.stopped ?? checkCodeOf(code);
}

/** Stores a failure code for a domain of the older days, with its `span`, and skips it. */
async function failOlder(
  ctx: ChecksContext,
  run: FathomRun,
  d: FathomDomain,
  code: FathomStateCode,
  span: number,
): Promise<CheckCode> {
  run.failed.add(d.id);
  const state: FathomState = {
    day: d.state?.day ?? null,
    from: d.state?.from ?? null,
    code,
    at: ctx.runtime.clock(),
    span,
  };
  const [saved] = await ctx.job.batch([
    fathomStateStatement(ctx.job.db, d.id, JSON.stringify(state), d),
  ]);
  if ((saved?.meta?.changes ?? 0) > 0) d.state = state;
  return checkCodeOf(code);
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
    const code = await pullDomain(ctx, run, d, from, yesterday, false);
    if (typeof code === "string") codes.push(code);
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
    const before = next.state.from;
    const calls = next.event !== null ? 2 : 1;
    /** The older days that the domain misses, and the most days of one call for it. */
    const missing = before - oldest;
    const stored = next.state.span;
    /** The days of the next call, and the value of `span` to keep (undefined: no limit). */
    let days = Math.min(missing, stored ?? missing);
    let hint = stored;
    let ended = false;
    for (;;) {
      const stop = blocked(ctx, run, CALLS_AFTER_OLDER, calls, true);
      if (stop) {
        codes.push(stop);
        ended = true;
        break;
      }
      const code = await pullDomain(ctx, run, next, before - days, before - 1, true, hint);
      if (typeof code === "string") {
        codes.push(code);
        break;
      }
      // The answer was too long for the run (K3). One day that does not fit a full answer is
      // an error that the owner sees (`large`). Else: half of the days, the newest ones.
      if (days <= 1) {
        if (code.full) {
          hint = 1;
          codes.push(await failOlder(ctx, run, next, "large", hint));
        } else {
          run.failed.add(next.id);
          // What was left was too small for one day. When the older days still had their own
          // bytes, the total of the run was the limit: a code that the owner sees. Else the
          // step used its share, and the next run has it all again.
          if (run.oldBytesLeft >= answerCap(ctx, true)) codes.push("share");
        }
        break;
      }
      days = Math.floor(days / 2);
      // Only an answer that had the full cap says something about the domain's days. An answer
      // that was cut at what the run had left is tried again with fewer days at once.
      if (!code.full) continue;
      hint = days;
      // The run had its share of answers that were too long: the next run goes on with fewer
      // days (the number is stored below).
      run.shorterLeft -= 1;
      if (run.shorterLeft <= 0) {
        ended = true;
        break;
      }
    }
    // The run cannot go on, and it learned that fewer days fit: keep that for the next run.
    if (hint !== next.state?.span && (next.state?.from ?? 0) >= before) {
      if (job.canCall(1, CALLS_AFTER_OLDER) && job.rowsLeft() > FATHOM_STATE_ROWS && next.state) {
        const state: FathomState = { ...next.state, ...(hint === undefined ? {} : { span: hint }) };
        const [saved] = await job.batch([
          fathomStateStatement(job.db, next.id, JSON.stringify(state), next),
        ]);
        if ((saved?.meta?.changes ?? 0) > 0) next.state = state;
      }
    }
    if (ended) break;
    // A read that stored no older day must not loop.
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
