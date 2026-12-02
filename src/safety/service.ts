import {
  ADVISORY_URL,
  expressionHashes,
  type SearchAnswer,
  THREAT_LEARN_MORE,
  THREAT_TEXT,
  type ThreatType,
  type UrlHashes,
  urlExpressions,
  urlThreat,
} from "../../shared/safe-browsing";
import { parseTargeting } from "../../shared/targeting";
import type { AppEnv } from "../env";
import { type OutboundRuntime, outboundRuntime } from "../outbound/fetch";
import { PREFIXES_PER_REQUEST, type SearchFailure, searchHashes } from "./safe-browsing";

/** The words and Google's pages for a warning are shared with the admin. */
export { ADVISORY_URL, THREAT_LEARN_MORE, THREAT_TEXT };

/**
 * The Safe Browsing check before a write (docs/plan-phase-4.md, section 3, "Safe Browsing",
 * Q115) and what the checks run and the redirect share. Only with `SAFE_BROWSING_API_KEY`:
 * without it, no request is made and a new or changed link has no result (NULL).
 *
 * - What is checked: the link's destination and the destination of each targeting rule and
 *   A/B variant (`targetDestinations()` of shared/targeting.ts). A link is flagged when one of
 *   them is.
 * - Before a create of one link, and before a change of a destination or of the targeting:
 *   one request for all destinations of the link (two or more only past 250 prefixes). A
 *   match refuses the write (422, `unsafe_destination`), for every role. No match: `ok` and
 *   the time. A failed check (the time limit, an error of the service, a wrong key) does not
 *   block: the link is `pending`, and the checks run checks it first.
 * - This file imports nothing of src/links/, so the link service can import it.
 */

/** The time limit of a Safe Browsing request inside a request of a user. */
export const REQUEST_TIMEOUT_MS = 2_000;

/** The time limit of a Safe Browsing request in the checks run. */
export const RUN_TIMEOUT_MS = 5_000;

/** Requests of one check that run at the same time (a Worker can wait for 6 at a time). */
export const SEARCH_PARALLEL = 4;

/** The key and the `fetch` of a check. Without a key (`null`), no request is made. */
export interface SafetyContext {
  key: string | null;
  runtime: OutboundRuntime;
  timeoutMs: number;
}

/** No key: no request, and new or changed links have no result. For tests and imports. */
export const NO_SAFETY: SafetyContext = {
  key: null,
  runtime: outboundRuntime,
  timeoutMs: REQUEST_TIMEOUT_MS,
};

/** `SAFE_BROWSING_API_KEY`, trimmed, or null when it is not set. Never logged or returned. */
export function safetyKey(env: Pick<AppEnv, "SAFE_BROWSING_API_KEY">): string | null {
  const key = typeof env.SAFE_BROWSING_API_KEY === "string" ? env.SAFE_BROWSING_API_KEY.trim() : "";
  return key === "" ? null : key;
}

/** The check of a request of a user: the key of the install, 2 seconds for each request. */
export function requestSafety(env: Pick<AppEnv, "SAFE_BROWSING_API_KEY">): SafetyContext {
  return { key: safetyKey(env), runtime: outboundRuntime, timeoutMs: REQUEST_TIMEOUT_MS };
}

/** One destination of a link to check, with the field of a request that names it. */
export interface SafetyTarget {
  url: string;
  /** `destination`, `targeting.rules.<i>.destination`, or `targeting.split.<i>.destination`. */
  field: string;
}

/**
 * Every destination of a link, each one time: its own, then those of its targeting rules and
 * A/B variants (a variant with `null` is the link's own destination).
 */
export function linkTargets(destination: string, targeting: string | null): SafetyTarget[] {
  const out: SafetyTarget[] = [{ url: destination, field: "destination" }];
  const t = parseTargeting(targeting);
  const add = (url: string | null, field: string) => {
    if (url !== null && !out.some((x) => x.url === url)) out.push({ url, field });
  };
  t?.rules.forEach((r, i) => {
    add(r.destination, `targeting.rules.${i}.destination`);
  });
  t?.split.forEach((v, i) => {
    add(v.destination, `targeting.split.${i}.destination`);
  });
  return out;
}

