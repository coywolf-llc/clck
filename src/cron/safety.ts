import {
  CACHE_MAX_MS,
  expressionHashes,
  type SearchAnswer,
  THREAT_NAMES,
  type ThreatType,
  UNCHECKED_AFTER_MS,
  type UrlHashes,
  urlExpressions,
  urlThreat,
} from "../../shared/safe-browsing";
import { CHECKS_SAFETY_LINKS_PER_REQUEST, type ChecksLimits, type UsageNumbers } from "../budget";
import { type SafetyLink, safetyListStatement, safetyResultStatement } from "../db/links";
import { readUsage } from "../db/write-usage";
import { PREFIXES_PER_REQUEST, searchHashes } from "../safety/safe-browsing";
import { linkTargets, RUN_TIMEOUT_MS, safetyKey } from "../safety/service";
import type { ChecksContext } from "./checks";
import { CALLS_AFTER_HEALTH } from "./health";
import type { CheckCode } from "./status";

/**
 * The Safe Browsing step of the checks run (docs/plan-phase-4.md, section 3, "Safe Browsing",
 * Q116). It runs only with `SAFE_BROWSING_API_KEY`.
 *
 * - The links come from the start batch of the run: not deleted, not expired, `flagged` first
 *   (so each run checks them again), then `pending`, then the links without a check time (never
 *   checked, imported, or queued by "Check on the next run"), then the oldest check
 *   (`safetyListStatement()`). So imported links and old links are checked over time, and a
 *   destination that turns bad later is found.
 * - What is checked: every destination of a link, its own and those of its targeting rules and
 *   A/B variants. A link is flagged when one of them matches.
 * - The step is sized by hashes, not by links: the safety share of the run (40 SHA-256 hashes
 *   with the Free plan values). Links are taken in order while their hashes fit, and a link
 *   whose hashes do not fit waits for the next run. A URL that two links share is hashed one
 *   time.
 * - One request holds the prefixes of up to `CHECKS_SAFETY_LINKS_PER_REQUEST` links, and up to
 *   `PREFIXES_PER_REQUEST` prefixes. The results of a request are written with one D1 call
 *   before the next request starts, so a run that Cloudflare ends loses at most one request.
 * - Before each request: the time of the run (no new request after `ChecksLimits.windowMs`,
 *   code `late`), the D1 calls (`calls`), and the write budget: 2 rows for each link of the
 *   request, from `Job.rowsLeft()` (`budget`).
 * - Each result `UPDATE` names the destination and the targeting that were checked (review
 *   finding 10): a link that changed during the check gets no result.
 * - A match sets `flagged`, the threat type, and `safety_valid_until`: the time before the
 *   request plus the `cache_duration` of Google's answer (at most a day). Google allows a
 *   warning only while its answer is valid; after that time the redirect shows the neutral
 *   "not checked recently" page. No match sets `ok`, also for a link that was flagged: Google
 *   no longer lists it.
 * - With the Paid plan values (`D1_WRITE_BUDGET=0`), the links are read again, 1,000 at a time,
 *   while time, calls, and hashes are left.
 *
 * Only a status, a threat name, and two times are stored.
 */

/** Rows that one result can write: the link row, and its row in `links_safety_flagged`. */
export const SAFETY_RESULT_ROWS = 2;

/**
 * The D1 calls that the steps after this one need: the health step (2 to 3 with the Free plan
 * values), Fathom's older days, and the end. With the Paid plan values a third of the calls of
 * the run, so the health step gets its share of a long run.
 */
export function callsAfterSafety(limits: Pick<ChecksLimits, "calls">): number {
  return Math.max(CALLS_AFTER_HEALTH + 3, Math.floor(limits.calls / 3));
}

/** A URL of the run: its hashes, and its threat once a request answered for it. */
interface UrlState {
  hashes: UrlHashes;
  /** The threat of the answer, null for no match, undefined before an answer. */
  threat?: ThreatType | null;
  /**
   * Until when the answer may be shown as a warning: the time before the request plus the
   * `cache_duration` of the answer (the shortest one when the URL needed more requests).
   */
  validUntil?: number;
}

