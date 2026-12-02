/**
 * The referrer of a click: the `Referer` header as received, cut to 1,024 characters
 * (Q47), and its host for the reports. The live click (src/clicks/) and the importers
 * (shared/importers/) use the same rules. No runtime APIs, so it runs everywhere.
 */

export const REFERRER_MAX = 1024;
export const REFERRER_HOST_MAX = 253;

/** Referrer hosts kept for each link and day. The rest is one `(other)` row (Q69). */
export const TOP_REFERRER_HOSTS = 20;

/** The value of the row that holds the referrer hosts after the top 20 (Q69). */
export const OTHER_HOSTS = "(other)";

export interface ReferrerInfo {
  /** The header as received, at most 1,024 characters. NULL when there is none. */
  referrer: string | null;
  /**
   * The lowercase host name, at most 253 characters. NULL when the referrer is not a URL,
   * has no host, or its host is not a host name (an IP address, or a character that a
   * host name cannot have).
   */
  referrerHost: string | null;
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The host name of a URL, or null. Lowercase. Not an IPv4 or IPv6 address. */
export function referrerHostOf(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // For a scheme like android-app:, the URL keeps the host as written, so lowercase it.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > REFERRER_HOST_MAX) return null;
  const labels = host.split(".");
  if (!labels.every((l) => LABEL.test(l))) return null;
  // An IPv4 address is digits and dots. A host name has a top-level label that is not digits.
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return null;
  return host;
}

export function readReferrer(header: string | null): ReferrerInfo {
  if (!header?.trim()) return { referrer: null, referrerHost: null };
  let referrer = header.slice(0, REFERRER_MAX);
  // Do not end on half of a UTF-16 pair.
  if (/[\uD800-\uDBFF]$/.test(referrer)) referrer = referrer.slice(0, -1);
  return { referrer, referrerHost: referrerHostOf(referrer) };
}
