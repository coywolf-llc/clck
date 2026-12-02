import { parseUserAgent } from "../clicks/ua";

/**
 * A short summary of a user agent, for example "Chrome on macOS". Browser and OS only.
 * The full user agent is never stored. It uses the click parser (src/clicks/ua.ts, Q58).
 */
export function uaSummary(userAgent: string | null): string | null {
  if (!userAgent) return null;
  const { browser, os } = parseUserAgent(userAgent);
  const name = browser ?? "Browser";
  return os ? `${name} on ${os}` : name;
}