function key(link: SafetyLink): string {
  return `${link.domain_id}:${link.id}`;
}

/** The URLs of a link to check, each one time. */
function urlsOf(link: SafetyLink): string[] {
  return linkTargets(link.destination, link.targeting).map((t) => t.url);
}

/** True when the link is `pending` for more than 24 hours at `now` (the 24-hour page). */
function pendingOld(link: SafetyLink, now: number): boolean {
  if (link.safety_status !== "pending") return false;
  return link.safety_checked_at === null || now - link.safety_checked_at > UNCHECKED_AFTER_MS;
}

/**
 * Runs the Safe Browsing step on the links of the start batch. `flaggedBefore` is the number of
 * flagged links of the install at the start (an index read of the start batch).
 */
export async function safetyStep(
  ctx: ChecksContext,
  firstPage: SafetyLink[],
  flaggedBefore: number,
): Promise<CheckCode> {
  const { job, limits, runtime, counts } = ctx;
  const apiKey = safetyKey(ctx.env);
  if (apiKey === null) return "off";
  let left = ctx.shares.safety;
  const clock = () => runtime.clock();
  const late = () => clock() - ctx.startedAt > limits.windowMs;
  const keep = callsAfterSafety(limits);
  const paging = ctx.config.d1WriteBudget === 0;
  const urls = new Map<string, UrlState>();
  /** Links that this run has taken. A later page does not take them again. */
  const seen = new Map<string, SafetyLink>();
  /** Links that got a result. */
  const done = new Set<string>();
  let flagged = flaggedBefore;
  let lastPage = firstPage;

  const run = async (): Promise<CheckCode> => {
    let page = firstPage;
    for (;;) {
      const queue = page.filter((link) => !seen.has(key(link)));
      for (const link of queue) seen.set(key(link), link);
      while (queue.length > 0) {
        if (late()) return "late";
        if (!job.canCall(1, keep)) return "calls";
        const fit = Math.floor(job.rowsLeft() / SAFETY_RESULT_ROWS);
        if (fit < 1) return "budget";

        // The links of one request: in order, while their hashes fit the share.
        const batch: SafetyLink[] = [];
        const prefixes = new Set<string>();
        let shareUsed = false;
        while (queue.length > 0 && batch.length < Math.min(CHECKS_SAFETY_LINKS_PER_REQUEST, fit)) {
          const link = queue[0] as SafetyLink;
          const list = urlsOf(link);
          const fresh = list.filter((u) => !urls.has(u));
          const expressions = fresh.map((u) => urlExpressions(u));
          const cost = expressions.reduce((n, e) => n + e.length, 0);
          if (cost > left) {
            shareUsed = true;
            break;
          }
          if (cost > 0) {
            const hashed = await Promise.all(expressions.map((e) => expressionHashes(e)));
            fresh.forEach((u, i) => {
              urls.set(u, { hashes: hashed[i] as UrlHashes });
            });
            left -= cost;
            counts.safety_hashes += cost;
          }
          const add = new Set(
            list.flatMap((u) => {
              const state = urls.get(u) as UrlState;
              return state.threat === undefined ? state.hashes.prefixes : [];
            }),
          );
          const added = [...add].filter((p) => !prefixes.has(p));
          // A request keeps to its prefixes. A link alone may need more: its own requests.
          if (batch.length > 0 && prefixes.size + added.length > PREFIXES_PER_REQUEST) break;
          for (const p of added) prefixes.add(p);
          batch.push(link);
          queue.shift();
        }
        if (batch.length === 0) return "ok";

        // The request (more than one only for one link with very many destinations). Google's
        // rule: a match may be shown only while its answer is valid, from "now" plus the
        // answer's `cache_duration`. The time before the request is the earlier "now".
        const list = [...prefixes];
        const answer: SearchAnswer = new Map();
        const sentAt = clock();
        let cacheMs = CACHE_MAX_MS;
        for (let i = 0; i < list.length; i += PREFIXES_PER_REQUEST) {
          if (late()) return "late";
          counts.requests += 1;
          const result = await searchHashes(
            list.slice(i, i + PREFIXES_PER_REQUEST),
            apiKey,
            runtime.outbound,
            RUN_TIMEOUT_MS,
          );
          // The links of the request keep their old result and stay at the front of the list.
          if (!result.ok) return result.code;
          cacheMs = Math.min(cacheMs, result.cacheMs);
          for (const [hash, details] of result.answer) {
            answer.set(hash, [...(answer.get(hash) ?? []), ...details]);
          }
        }
        // Only the URLs of the links of the request: a URL that was hashed for a link that did
        // not fit the request has no answer yet.
        for (const link of batch) {
          for (const u of urlsOf(link)) {
            const state = urls.get(u) as UrlState;
            if (state.threat === undefined) {
              state.threat = urlThreat(state.hashes.full, answer);
              state.validUntil = sentAt + cacheMs;
            }
          }
        }

        // One D1 call for the results of the request.
        const at = clock();
        const results = batch.map((link) => {
          const states = urlsOf(link).map((u) => urls.get(u) as UrlState);
          const found = new Set(states.map((state) => state.threat ?? null));
          const threat = THREAT_NAMES.find((t) => found.has(t)) ?? null;
          // A flag is valid while every answer that found a match of the link is valid.
          const validUntil = threat
            ? Math.min(...states.filter((x) => x.threat).map((x) => x.validUntil ?? at))
            : null;
          return { link, threat, validUntil };
        });
        const written = await job.batch(
          results.map(({ link, threat, validUntil }) =>
            safetyResultStatement(job.db, {
              domainId: link.domain_id,
              id: link.id,
              destination: link.destination,
              targeting: link.targeting,
              status: threat ? "flagged" : "ok",
              threat,
              checkedAt: at,
              validUntil,
            }),
          ),
        );
        results.forEach(({ link, threat }, i) => {
          if ((written[i]?.meta?.changes ?? 0) === 0) return;
          done.add(key(link));
          counts.safety_checked += 1;
          const was = link.safety_status === "flagged";
          if (threat && !was) {
            counts.links_flagged += 1;
            flagged += 1;
          } else if (!threat && was) {
            flagged -= 1;
          }
        });
        if (shareUsed) return "ok";
      }

      // The next page: only without a write budget, while the run has time, calls, and hashes.
      if (!paging || page.length < limits.safetyPage || left <= 0) return "ok";
      if (late()) return "late";
      if (!job.canCall(1, keep)) return "calls";
      const [next, usage] = await job.batch([
        safetyListStatement(job.db, ctx.startedAt, limits.safetyPage),
        readUsage(job.db, job.today),
      ]);
      job.setUsage((usage?.results[0] as UsageNumbers | undefined) ?? null);
      page = (next?.results ?? []) as SafetyLink[];
      lastPage = page;
      if (page.every((link) => seen.has(key(link)))) return "ok";
    }
  };

  try {
    return await run();
  } finally {
    // The counts for the owner's checks status (Q116): the flagged links of the install, and
    // the links that stay `pending` for more than 24 hours after the run. The list has the
    // `pending` links first, the oldest first, so the read pages have every such link unless
    // the last page ends with one (then there may be more: `pending_old_more`).
    counts.flagged_total = Math.max(0, flagged);
    counts.pending_old = [...seen].filter(
      ([k, link]) => !done.has(k) && pendingOld(link, ctx.startedAt),
    ).length;
    const last = lastPage[lastPage.length - 1];
    counts.pending_old_more =
      lastPage.length >= limits.safetyPage && last !== undefined && pendingOld(last, ctx.startedAt)
        ? 1
        : 0;
  }
}
