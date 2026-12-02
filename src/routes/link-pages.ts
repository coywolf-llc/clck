import { threatName } from "../../shared/safe-browsing";
import { type AttemptResult, checkLinkPassword } from "../auth/link-password";
import type { AppEnv } from "../env";
import { escapeHtml, htmlPage } from "../http/html";
import { FORM_CSP } from "../http/security-headers";
import { ServiceError } from "../links/service";
import { ADVISORY_URL, THREAT_LEARN_MORE, THREAT_TEXT } from "../safety/service";
import { readLimitedBody } from "./admin-api/index";

/**
 * The pages of a link on the redirect path (docs/plan-phase-4.md, section 3): the password
 * form, the answer to its `POST`, and the preview page. Every page is made by the Worker,
 * with every value escaped, no script, and nothing from another host. None has a part of
 * the request path or query, except the "Continue" URL of a correct password, which is built
 * from checked parts (`continueUrl()`).
 */

/** The largest body of the password form that is read. The form sends one short field. */
export const FORM_BODY_MAX = 2048;

/** The parts of the request path of a link, as the router split them. */
export interface LinkPath {
  /** The slug segment without its `~`. It passed the slug rules. */
  slug: string;
  /** The slug segment ended with `~`. */
  tilde: boolean;
  /** The rest of the path after the slug segment, still encoded. Empty when there is none. */
  rest: string;
  /** The query of the request, with its `?` (`url.search`). */
  search: string;
}

/**
 * The URL that a correct password goes on to: `/`, the slug, `~` when the request had it,
 * `/` and the rest of the path when there is one, then the query. Built from these parts,
 * never copied from the request path, so it always starts with one `/` and a slug character:
 * a request path such as `//evil.example/x` can never become a URL of another host.
 */
export function continueUrl(path: LinkPath): string {
  const rest = path.rest === "" ? "" : `/${path.rest}`;
  return `/${encodeURIComponent(path.slug)}${path.tilde ? "~" : ""}${rest}${path.search}`;
}

/** A message on the password form, above the field. */
export type FormNotice = "wrong" | "refused" | "budget";

const NOTICE_TEXT: Record<FormNotice, string> = {
  wrong: "This password is not correct.",
  refused: "Too many tries. Try again later.",
  budget: "Password checks are paused for today. Try again after 00:00 UTC.",
};

/**
 * The password form (`GET` and `HEAD` without a grant, and the answer to a wrong or refused
 * password): status 401, or 429 for a refused one. `<form method="post">` has no `action`,
 * so the browser posts to the URL of the page, and no part of the request is in the page.
 * The page does not show the title, the destination, or whether other links exist.
 * `autocomplete="current-password"` lets a password manager fill and keep the password of
 * the short domain. `FORM_CSP`, `no-store`, `noindex`. No cookie.
 */
export function passwordFormPage(
  status: number,
  notice: FormNotice | null = null,
  headers: Record<string, string> = {},
): Response {
  const text = notice === null ? null : NOTICE_TEXT[notice];
  const wrong = notice === "wrong";
  const error =
    text === null ? "" : `\n<p id="password-error" class="error">Error: ${escapeHtml(text)}</p>`;
  const describedBy = text === null ? "" : ' aria-describedby="password-error"';
  const body = `<h1>This link needs a password</h1>
<form method="post">
<label for="password">Password</label>${error}
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required autofocus aria-invalid="${wrong ? "true" : "false"}"${describedBy}>
<button class="button" type="submit">Continue</button>
</form>`;
  const title = text === null ? "This link needs a password" : "Error: This link needs a password";
  return htmlPage(title, body, status, { csp: FORM_CSP, headers });
}

/** A short plain answer to a `POST` that is refused before the check. */
function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * True when a `POST` comes from a page of the same origin (Q105): `Origin` is there and is the
 * origin of the request URL, and `Sec-Fetch-Site`, when the browser sends it, is
 * `same-origin`. So a form on another site cannot send a guess from a visitor's browser.
 */
