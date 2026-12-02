import { finalUrl } from "../../shared/build-url";
import type { Utm } from "../../shared/utm";
import { type ClickLimits, clicksStopped, type DayUsage } from "../budget";
import type { LinkRow, StatusCode } from "../db/types";

/**
 * What a request for a link gets (spec section 8, docs/plan-phase-4.md, section 3, "Redirect
 * path"): the not-found behavior of the domain, or the redirect. Pure code: no database, no
 * request object, no clock. src/routes/redirect.ts reads the link in one query and
 * src/app.ts builds the response, so every rule of the redirect is tested in Node.js
 * (test/node/resolve.test.ts).
 *
 * Task 3 of Phase 4 has the expiry, the click limit, and path passthrough. The password form,
 * the preview page, targeting, and the Safe Browsing pages come in later tasks.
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
}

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
  /** A link with a password. The password form comes with Task 4: until then, it fails closed. */
  | "password"
  /** Path passthrough: the rest is refused, or the final URL is longer than 8,192 characters (Q107). */
  | "path";

export type Resolution =
  | { kind: "not_found"; reason: NotFoundReason }
  | {
      kind: "redirect";
      location: string;
      status: StatusCode;
      /** The link has a click limit: the click write counts it, with the weight 2 (Q110). */
      limited: boolean;
    };

const notFound = (reason: NotFoundReason): Resolution => ({ kind: "not_found", reason });

/**
 * The rules in the order of spec section 8:
 *
 * 1. A deleted link, an expired link (`expires_at <= now`), and a link at its limit
 *    (`counted_clicks >= max_clicks`) get the not-found behavior (Q125).
 * 2. A limited link also gets it on a day when clicks are stopped (Q127, it fails closed),
 *    for a `HEAD` request, and for a bot (Q100): none of them would be counted, so none of
 *    them may read the destination. A link without a limit is not affected.
 * 3. A link with a password fails closed until Task 4 adds the form.
 * 4. The final URL: the destination, then the rest of the path with path passthrough on
 *    (`joinRest()`, which refuses an encoded `/` or `\`, a `.` or `..` part, and an empty
 *    part, and never changes the host), then the query mode and the UTM values. Null (a rest
 *    that is refused, or more than 8,192 characters) is the not-found behavior. With path
 *    passthrough off, the rest is ignored, as before Phase 4.
 */
export function resolve(link: ResolveLink, input: ResolveInput): Resolution {
  if (link.deleted_at !== null) return notFound("deleted");
  if (link.expires_at !== null && link.expires_at <= input.now) return notFound("expired");
  const limited = link.max_clicks !== null;
  if (limited) {
    if (link.counted_clicks >= (link.max_clicks as number)) return notFound("limit_reached");
    if (clicksStopped(input.limits, input.usage)) return notFound("clicks_stopped");
    if (input.method !== "GET") return notFound("head");
    if (input.isBot()) return notFound("bot");
  }
  if (link.password_hash !== null) return notFound("password");
  const rest = link.path_passthrough === 1 ? input.rest : "";
  const location = finalUrl(link.destination, link.query_mode, link.utm, input.search, rest);
  if (location === null) return notFound("path");
  return { kind: "redirect", location, status: link.status_code, limited };
}
