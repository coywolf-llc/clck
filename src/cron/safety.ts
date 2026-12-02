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
import {
  type SafetyLink,
  safetyFlaggedPage,
  safetyListStatement,
  safetyResultStatement,
} from "../db/links";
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
 * - The links come from the start batch of the run, not deleted and not expired, in two lists
 *   (`safetyListStatement()`): the `flagged` links, the oldest check first, so each run checks
 *   them again; and the other links: `pending` first, then the links without a check time
 *   (never checked, imported, or queued by "Check on the next run"), then the oldest check. So
 *   imported links and old links are checked over time, and a destination that turns bad later
 *   is found.
 * - What is checked: every destination of a link, its own and those of its targeting rules and
 *   A/B variants. A link is flagged when one of them matches.
 * - The step is sized by hashes, not by links: the safety share of the run (40 SHA-256 hashes
 *   with the Free plan values). A URL that two links share is hashed one time. Flagged links
 *   use at most half of the share, and the other links are taken in order while their hashes
 *   fit (Phase 4 review, K1). A link whose hashes do not fit waits for the next run, where it
 *   is the first of its list: the first link of each list is checked also when its hashes do
 *   not fit the share (one such link in a run, at most `CHECKS_SAFETY_HASHES_PER_LINK` hashes), so no
 *   link blocks the links behind it for good. See `next()` in `safetyStep()`.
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

function isFlagged(link: SafetyLink): boolean {
  return link.safety_status === "flagged";
}

