import { jobRowsLeft, type UsageNumbers } from "../budget";
import type { Config } from "../config";
import { addCronRows } from "../db/write-usage";

/**
 * The state of one run of the daily job: its D1 calls, the rows it wrote, the write budget,
 * and the database size. Every step makes its D1 calls through `Job.batch()`.
 */

/**
 * The most D1 calls of one run. The Free plan allows 50 for each invocation, and a
 * `db.batch()` is one call.
 */
export const CALL_LIMIT = 40;

/**
 * The code of a step. Only these fixed codes are stored, never an error message. `late` is
 * for the webhook step only: due deliveries are left after its last round.
 */
export type StepCode = "ok" | "budget" | "calls" | "late" | "d1_error";

/** A step wanted a D1 call, and the run has none left. */
export class CallLimitReached extends Error {}

export class Job {
  /** D1 calls made so far. */
  calls = 0;
  /** Rows that this run wrote (`meta.rows_written`), in all. */
  written = 0;
  /** `meta.size_after` of the last call: the database size in bytes. Null before a call. */
  size: number | null = null;
  /** Rows that this run wrote and that are not in `write_usage.cron_rows` yet. */
  private pending = 0;
  /** Rows of the last call. */
  private lastRows = 0;
  /** Used rows of today from the last `write_usage` read, and the rows this run wrote since. */
  private usageRead: UsageNumbers | null = null;
  private sinceRead = 0;

  constructor(
    readonly db: D1Database,
    readonly config: Config,
    /** Today's UTC day. */
    readonly today: number,
    readonly callLimit = CALL_LIMIT,
  ) {}

  /** True when `n` more calls leave at least `keep` calls for the steps after this one. */
  canCall(n: number, keep: number): boolean {
    return this.calls + n + keep <= this.callLimit;
  }

  /**
   * One D1 call (one transaction). The rows that earlier calls wrote go to today's
   * `cron_rows` as the first statement of the same batch, so the count costs no call of
   * its own. A batch that fails writes nothing, and its rows are counted by the next one.
   *
   * The last call of a run (`final`) also counts its own statements, one row each, because
   * no later call can add them. Returns the results of `statements` only.
   */
  async batch(statements: D1PreparedStatement[], final = false): Promise<D1Result[]> {
    if (this.calls >= this.callLimit) throw new CallLimitReached();
    const own = final ? statements.length + 1 : 0;
    const add = this.pending + own;
    const all = add > 0 ? [addCronRows(this.db, this.today, add), ...statements] : statements;
    this.calls += 1;
    const results = await this.db.batch(all);
    let rows = 0;
    for (const r of results) rows += r.meta?.rows_written ?? 0;
    this.written += rows;
    this.lastRows = rows;
    this.sinceRead += rows;
    this.pending = final ? 0 : rows;
    const size = results[results.length - 1]?.meta?.size_after;
    if (typeof size === "number") this.size = size;
    return add > 0 ? results.slice(1) : results;
  }

  /**
   * Sets today's used rows from a `write_usage` read that was in the last call. That read
   * ran after the count of earlier calls, so only the rows of the last call are not in it.
   */
  setUsage(usage: UsageNumbers | null | undefined): void {
    this.usageRead = usage ?? null;
    this.sinceRead = this.lastRows;
  }

  /**
   * The rows that the job may still write today, after the room for today's clicks
   * (`jobRowsLeft()` in src/budget.ts). `Infinity` when there is no budget.
   */
  rowsLeft(): number {
    return jobRowsLeft(this.config, this.usageRead, this.sinceRead);
  }
}
