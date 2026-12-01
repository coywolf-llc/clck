import { isbot } from "isbot";
import { UA_MAX } from "./ua";

/** Reads one request header. `Headers` fits this type. */
export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * True when no person opened the link (Q50):
 * - no user agent, or an empty one,
 * - a user agent on the `isbot` list (cut to 512 characters first, R23),
 * - a prefetch or prerender: `Sec-Purpose` or `Purpose` that starts with `prefetch`,
 *   or `X-Moz: prefetch`.
 * Bot clicks are stored, and reports leave them out by default.
 */
export function isBotClick(userAgent: string | null, headers: HeaderReader): boolean {
  const ua = (userAgent ?? "").slice(0, UA_MAX);
  if (!ua.trim()) return true;
  if (isPrefetch(headers)) return true;
  return isbot(ua);
}

function isPrefetch(headers: HeaderReader): boolean {
  for (const name of ["Sec-Purpose", "Purpose"]) {
    const value = headers.get(name);
    if (value && /^\s*prefetch\b/i.test(value)) return true;
  }
  const moz = headers.get("X-Moz");
  return moz !== null && /^\s*prefetch\s*$/i.test(moz);
}