/** The hashes of each URL (one SHA-256 for each of its expressions, at most 30). */
export async function hashUrls(urls: Iterable<string>): Promise<Map<string, UrlHashes>> {
  const list = [...new Set(urls)];
  const hashes = await Promise.all(list.map((url) => expressionHashes(urlExpressions(url))));
  return new Map(list.map((url, i) => [url, hashes[i] as UrlHashes]));
}

/**
 * Searches every prefix of `hashes`, in requests of up to `PREFIXES_PER_REQUEST`, up to
 * `SEARCH_PARALLEL` at a time. One answer for all, or the failure of the first request that
 * failed.
 */
export async function searchAll(
  ctx: SafetyContext & { key: string },
  hashes: Iterable<UrlHashes>,
): Promise<{ ok: true; answer: SearchAnswer } | { ok: false; code: SearchFailure }> {
  const prefixes = [...new Set([...hashes].flatMap((h) => h.prefixes))];
  const chunks: string[][] = [];
  for (let i = 0; i < prefixes.length; i += PREFIXES_PER_REQUEST) {
    chunks.push(prefixes.slice(i, i + PREFIXES_PER_REQUEST));
  }
  const answer: SearchAnswer = new Map();
  for (let i = 0; i < chunks.length; i += SEARCH_PARALLEL) {
    const results = await Promise.all(
      chunks
        .slice(i, i + SEARCH_PARALLEL)
        .map((c) => searchHashes(c, ctx.key, ctx.runtime, ctx.timeoutMs)),
    );
    for (const r of results) {
      if (!r.ok) return r;
      for (const [hash, details] of r.answer) {
        answer.set(hash, [...(answer.get(hash) ?? []), ...details]);
      }
    }
  }
  return { ok: true, answer };
}

/** A destination of a link that matched. */
export interface SafetyHit {
  field: string;
  threat: ThreatType;
}

/**
 * The check of the destinations of one or more links:
 * - `off`: no key, no request.
 * - `failed`: a request failed. Nothing is known.
 * - `checked`: for each list, the first destination that matched, or null.
 */
export type TargetsOutcome =
  | { kind: "off" }
  | { kind: "failed"; code: SearchFailure }
  | { kind: "checked"; hits: (SafetyHit | null)[] };

/** Checks the destinations of each list (the destinations of one link each). */
export async function checkTargetLists(
  ctx: SafetyContext,
  lists: SafetyTarget[][],
): Promise<TargetsOutcome> {
  const key = ctx.key;
  if (key === null) return { kind: "off" };
  const hashes = await hashUrls(lists.flatMap((l) => l.map((t) => t.url)));
  const found = await searchAll({ ...ctx, key }, hashes.values());
  if (!found.ok) return { kind: "failed", code: found.code };
  const hits = lists.map((list) => {
    for (const target of list) {
      const threat = urlThreat(hashes.get(target.url)?.full ?? [], found.answer);
      if (threat) return { field: target.field, threat };
    }
    return null;
  });
  return { kind: "checked", hits };
}

/** The stored safety values of a written link (the columns of `links`). */
export interface SafetyColumns {
  safety_status: "ok" | "pending" | null;
  safety_checked_at: number | null;
}

/** No key: no result. */
export const NO_RESULT: SafetyColumns = { safety_status: null, safety_checked_at: null };

/**
 * The values of a link that a check did not flag: `ok` when it was checked, `pending` when the
 * check failed or waits for the checks run, NULL without a key. The time of `pending` is the
 * time when the link got that status: the 24 hours of the redirect start there.
 */
export function safetyColumns(kind: "off" | "failed" | "ok" | "later", now: number): SafetyColumns {
  if (kind === "off") return NO_RESULT;
  return { safety_status: kind === "ok" ? "ok" : "pending", safety_checked_at: now };
}

/**
 * The message of a refused write. By Google's rules it never says that a page is unsafe
 * without doubt ("may be unsafe", "suspected"), and it has the line "Advisory provided by
 * Google".
 */
export function unsafeMessage(threat: ThreatType, field: string): string {
  const item = /^items\.(\d+)\.url$/.exec(field);
  const what = item
    ? `The URL of item ${Number(item[1]) + 1}`
    : field.startsWith("targeting.rules.")
      ? "The destination of this targeting rule"
      : field.startsWith("targeting.split.")
        ? "The destination of this A/B variant"
        : "This destination";
  return `${what} may be unsafe (suspected ${THREAT_TEXT[threat]}). Advisory provided by Google.`;
}
