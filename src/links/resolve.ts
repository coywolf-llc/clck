import { finalUrl } from "../../shared/build-url";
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
 * Phase 4 has the expiry, the click limit, and path passthrough (Task 3), and the password
 * form and the preview page (Task 4). Targeting and the Safe Browsing pages come in later
 * tasks.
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
}

/** The parts of a `POST` (the password form) that the rules read. */
export type ResolvePostInput = Pick<ResolveInput, "now" | "rest" | "search" | "limits" | "usage">;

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

export type Resolution =
  | { kind: "not_found"; reason: NotFoundReason }
  /** The link has a password and the request has no grant: the form, status 401. No click. */
  | { kind: "password" }
  | {
      kind: "redirect";
      location: string;
      status: StatusCode;
      /** The link has a click limit: the click write counts it, with the weight 2 (Q110). */
      limited: boolean;
    }
  | {
      /** The preview page (`preview` is on, or the slug segment ended with `~`). A click. */
      kind: "preview";
      /** The final URL, as the redirect would send it. */
      location: string;
      limited: boolean;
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

/** The final URL of a link for this request, or null (path passthrough refused it, Q107). */
function locationOf(link: ResolveLink, input: Pick<ResolveInput, "rest" | "search">) {
  const rest = link.path_passthrough === 1 ? input.rest : "";
  return finalUrl(link.destination, link.query_mode, link.utm, input.search, rest);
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
 * 4. The final URL: the destination, then the rest of the path with path passthrough on
 *    (`joinRest()`, which refuses an encoded `/` or `\`, a `.` or `..` part, and an empty
 *    part, and never changes the host), then the query mode and the UTM values. Null (a rest
 *    that is refused, or more than 8,192 characters) is the not-found behavior. With path
 *    passthrough off, the rest is ignored, as before Phase 4.
 * 5. `preview` is on, or the slug segment ended with `~`: the preview page with the final URL
 *    (Q106). Else the redirect with the link's status code.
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
  const location = locationOf(link, input);
  if (location === null) return notFound("path");
  if (link.preview === 1 || input.tilde) return { kind: "preview", location, limited };
  return { kind: "redirect", location, status: link.status_code, limited };
}

/**
 * A `POST` on a link: the answer of the password form (docs/plan-phase-4.md, "Link password").
 * A link that does not redirect for any request (deleted, expired, at its limit, or stopped)
 * and a rest of the path that the `GET` would refuse get the not-found behavior, so no
 * password is checked for a link that would not redirect. A link without a password gets
 * `405`, as every `POST` on a link did before Phase 4. Else the check.
 */
export function resolvePost(link: ResolveLink, input: ResolvePostInput): PostResolution {
  const gone = unavailable(link, input);
  if (gone !== null) return notFound(gone);
  if (link.password_hash === null) return { kind: "no_password" };
  if (locationOf(link, input) === null) return notFound("path");
  return { kind: "check" };
}
