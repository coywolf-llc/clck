/**
 * The URL rules for a request to a link destination (docs/plan-phase-4.md, section 3, "Link
 * health", Q112). The health check of the checks run tests the destination with these rules,
 * and again each URL of a redirect (a hop), before it sends a request. A URL that breaks a
 * rule is not requested: the link gets the status `unknown` with the reason.
 *
 * - `http:` or `https:`. Destinations are both today.
 * - No user name or password.
 * - Only the default port (80 or 443): a Worker can open other ports, and a check must not
 *   be a port scan. The parser drops the default port of the scheme, so any port here is
 *   another port.
 * - The host rules of shared/public-host.ts, as for a webhook: a DNS name with a dot, no IP
 *   address in any form, no dot at the end, no empty label, no local or internal name.
 * - Not a hostname of this install: a check of the app's own short link would record a click.
 *
 * The rules read the URL after the parser, never the typed text, and the URL to request is
 * `url.href`, so what was checked is what is sent.
 *
 * No runtime APIs other than `URL`, so the Worker, the admin, and Node.js load this file.
 */

import { publicHostProblem } from "./public-host.ts";

/**
 * The longest URL that a check requests. A destination has at most 2,048 characters, and the
 * final URL of a redirect at most 8,192 (shared/build-url.ts). A `Location` that is longer is
 * not followed.
 */
export const CHECK_URL_MAX = 8192;

/**
 * Why a URL is not requested. These are fixed codes, stored as `links.health_reason`
 * (shared/health.ts). `not_public` covers every host rule of shared/public-host.ts other than
 * the install's own hosts.
 */
export const CHECK_URL_REASONS = [
  "invalid",
  "scheme",
  "user_info",
  "port",
  "too_long",
  "not_public",
  "own_host",
] as const;

export type CheckUrlReason = (typeof CHECK_URL_REASONS)[number];

export type CheckUrlResult =
  | {
      ok: true;
      /** The URL as the parser writes it (`url.href`). Request this text. */
      url: string;
      /** The hostname, lowercase. */
      host: string;
    }
  | { ok: false; reason: CheckUrlReason };

const refuse = (reason: CheckUrlReason): CheckUrlResult => ({ ok: false, reason });

/**
 * Checks one URL of a link check: the destination, or the absolute URL of a hop (a relative
 * `Location` is resolved against the URL before it first). `installHosts` are the hostnames
 * of this install: every row of `domains`, and `PRIMARY_DOMAIN`.
 */
export function checkRequestUrl(
  input: unknown,
  installHosts: readonly string[] = [],
): CheckUrlResult {
  if (typeof input !== "string" || input.trim() === "") return refuse("invalid");
  if (input.length > CHECK_URL_MAX) return refuse("too_long");
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return refuse("invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse("scheme");
  if (url.username !== "" || url.password !== "") return refuse("user_info");
  if (url.port !== "") return refuse("port");
  if (url.href.length > CHECK_URL_MAX) return refuse("too_long");
  const host = url.hostname.toLowerCase();
  const problem = publicHostProblem(host, installHosts);
  if (problem === "install_host") return refuse("own_host");
  if (problem) return refuse("not_public");
  return { ok: true, url: url.href, host };
}
