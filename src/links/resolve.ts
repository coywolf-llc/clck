import { finalUrl, restProblem } from "../../shared/build-url";
import { UNCHECKED_AFTER_MS } from "../../shared/safe-browsing";
import {
  matchRule,
  NO_TARGET,
  parseTargeting,
  pickVariant,
  ruleChoice,
  type TargetChoice,
  variantChoice,
} from "../../shared/targeting";
import type { Device } from "../../shared/user-agent";
import type { Utm } from "../../shared/utm";
import { type ClickLimits, clicksStopped, type DayUsage } from "../budget";
import type { LinkRow, StatusCode } from "../db/types";

/**
 * What a request for a link gets (spec section 8, docs/plan-phase-4.md, section 3, "Redirect
 * path"): the not-found behavior of the domain, the password form, the preview page, or the
 * redirect. Pure code: no database, no request object, no clock. src/routes/redirect.ts reads
 * the link in one query and src/app.ts builds the response, so every rule of the redirect is
 * tested in Node.js (test/node/resolve.test.ts).
 *
 * Phase 4 has the expiry, the click limit, and path passthrough (Task 3), the password form
 * and the preview page (Task 4), targeting with the A/B split (Task 5), and the two Safe
 * Browsing pages (Task 9).
 */

/** The columns of a link that the redirect lookup reads, with its UTM values. */
export type ResolveLink = Pick<
  LinkRow,
  | "id"
  | "destination"
  | "status_code"
  | "query_mode"
  | "deleted_at"
  | "path_passthrough"
  | "password_hash"
  | "preview"
  | "expires_at"
  | "max_clicks"
  | "counted_clicks"
  | "targeting"
  | "safety_status"
  | "safety_checked_at"
  | "safety_threat"
  | "safety_valid_until"
> & { utm: Utm };

/** The parts of the request that the rules read. */
export interface ResolveInput {
  /** The time of the request in milliseconds (`Date.now()` in the Worker). */
  now: number;
  /** `GET` or `HEAD`. */
  method: string;
  /**
   * The rest of the path after the slug segment, still encoded as it was sent: `clck/issues`
   * for `/gh/clck/issues`. Empty for `/gh` and `/gh/`.
   */
  rest: string;
  /** The query of the request, with its `?` (`url.search`). */
  search: string;
  /** The click limits of the install (`clickLimits()`). */
  limits: ClickLimits;
  /** Today's usage from the lookup. Only read for a limited link. */
  usage: DayUsage | null;
  /** True for a bot (`isBotClick()`). Called for a limited link only, so other links pay nothing. */
  isBot: () => boolean;
  /**
   * The request has a valid grant for this link in its `__Host-clck_links` cookie
   * (src/auth/link-password.ts). Only read for a link with a password.
   */
  granted: boolean;
  /** The slug segment ended with `~` (`/slug~`, `/slug~/rest`): the preview page (Q106). */
  tilde: boolean;
  /**
   * `request.cf.country`, as the click reads it (`readCountry()` of src/clicks/input.ts). Never
   * from the IP address. A request without a country matches no targeting rule with countries.
   */
  country: string | null;
  /**
   * The device from the user agent (`readDevice()` of src/clicks/input.ts). Called only when a
   * targeting rule names a device, at most one time.
   */
  device: () => Device | null;
  /**
   * A Safe Browsing key is set (`SAFE_BROWSING_API_KEY`). Without it, no link gets a Safe
   * Browsing page (docs/plan-phase-4.md, "Safe Browsing"): the stored results stay, and the
   * links redirect as before.
   */
  safeBrowsing: boolean;
}

/**
 * The parts of a `POST` (the password form) that the rules read. No query: the answer of a
 * `POST` never depends on the final URL (`resolvePost()`).
 */
export type ResolvePostInput = Pick<ResolveInput, "now" | "rest" | "limits" | "usage">;

