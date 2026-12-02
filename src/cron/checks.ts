import { dayOf } from "../../shared/day";
import { type ChecksLimits, checksLimits, type UsageNumbers } from "../budget";
import { type Config, readConfig } from "../config";
import { type FathomDomainRow, fathomDomainsStatement } from "../db/fathom";
import {
  flaggedTotalStatement,
  type HealthLink,
  healthListStatement,
  type SafetyLink,
  safetyListStatement,
} from "../db/links";
import { checksStatusEnd, checksStatusStart, readChecksStatus } from "../db/stats";
import { installHostsStatement } from "../db/webhook-deliveries";
import { readUsage } from "../db/write-usage";
import type { AppEnv } from "../env";
import { fathomToken } from "../fathom/client";
import { type OutboundRuntime, outboundRuntime } from "../outbound/fetch";
import { safetyKey } from "../safety/service";
import { installHosts } from "../webhooks/url";
import { type FathomRun, fathomOlderStep, fathomRun, fathomYesterdayStep } from "./fathom";
import { healthStep } from "./health";
import { CallLimitReached, Job } from "./job";
import { safetyStep } from "./safety";
import {
  CHECK_STEPS,
  type CheckCode,
  type CheckCodes,
  type ChecksCounts,
  checksAllOk,
  emptyCounts,
} from "./status";

/**
 * The checks run (docs/plan-phase-4.md, section 3, "The checks run", Q99): the second Cron
 * Trigger, at 06:47 UTC, for the requests that Phase 4 makes to other hosts. It runs in an
 * invocation of its own, so it has its own CPU time, requests, and D1 calls, and a slow or
 * large check can never stop the rollup of the main run.
 *
 * Cloudflare can end the run at any moment (the CPU limit). So it saves its work in small
 * steps, and the cheap steps with a fixed size come first:
 *
 * 1. One D1 call: `checks_status` gets the start time and the shares of this run (half of the
 *    last run's shares when that run has a start and no end). The same batch reads the status,
 *    today's `write_usage`, the hostnames of the install, and the links of the steps.
 * 2. Fathom, yesterday (src/cron/fathom.ts): yesterday's numbers for every domain with a Fathom
 *    site, one D1 call for each domain.
 * 3. Safe Browsing (src/cron/safety.ts), with the hash share of the run: one request, then one
 *    D1 call with its results, and more with the Paid plan values.
 * 4. Link health (src/cron/health.ts), in chunks that are each written before the next one
 *    starts.
 * 5. Fathom, older days (src/cron/fathom.ts), with the Fathom calls that are left, then the
 *    delete of Fathom numbers older than 25 months.
 * 6. One D1 call: `checks_status` with the end time, one code for each step, the shares, and
 *    the numbers of the run.
 *
 * Each step has its own `try` and its own fixed code. The run uses the `Job` class of the main
 * run, so every call adds the rows of the call before it to `write_usage.cron_rows`, and each
 * step asks `Job.rowsLeft()` before it writes. Nothing is logged: an error message can hold
 * data, and the status holds only times, numbers, and fixed codes.
 */

/** The clock and `fetch` of the run. Tests replace them. */
export interface ChecksRuntime {
  /** The clock of the run. Its first reading is the start of the run. */
  clock(): number;
  /** `fetch` for `sendOutbound()` (src/outbound/fetch.ts). */
  outbound: OutboundRuntime;
  /** Only in tests: other limits than the plan values give. */
  limits?: Partial<ChecksLimits>;
}

export function checksRuntime(clock: () => number): ChecksRuntime {
  return { clock, outbound: outboundRuntime };
}

/** What the steps of the run share. */
export interface ChecksContext {
  job: Job;
  env: AppEnv;
  config: Config;
  runtime: ChecksRuntime;
  /** The start of the run. */
  startedAt: number;
  limits: ChecksLimits;
  /** The health share (requests) and the safety share (hashes) of this run. */
  shares: { health: number; safety: number };
  /** The hostnames of the install: every row of `domains`, and `PRIMARY_DOMAIN`. */
  hosts: string[];
  /** The reads of the start batch for the steps, by name: the links of a step, and counts. */
  startReads: Partial<Record<"health" | "safety" | "flagged" | "fathom", D1Result>>;
  counts: ChecksCounts;
}

export interface ChecksResult {
  steps: CheckCodes;
  /** D1 calls of the run. */
  calls: number;
  /** Rows written (`meta.rows_written`). */
  written: number;
  counts: ChecksCounts;
  /** The shares of the run, or null when the start failed. */
  shares: { health: number; safety: number } | null;
}

/**
 * True when a step of the checks run is on: link health (`LINK_HEALTH` is not `off`), Safe
 * Browsing (a key is set), or Fathom (a token is set). The admin warns the owner when such an
 * install has no `checks_status`: the second Cron Trigger may be missing.
 */
export function checksOn(env: AppEnv): boolean {
  const set = (v: unknown) => typeof v === "string" && v.trim() !== "";
  return readConfig(env).linkHealth || safetyKey(env) !== null || set(env.FATHOM_API_TOKEN);
}