/** True when the last check of `a` is older than that of `b`. A link without a check is the oldest. */
function olderCheck(a: SafetyLink, b: SafetyLink): boolean {
  return (a.safety_checked_at ?? -1) < (b.safety_checked_at ?? -1);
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
  const share = ctx.shares.safety;
  /** The hashes that flagged links may use: half of the share. */
  const half = Math.floor(share / 2);
  let left = share;
  let flaggedLeft = half;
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

  /** No flagged link, and no other link, was looked at yet in this run. */
  let firstFlagged = true;
  let firstOther = true;
  /** The one link of the run that is checked although its hashes do not fit: it was taken. */
  let forced = false;
  /** The first flagged link of the run when its hashes do not fit: it may be the forced link. */
  let deferred: SafetyLink | null = null;
  /** The share is used up: the links that are left wait for the next run. */
  let stopped = false;
  /** A link has more hashes than one link may have. It is never checked. */
  let tooLarge = false;
  /**
   * A link may be checked past the share only in a run with the full share. After a run that
   * Cloudflare ended, the share is lower: a link past it could be what ended that run (450
   * hashes are several milliseconds of CPU time), so it is not tried again until runs have
   * ended well and the share is full. Else one such link would end every run, and the steps
   * after this one would never run.
   */
  const mayForce = share >= limits.safety.full;
  /** A first link that did not fit was left out because `mayForce` is false. */
  let heldBack = false;
  /** Links that the run took. */
  let taken = 0;

  /** The expressions of each URL that the run looked at: made one time (it costs CPU time). */
  const expressionsOf = new Map<string, string[]>();
  const expressions = (url: string): string[] => {
    let list = expressionsOf.get(url);
    if (list === undefined) {
      list = urlExpressions(url);
      expressionsOf.set(url, list);
    }
    return list;
  };
  /** The URLs of the links that the run took: their hashes are counted. */
  const claimed = new Set<string>();
  /** The hashes that a link still needs: those of its URLs that no link of the run has. */
  const costOf = (link: SafetyLink): number => {
    let cost = 0;
    for (const u of urlsOf(link)) if (!claimed.has(u)) cost += expressions(u).length;
    return cost;
  };

  /**
   * Takes a link: counts its hashes and takes `charge` hashes from the share. The hashes are
   * computed later, all those of a request in one step (`hashBatch()`).
   */
  const take = (link: SafetyLink, charge: number): SafetyLink => {
    for (const u of urlsOf(link)) {
      if (claimed.has(u)) continue;
      claimed.add(u);
      counts.safety_hashes += expressions(u).length;
    }
    left = Math.max(0, left - charge);
    taken += 1;
    return link;
  };

  /** Computes the hashes of the URLs of a request that have none yet. */
  const hashBatch = async (batch: SafetyLink[]): Promise<void> => {
    const fresh = [...new Set(batch.flatMap(urlsOf))].filter((u) => !urls.has(u));
    const hashed = await Promise.all(fresh.map((u) => expressionHashes(expressions(u))));
    fresh.forEach((u, i) => {
      urls.set(u, { hashes: hashed[i] as UrlHashes });
    });
  };

  /**
   * The next link to check from the queue of a page, or null when no link of it fits any more.
   * The rules of the share (Phase 4 review, K1):
   *
   * - Flagged links come first and use at most half of the share, so the other links always
   *   get the other half. A flagged link that does not fit in what is left of the half waits,
   *   and the flagged links after it are tried.
   * - The other links are taken in order while their hashes fit. The first one that does not
   *   fit ends the step: it and the links after it wait.
   * - No link can block the links behind it for good. The first flagged link of a run, and the
   *   first other link of a run, are checked also when their hashes do not fit (a link has at
   *   most `limits.safetyLinkMax` hashes): at most one such link in a run, the one with the
   *   older check. A flagged one counts as its half of the share, so the other links keep
   *   theirs. Another one uses up the share. Only a run with the full share does this
   *   (`mayForce`): after a run that Cloudflare ended, such a link is left out (`share`), and
   *   the links behind it are tried.
   * - A link with more hashes than `limits.safetyLinkMax` is never checked (`too_large`). The
   *   rules for a link's destinations do not allow one.
   */
  const next = (queue: SafetyLink[]): SafetyLink | null => {
    while (queue.length > 0 && !stopped) {
      const link = queue[0] as SafetyLink;
      const cost = costOf(link);
      if (cost > limits.safetyLinkMax) {
        queue.shift();
        tooLarge = true;
        continue;
      }
      if (isFlagged(link)) {
        const first = firstFlagged;
        firstFlagged = false;
        queue.shift();
        if (cost <= Math.min(flaggedLeft, left)) {
          flaggedLeft -= cost;
          return take(link, cost);
        }
        if (first && !forced && mayForce) {
          // Its half of the share is set aside now, so the other links cannot use it.
          deferred = link;
          left = Math.max(0, left - half);
          flaggedLeft = 0;
        } else if (first && !mayForce) {
          heldBack = true;
        }
        continue;
      }
      const first = firstOther;
      firstOther = false;
      if (cost <= left) {
        queue.shift();
        return take(link, cost);
      }
      if (first && !mayForce) {
        // Not in this run: the links behind it are tried, and it waits for a run with the
        // full share.
        queue.shift();
        heldBack = true;
        continue;
      }
      if (first && !forced) {
        queue.shift();
        // The flagged link that waits has the older check: it is the forced link of this run,
        // and this one of the next run.
        if (deferred !== null && olderCheck(deferred, link)) continue;
        deferred = null;
        forced = true;
        return take(link, left);
      }
      stopped = true;
    }
    if (deferred !== null && !forced) {
      const link = deferred;
      deferred = null;
      forced = true;
      return take(link, 0);
    }
    return null;
  };

  /** The code of a step that no limit of the run and no failure ended. */
  const end = (): CheckCode => {
    if (tooLarge) return "too_large";
    // A link waits for a run with the full share, or links wait and none was checked (the
    // rules above take at least one): never `ok`.
    return heldBack || (taken === 0 && stopped) ? "share" : "ok";
  };

  const run = async (): Promise<CheckCode> => {
    let page = firstPage;
    /** A link that was taken but did not fit the prefixes of a request: first in the next one. */
    let carry: SafetyLink | null = null;
    for (;;) {
      const queue = page.filter((link) => !seen.has(key(link)));
      for (const link of queue) seen.set(key(link), link);
      const work = () =>
        carry !== null || (deferred !== null && !forced) || (queue.length > 0 && !stopped);
      while (work()) {
        if (late()) return "late";
        if (!job.canCall(1, keep)) return "calls";
        const fit = Math.floor(job.rowsLeft() / SAFETY_RESULT_ROWS);
        if (fit < 1) return "budget";

        // The links of one request. A request keeps to its prefixes: one for each expression
        // of a URL without an answer, counted before the hashes are made (two expressions
        // with the same prefix count twice). A link alone may need more: its own requests.
        const batch: SafetyLink[] = [];
        const asked = new Set<string>();
        let planned = 0;
        while (batch.length < Math.min(CHECKS_SAFETY_LINKS_PER_REQUEST, fit)) {
          const link: SafetyLink | null = carry ?? next(queue);
          carry = null;
          if (link === null) break;
          let more = 0;
          for (const u of urlsOf(link)) {
            if (!asked.has(u) && urls.get(u)?.threat === undefined) more += expressions(u).length;
          }
          if (batch.length > 0 && planned + more > PREFIXES_PER_REQUEST) {
            carry = link;
            break;
          }
          for (const u of urlsOf(link)) asked.add(u);
          planned += more;
          batch.push(link);
        }
        if (batch.length === 0) break;
        await hashBatch(batch);
        const prefixes = new Set<string>();
        for (const u of asked) {
          const state = urls.get(u) as UrlState;
          if (state.threat === undefined) for (const p of state.hashes.prefixes) prefixes.add(p);
        }

        // The request (more than one only for one link with very many destinations). Google's
        // rule: a match may be shown only while its answer is valid, from "now" plus the
        // answer's `cache_duration`. The time before the request is the earlier "now".
        const list = [...prefixes];
        const answer: SearchAnswer = new Map();
        const sentAt = clock();
        let cacheMs = CACHE_MAX_MS;
        for (let i = 0; i < list.length; i += PREFIXES_PER_REQUEST) {
          if (late()) return "late";
          const result = await searchHashes(
            list.slice(i, i + PREFIXES_PER_REQUEST),
            apiKey,
            runtime.outbound,
            RUN_TIMEOUT_MS,
          );
          // A request that the sender refused to send (a key that cannot go in a header) is
          // not a request to another host (follow-up 3).
          if (!result.ok && result.refused) counts.refused += 1;
          else counts.requests += 1;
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
          const was = isFlagged(link);
          if (threat && !was) {
            counts.links_flagged += 1;
            flagged += 1;
          } else if (!threat && was) {
            flagged -= 1;
          }
        });
      }

      // The next page: only without a write budget, while the run has time, calls, and hashes,
      // and while the last page was full (its flagged part or its other part).
      const flaggedRead = page.filter(isFlagged).length;
      const full =
        page.length - flaggedRead >= limits.safetyPage ||
        flaggedRead >= safetyFlaggedPage(limits.safetyPage);
      if (!paging || stopped || left <= 0 || !full) return end();
      if (late()) return "late";
      if (!job.canCall(1, keep)) return "calls";
      const [nextPage, usage] = await job.batch([
        safetyListStatement(job.db, ctx.startedAt, limits.safetyPage),
        readUsage(job.db, job.today),
      ]);
      job.setUsage((usage?.results[0] as UsageNumbers | undefined) ?? null);
      page = (nextPage?.results ?? []) as SafetyLink[];
      lastPage = page;
      if (page.every((link) => seen.has(key(link)))) return end();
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
    // The other links of the last page, after its flagged links.
    const others = lastPage.filter((link) => !isFlagged(link));
    const last = others[others.length - 1];
    counts.pending_old_more =
      others.length >= limits.safetyPage && last !== undefined && pendingOld(last, ctx.startedAt)
        ? 1
        : 0;
  }
}