/**
 * A page that shows the destination before a visitor goes on. Each records a click, as the
 * redirect does, because the app does not see the next step.
 * - `preview`: `preview` is on, or the slug segment ended with `~` (Q106).
 * - `unsafe`: Safe Browsing flagged a destination of the link: the warning page (Q116).
 * - `unchecked`: the link is `pending` for more than 24 hours: the "not checked yet" page.
 * - `stale`: the link is flagged, but Google's answer is no longer valid (its `cache_duration`
 *   ended): the neutral "not checked recently" page, with no word of Google, until the next
 *   check. Google allows a warning only while its answer is valid.
 */
export type PageKind = "preview" | "unsafe" | "unchecked" | "stale";

/** Why a link does not redirect. Each one gets the not-found behavior of the domain. */
export type NotFoundReason =
  /** The link is deleted. */
  | "deleted"
  /** `expires_at` is now or in the past. */
  | "expired"
  /** `counted_clicks` reached `max_clicks`. */
  | "limit_reached"
  /** A limited link on a day when clicks are stopped (Q127): its counter cannot count. */
  | "clicks_stopped"
  /** A `HEAD` request for a limited link: it is not counted, so it does not get the destination (Q100). */
  | "head"
  /** A bot or a prefetch on a limited link: it is not counted either (Q100, Q101). */
  | "bot"
  /** Path passthrough: the rest is refused, or the final URL is longer than 8,192 characters (Q107). */
  | "path";

/** What a request for a link gets, once the destination is chosen. */
export type Outcome =
  | { kind: "not_found"; reason: NotFoundReason }
  /** The link has a password and the request has no grant: the form, status 401. No click. */
  | { kind: "password" }
  | {
      kind: "redirect";
      location: string;
      status: StatusCode;
      /**
       * True when a browser must not keep the redirect (Phase 4 review, D4): the link has a rule
       * that a kept redirect would skip (`uncacheable()`). The response then has
       * `Cache-Control: no-store` for every status.
       */
      noStore: boolean;
      /** The link has a click limit: the click write counts it, with the weight 2 (Q110). */
      limited: boolean;
      /**
       * The targeting rule (`r:<id>`) or A/B variant (`s:<id>`) whose destination the request
       * got, or null. The click stores it, and a click with a variant weighs 2 (Q110).
       */
      variant: string | null;
    }
  | {
      /** A page before the destination (`PageKind`). A click. */
      kind: PageKind;
      /** The final URL, as the redirect would send it: the chosen destination. */
      location: string;
      limited: boolean;
      variant: string | null;
      /** The stored threat type of a flagged link (`unsafe`), else null. */
      threat: string | null;
    };

export type Resolution =
  | Outcome
  | {
      /**
       * Step 4: no targeting rule matched, and the link's A/B split decides. The caller makes
       * the bucket of the visitor (`splitBucket()` of src/clicks/split.ts) and calls `pick()`
       * with it. So the bucket, and with `UNIQUE_VISITORS=on` the read of the address, happen
       * only for a request that the split decides: never for the password form, a link that
       * does not redirect, or a rule.
       */
      kind: "split";
      /** The outcome for the bucket (0 to 9,999) of the visitor. */
      pick(bucket: number): Outcome;
    };

/** What a `POST` on a link gets: the not-found behavior, `405` (no password), or the check. */
export type PostResolution =
  | { kind: "not_found"; reason: NotFoundReason }
  | { kind: "no_password" }
  | { kind: "check" };

const notFound = (reason: NotFoundReason) => ({ kind: "not_found", reason }) as const;

/**
 * The reasons that a link does not redirect for any request (Q125, Q127): deleted, expired, at
 * its limit, or a limited link on a day when clicks are stopped. Null when none applies.
 */
function unavailable(
  link: ResolveLink,
  input: Pick<ResolveInput, "now" | "limits" | "usage">,
): NotFoundReason | null {
  if (link.deleted_at !== null) return "deleted";
  if (link.expires_at !== null && link.expires_at <= input.now) return "expired";
  if (link.max_clicks !== null) {
    if (link.counted_clicks >= link.max_clicks) return "limit_reached";
    if (clicksStopped(input.limits, input.usage)) return "clicks_stopped";
  }
  return null;
}