export function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null || origin !== url.origin) return false;
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null || site === "same-origin";
}

/**
 * The answer to a `POST` on a link with a password (docs/plan-phase-4.md, "The check"). The
 * router has done the lookup, and the link redirects for a `GET` (`resolvePost()`). Each step
 * that fails ends the request:
 *
 * 1. The body is `application/x-www-form-urlencoded` (else 415) and at most 2 KB (else 413).
 * 2. The request comes from the same origin (else 403).
 * 3. `checkLinkPassword()`: the reservation behind the write budget, then the check.
 * 4. A correct password: a `200` page with the grant cookie, a "Continue" link, and a refresh
 *    to the short link, never a redirect (Chrome and Safari check `form-action` on the
 *    redirects after a form, and the next hop goes to another host). The `GET` that follows
 *    has the grant, gets the redirect, and records the click.
 */
export async function passwordPost(
  request: Request,
  env: AppEnv,
  url: URL,
  domainId: number,
  linkId: number,
  path: LinkPath,
  now: number,
): Promise<Response> {
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return plain(415, "Send the form of this page.");
  }
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > FORM_BODY_MAX) {
    return plain(413, "The request is too large.");
  }
  if (!sameOrigin(request, url)) return plain(403, "Send the form of this page.");
  let body: string;
  try {
    body = await readLimitedBody(request, FORM_BODY_MAX);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 413)
      return plain(413, "The request is too large.");
    throw e;
  }
  const password = new URLSearchParams(body).get("password") ?? "";
  const result: AttemptResult = await checkLinkPassword(
    env,
    request,
    domainId,
    linkId,
    password,
    now,
  );
  switch (result.kind) {
    case "wrong":
      return passwordFormPage(401, "wrong");
    case "refused":
      return passwordFormPage(429, "refused", { "Retry-After": String(result.retryAfter) });
    case "budget":
      return passwordFormPage(429, "budget", { "Retry-After": String(result.retryAfter) });
    case "correct":
      return passwordCorrectPage(continueUrl(path), result.setCookie);
  }
}

/**
 * The answer to a correct password: status 200, the grant cookie, a "Continue" link, and a
 * refresh to the same URL. `PAGE_CSP` (no form, no script), `no-store`, `noindex`.
 */
export function passwordCorrectPage(next: string, setCookie: string): Response {
  const href = escapeHtml(next);
  return htmlPage(
    "Password correct",
    `<h1>Password correct</h1>\n<p><a class="button" href="${href}">Continue</a></p>`,
    200,
    {
      head: `<meta http-equiv="refresh" content="0; url=${href}">`,
      headers: { "Set-Cookie": setCookie },
    },
  );
}

/** A page with a destination: the preview page, and the two pages of Safe Browsing. */
export interface DestinationPage {
  /** The `<title>` and the heading. */
  heading: string;
  /** A class of the heading (`warning` for the Safe Browsing warning), or none. */
  headingClass?: "warning";
  /** Paragraphs under the heading, as escaped HTML. */
  intro?: string[];
  /** The final URL: shown as text and used by the one link. */
  location: string;
  /** The text of the link to the destination. */
  continueText: string;
  /** Paragraphs under the link, as escaped HTML. */
  notes?: string[];
}

/**
 * A page that shows a destination before a visitor goes on: the heading, the host of the
 * final URL in bold, the final URL as text (escaped and wrapped, never a second link), and
 * one link with the final URL. Status 200, `PAGE_CSP`, `no-store`, `noindex`, no cookie. The
 * link goes straight to the destination, so nothing counts or follows the visitor after the
 * page. The page has the `Referrer-Policy` of every server-made page
 * (`strict-origin-when-cross-origin`), so the destination gets the short domain as the
 * referrer. The two Safe Browsing pages are this page with another heading and text.
 */