/** Runs a step. A D1 error is `d1_error`, a run without calls `calls`. Never throws. */
async function step(run: () => Promise<CheckCode>): Promise<CheckCode> {
  try {
    return await run();
  } catch (error) {
    return error instanceof CallLimitReached ? "calls" : "d1_error";
  }
}

function rowsOf<T>(result: D1Result | undefined): T[] {
  return (result?.results ?? []) as T[];
}

/** A share of the status, or the full share when it is missing or not valid. */
function shareOf(value: unknown, full: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : full;
}

/** Runs the checks run. `runtime.clock` is the clock of the run. */
export async function runChecks(env: AppEnv, runtime: ChecksRuntime): Promise<ChecksResult> {
  const startedAt = runtime.clock();
  const config = readConfig(env);
  const limits = { ...checksLimits(config), ...runtime.limits };
  const job = new Job(env.DB, config, dayOf(startedAt), limits.calls);
  const counts = emptyCounts();
  const steps: CheckCodes = { fathom: "off", safety: "off", health: "off", fathom_old: "off" };
  const token = fathomToken(env);
  /** The steps that are on. */
  const on: Record<keyof CheckCodes, boolean> = {
    fathom: token !== null,
    safety: safetyKey(env) !== null,
    health: config.linkHealth,
    fathom_old: token !== null,
  };

  let ctx: ChecksContext | null = null;
  try {
    // The reads of the steps, with the start, so a step needs no call of its own before its
    // first write: the links of the Safe Browsing step and the flagged links of the install
    // (an index read), and the links of the health step.
    const reads: [keyof ChecksContext["startReads"], D1PreparedStatement][] = [];
    if (on.safety) {
      reads.push(["safety", safetyListStatement(env.DB, startedAt, limits.safetyPage)]);
      reads.push(["flagged", flaggedTotalStatement(env.DB)]);
    }
    if (on.health) reads.push(["health", healthListStatement(env.DB, startedAt, limits.page)]);
    // The domains with a Fathom site and their `fathom_state`.
    if (on.fathom) reads.push(["fathom", fathomDomainsStatement(env.DB)]);
    const [, status, usage, domains, ...rest] = await job.batch([
      checksStatusStart(env.DB, startedAt, limits.health, limits.safety),
      readChecksStatus(env.DB),
      readUsage(env.DB, job.today),
      installHostsStatement(env.DB),
      ...reads.map(([, statement]) => statement),
    ]);
    job.setUsage(rowsOf<UsageNumbers>(usage)[0]);
    let stored: Record<string, unknown> = {};
    try {
      stored = JSON.parse(rowsOf<{ value: string }>(status)[0]?.value ?? "{}");
    } catch {
      stored = {};
    }
    ctx = {
      job,
      env,
      config,
      runtime,
      startedAt,
      limits,
      shares: {
        health: shareOf(stored.health_share, limits.health.full),
        safety: shareOf(stored.safety_share, limits.safety.full),
      },
      hosts: installHosts(env, rowsOf<{ hostname: string }>(domains)),
      startReads: Object.fromEntries(reads.map(([name], i) => [name, rest[i]])),
      counts,
    };
  } catch (error) {
    // Without the start, no step that is on can run. The end status is written anyway.
    const code: CheckCode = error instanceof CallLimitReached ? "calls" : "d1_error";
    for (const name of CHECK_STEPS) if (on[name]) steps[name] = code;
  }

  if (ctx) {
    const c = ctx;
    const fathom: FathomRun | null =
      token !== null
        ? fathomRun(token, rowsOf<FathomDomainRow>(c.startReads.fathom), limits)
        : null;
    if (fathom) steps.fathom = await step(() => fathomYesterdayStep(c, fathom));
    if (on.safety) {
      const links = rowsOf<SafetyLink>(c.startReads.safety);
      const flagged = rowsOf<{ n: number }>(c.startReads.flagged)[0]?.n ?? 0;
      steps.safety = await step(() => safetyStep(c, links, flagged));
    }
    if (on.health) {
      const links = rowsOf<HealthLink>(c.startReads.health);
      steps.health = await step(() => healthStep(c, links));
    }
    if (fathom) steps.fathom_old = await step(() => fathomOlderStep(c, fathom));
  }

  try {
    await job.batch(
      [
        checksStatusEnd(env.DB, {
          startedAt,
          endedAt: runtime.clock(),
          allOk: checksAllOk(steps),
          healthShare: ctx?.shares.health ?? null,
          safetyShare: ctx?.shares.safety ?? null,
          stepsJson: JSON.stringify(steps),
          countsJson: JSON.stringify(counts),
        }),
      ],
      true,
    );
  } catch {
    // Nothing else can record it. The admin warns about a run with a start and no end.
  }
  return {
    steps,
    calls: job.calls,
    written: job.written,
    counts,
    shares: ctx ? ctx.shares : null,
  };
}