/**
 * The final URL of a link for this request, or null (path passthrough refused it, Q107). The
 * destination is the one of a targeting rule or a variant, or else the link's own. The rest of
 * the path, the query mode, and the UTM values apply to each of them.
 */
function locationOf(
  link: ResolveLink,
  input: Pick<ResolveInput, "rest" | "search">,
  destination: string | null = null,
) {
  const rest = link.path_passthrough === 1 ? input.rest : "";
  return finalUrl(destination ?? link.destination, link.query_mode, link.utm, input.search, rest);
}

/**
 * Steps 5 and 6 for the chosen destination: the final URL (null is the not-found behavior),
 * then the preview page or the redirect.
 */
function finish(
  link: ResolveLink,
  input: ResolveInput,
  choice: TargetChoice,
  limited: boolean,
): Outcome {
  const location = locationOf(link, input, choice.destination);
  if (location === null) return notFound("path");
  const { variant } = choice;
  // Step 6. The Safe Browsing pages come first (Q116): `safety_status` covers every
  // destination of the link, its own and each one of `targetDestinations()` (shared/
  // targeting.ts), so a flag of any destination gives the warning, whichever was chosen.
  const page = safetyPage(link, input);
  if (page !== null) {
    const threat = page === "unsafe" ? link.safety_threat : null;
    return { kind: page, location, limited, variant, threat };
  }
  if (link.preview === 1 || input.tilde) {
    return { kind: "preview", location, limited, variant, threat: null };
  }
  const noStore = uncacheable(link);
  return { kind: "redirect", location, status: link.status_code, noStore, limited, variant };
}

/**
 * True when a browser must not keep a redirect of the link (Phase 4 review, D4). A browser keeps
 * a 301 or 308 with `private, max-age=90` for 90 seconds and then follows it without a request
 * to CLCK, so it would skip a rule that the lookup checks: an expiry, a click limit, a password
 * (a grant ends, and a new password ends every grant), targeting (a country or a device can
 * change, and so can the rules), and a Safe Browsing state other than `ok` or none (a pending
 * link gets the "not checked yet" page after 24 hours, and can become flagged). Such a link gets
 * `Cache-Control: no-store`. Other links keep `private, max-age=90` on 301 and 308.
 */
export function uncacheable(
  link: Pick<
    ResolveLink,
    "expires_at" | "max_clicks" | "password_hash" | "targeting" | "safety_status"
  >,
): boolean {
  return (
    link.expires_at !== null ||
    link.max_clicks !== null ||
    link.password_hash !== null ||
    link.targeting !== null ||
    (link.safety_status !== null && link.safety_status !== "ok")
  );
}

/**
 * The Safe Browsing page of a link, or null (Q116). Only while a key is set:
 * - `flagged`: the warning page, not a redirect, while Google's answer is valid
 *   (`safety_valid_until` is after now). After that, and for a flag without a validity, the
 *   neutral "not checked recently" page (`stale`), until the checks run checks it again.
 * - `pending` for more than 24 hours (or without a time): the "not checked yet" page. A link
 *   with NULL (made without a key, or imported) redirects as before. The checks run checks it
 *   over time, and a match gives it the warning page.
 */
function safetyPage(
  link: Pick<ResolveLink, "safety_status" | "safety_checked_at" | "safety_valid_until">,
  input: Pick<ResolveInput, "now" | "safeBrowsing">,
): "unsafe" | "stale" | "unchecked" | null {
  if (!input.safeBrowsing) return null;
  if (link.safety_status === "flagged") {
    const until = link.safety_valid_until;
    return until !== null && input.now < until ? "unsafe" : "stale";
  }
  if (link.safety_status !== "pending") return null;
  const since = link.safety_checked_at;
  return since === null || input.now - since > UNCHECKED_AFTER_MS ? "unchecked" : null;
}