export function destinationPage(page: DestinationPage): Response {
  let host = "";
  try {
    host = new URL(page.location).host;
  } catch {
    host = "";
  }
  const cls = page.headingClass ? ` class="${page.headingClass}"` : "";
  const parts = [`<h1${cls}>${escapeHtml(page.heading)}</h1>`];
  for (const p of page.intro ?? []) parts.push(`<p>${p}</p>`);
  if (host !== "") parts.push(`<p class="host"><strong>${escapeHtml(host)}</strong></p>`);
  parts.push(`<p class="url" translate="no">${escapeHtml(page.location)}</p>`);
  parts.push(
    `<p><a class="button" href="${escapeHtml(page.location)}">${escapeHtml(page.continueText)}</a></p>`,
  );
  for (const p of page.notes ?? []) parts.push(`<p>${p}</p>`);
  return htmlPage(page.heading, parts.join("\n"), 200);
}

/**
 * The preview page (Q106): for a link with `preview` on, and for `/slug~`. It shows the final
 * URL that the redirect would send, with the path, the query, and the UTM values. The click is
 * recorded when the page is shown, because the app does not see the next step.
 */
export function previewPage(location: string): Response {
  return destinationPage({
    heading: "This short link goes to",
    location,
    continueText: "Continue",
  });
}

/** A link to another site, escaped, for a paragraph of a page. */
function externalLink(href: string, text: string): string {
  return `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
}

/**
 * The warning page of a flagged link (docs/plan-phase-4.md, "Safe Browsing", Q116): the
 * destination page with the heading "This link may be unsafe", the threat that Google's list
 * names, the line "Advisory provided by Google" with Google's link, Google's page to learn more,
 * the destination as text, and "Continue anyway". It never says that the page is unsafe without
 * doubt ("may be", "suspected"), as Google's rules ask. No `Location` header: not a redirect.
 */
export function unsafePage(location: string, storedThreat: string | null): Response {
  const threat = threatName(storedThreat);
  const intro = threat
    ? `Google Safe Browsing lists the destination as suspected ${escapeHtml(THREAT_TEXT[threat])}.`
    : "Google Safe Browsing lists the destination as suspected harmful.";
  const notes = [`${externalLink(ADVISORY_URL, "Advisory provided by Google")}`];
  if (threat) {
    notes.push(externalLink(THREAT_LEARN_MORE[threat], `Learn more about ${THREAT_TEXT[threat]}`));
  }
  notes.push("Safe Browsing can be wrong. Continue only if you trust the destination.");
  return destinationPage({
    heading: "This link may be unsafe",
    headingClass: "warning",
    intro: [intro],
    location,
    continueText: "Continue anyway",
    notes,
  });
}

/**
 * The page of a link that Safe Browsing has not checked for more than 24 hours (Q116): the
 * destination page with the text "This link was not checked yet." and "Continue". So a link
 * that was made while Google did not answer, and that the checks run did not reach, does not
 * send a visitor straight to a destination that nobody checked.
 */
export function uncheckedPage(location: string): Response {
  return destinationPage({
    heading: "This short link goes to",
    intro: ["This link was not checked yet. Look at the address before you go on."],
    location,
    continueText: "Continue",
  });
}

/**
 * The page of a flagged link after Google's answer stopped being valid (its `cache_duration`
 * ended, `safety_valid_until`). Google allows a Safe Browsing warning only while the answer is
 * valid, so this page says nothing of Google or of a threat: the destination page with the text
 * "This link was not checked recently." and "Continue". The link does not redirect straight to
 * a destination that was flagged, and gets the warning page again after the next check that
 * finds a match.
 */
export function notRecentPage(location: string): Response {
  return destinationPage({
    heading: "This short link goes to",
    intro: ["This link was not checked recently. Look at the address before you go on."],
    location,
    continueText: "Continue",
  });
}
