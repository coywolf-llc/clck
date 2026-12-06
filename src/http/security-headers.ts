/**
 * Headers for HTML responses made by the Worker. No third-party source is
 * allowed anywhere. Link redirects get none of these (spec section 8 forbids a
 * Referrer-Policy header on redirects).
 */

const COMMON: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/** The admin shell: scripts and styles from the same origin only. Passkeys allowed. */
export const ADMIN_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // The YOURLS import parses the dump in a module Web Worker, a file of /admin/workers/
  // that the Worker serves with `WORKER_FILE_CSP`. Never blob: (scripts/check-build.mjs
  // checks the build).
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Server-made pages (404, the preview page of a link, "Password correct", the link-in-bio
 * page): no script at all, inline styles only, nothing from another host.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The password form of a link (docs/plan-phase-4.md, "Link password", Q105): `PAGE_CSP`, and
 * the form may post to this origin only. The form has no `action`, so it posts to its own URL.
 */
export const FORM_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The import Web Worker file. A dedicated worker takes its CSP from its own response, not
 * from the page that starts it. The worker reads raw dump bytes (IP columns too), so it may
 * load nothing and send nothing: no import, no fetch, no eval. It only gets and posts
 * messages. scripts/check-build.mjs checks that the built file needs none of these.
 */
export const WORKER_FILE_CSP = "default-src 'none'";

export const ADMIN_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), " +
  "publickey-credentials-get=(self), publickey-credentials-create=(self)";

export function adminHeaders(): Headers {
  return new Headers({
    ...COMMON,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": ADMIN_CSP,
    "Permissions-Policy": ADMIN_PERMISSIONS_POLICY,
    "Cache-Control": "no-cache",
  });
}

/**
 * Headers of a server-made page: `PAGE_CSP` (or `FORM_CSP` for the password form),
 * `no-store`, and `X-Robots-Tag: noindex`, with the common headers. No cookie.
 */
export function pageHeaders(csp: string = PAGE_CSP): Headers {
  return new Headers({
    ...COMMON,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": csp,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
  });
}

/** How long a browser may keep the link-in-bio page (Q123). */
export const BIO_PAGE_MAX_AGE = 60;

/**
 * Headers of the link-in-bio page (docs/plan-phase-4.md, "Link-in-bio page", Q123): `PAGE_CSP`
 * (no script, inline styles only, nothing from another host) and the common headers. Unlike the
 * other server-made pages, it is public: `Cache-Control: public, max-age=60` and no
 * `X-Robots-Tag`, so search engines may index it. No cookie.
 */
export function publicPageHeaders(): Headers {
  return new Headers({
    ...COMMON,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": PAGE_CSP,
    "Cache-Control": `public, max-age=${BIO_PAGE_MAX_AGE}`,
  });
}

/**
 * The service worker of the admin (`/admin/sw.js`, docs/spec.md section 12). A service worker
 * takes its CSP from its own response. It runs no other script (the Workbox code is in the
 * file) and fetches files of this origin only: the files of the build and the admin shell.
 */
export const SERVICE_WORKER_CSP = "default-src 'none'; connect-src 'self'";

/**
 * Headers of the service worker file. `no-cache`: the browser asks the Worker each time it
 * looks for an update, so a deploy (or a rollback) is seen at the next check.
 */
export function serviceWorkerHeaders(): Headers {
  return new Headers({
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Security-Policy": SERVICE_WORKER_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-cache",
  });
}

/** Headers of the web app manifest of the admin (`/admin/manifest.webmanifest`). */
export function manifestHeaders(): Headers {
  return new Headers({
    "Content-Type": "application/manifest+json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-cache",
  });
}

/** Headers of a Web Worker file of the admin build. The file name has a content hash. */
export function workerFileHeaders(): Headers {
  return new Headers({
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Security-Policy": WORKER_FILE_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "public, max-age=31536000, immutable",
  });
}