/**
 * The rules in the order of spec section 8:
 *
 * 1. A deleted link, an expired link (`expires_at <= now`), and a link at its limit
 *    (`counted_clicks >= max_clicks`) get the not-found behavior (Q125).
 * 2. A limited link also gets it on a day when clicks are stopped (Q127, it fails closed),
 *    for a `HEAD` request, and for a bot (Q100): none of them would be counted, so none of
 *    them may read the destination. A link without a limit is not affected.
 * 3. A link with a password and a request without a valid grant: the password form (Q103).
 *    `GET` and `HEAD` get it, also a bot. No click is recorded for it.
 * 4. The destination (Q108): the first targeting rule whose countries and devices match the
 *    request gives it (`r:<id>`). Else, for a link with an A/B split, the bucket of the
 *    visitor picks a variant (`s:<id>`): `resolve()` returns `split`, and the caller calls
 *    `pick()` with the bucket. Else the link's own destination.
 * 5. The final URL: the destination, then the rest of the path with path passthrough on
 *    (`joinRest()`, which refuses an encoded `/` or `\`, a `.` or `..` part, and an empty
 *    part, and never changes the host), then the query mode and the UTM values. Null (a rest
 *    that is refused, or more than 8,192 characters) is the not-found behavior. With path
 *    passthrough off, the rest is ignored, as before Phase 4.
 * 6. With a Safe Browsing key: a flagged link gets the warning page while Google's answer is
 *    valid and the "not checked recently" page after that, and a link that is `pending` for
 *    more than 24 hours the "not checked yet" page (Q116). Else `preview` is on,
 *    or the slug segment ended with `~`: the preview page with the final URL (Q106). Else the
 *    redirect with the link's status code, which no browser may keep when the link has a rule
 *    that a kept redirect would skip (`uncacheable()`, review D4).
 */
export function resolve(link: ResolveLink, input: ResolveInput): Resolution {
  const gone = unavailable(link, input);
  if (gone !== null) return notFound(gone);
  const limited = link.max_clicks !== null;
  if (limited) {
    if (input.method !== "GET") return notFound("head");
    if (input.isBot()) return notFound("bot");
  }
  if (link.password_hash !== null && !input.granted) return { kind: "password" };
  const targeting = parseTargeting(link.targeting);
  if (targeting) {
    const rule = matchRule(targeting, input.country, input.device);
    if (rule) return finish(link, input, ruleChoice(rule), limited);
    const { split } = targeting;
    if (split.length > 0) {
      return {
        kind: "split",
        pick: (bucket) => {
          const variant = pickVariant(split, bucket);
          return finish(link, input, variant ? variantChoice(variant) : NO_TARGET, limited);
        },
      };
    }
  }
  return finish(link, input, NO_TARGET, limited);
}

/**
 * A `POST` on a link: the answer of the password form (docs/plan-phase-4.md, "Link password").
 * A link that does not redirect for any request (deleted, expired, at its limit, or stopped)
 * gets the not-found behavior, so no password is checked for a link that would not redirect.
 * A link without a password gets `405`, as every `POST` on a link did before Phase 4. With path
 * passthrough on, a rest that `restProblem()` refuses gets the not-found behavior too: that
 * rule reads the request only. Else the check.
 *
 * The answer never depends on the destination (Phase 4 review, S4): the final URL is not built
 * before the password is checked, so a visitor without the password cannot learn its length or
 * the names in its query from the status of a `POST`. The `GET` after "Continue" builds it and
 * gives the not-found behavior to a final URL of more than 8,192 characters. That `GET` also
 * chooses the destination of a targeting rule or a variant (step 4 of `resolve()`).
 */
export function resolvePost(link: ResolveLink, input: ResolvePostInput): PostResolution {
  const gone = unavailable(link, input);
  if (gone !== null) return notFound(gone);
  if (link.password_hash === null) return { kind: "no_password" };
  if (link.path_passthrough === 1 && input.rest !== "" && restProblem(input.rest) !== null) {
    return notFound("path");
  }
  return { kind: "check" };
}
