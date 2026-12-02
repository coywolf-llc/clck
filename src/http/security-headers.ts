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

/** Server-made pages (404): no script at all, inline styles only. */
export const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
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

export function pageHeaders(): Headers {
  return new Headers({
    ...COMMON,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": PAGE_CSP,
    "Cache-Control": "no-store",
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
