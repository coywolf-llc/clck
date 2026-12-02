import { isbot } from "isbot";

/**
 * Device, browser, and OS from a user agent, with no package (Q58). Every value is a short
 * name from the fixed lists in this file, never text from the request, and never a version.
 * The click (src/clicks/), the session summary (src/auth/ua-summary.ts), and the importers
 * (shared/importers/) use this one parser. No runtime APIs, so it runs everywhere.
 */

/** The device of a click. The column has no CHECK list. The code checks the value. */
export type Device = "desktop" | "mobile" | "tablet";

/** A user agent is cut to this length before any pattern runs on it (R23). */
export const UA_MAX = 512;

/** Optional client hints. Chromium browsers send them on HTTPS requests by default. */
export interface UaHints {
  /** `Sec-CH-UA-Mobile`: `?1` or `?0`. */
  mobile?: string | null;
  /** `Sec-CH-UA-Platform`: a quoted name, for example `"Windows"`. */
  platform?: string | null;
}

export interface UaInfo {
  device: Device | null;
  browser: string | null;
  os: string | null;
}

/** In-app browsers first, then browsers that are built on another one, then the base browsers. */
const BROWSERS: [RegExp, string][] = [
  [/FBAN\/|FBAV\/|FB_IAB\//, "Facebook"],
  [/Instagram /, "Instagram"],
  [/LinkedInApp/, "LinkedIn"],
  [/musical_ly|BytedanceWebview|TikTok/, "TikTok"],
  [/Snapchat/, "Snapchat"],
  [/Pinterest/, "Pinterest"],
  [/MicroMessenger\//, "WeChat"],
  [/ Line\//, "LINE"],
  [/Edg(?:e|A|iOS)?\//, "Edge"],
  [/OPR\/|OPT\/|OPiOS\/|Opera/, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/YaBrowser\//, "Yandex"],
  [/Vivaldi\//, "Vivaldi"],
  [/UCBrowser\//, "UC Browser"],
  [/DuckDuckGo\/|Ddg\//, "DuckDuckGo"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/; wv\)/, "WebView"],
  [/CriOS\/|Chrome\/|Chromium\//, "Chrome"],
  [/Version\/[\d.]+.*Safari\//, "Safari"],
];

/** Sec-CH-UA-Platform values (without quotes) and the OS names that CLCK stores. */
const HINT_PLATFORMS = new Map<string, string>([
  ["android", "Android"],
  ["chrome os", "ChromeOS"],
  ["chromium os", "ChromeOS"],
  ["ios", "iOS"],
  ["linux", "Linux"],
  ["macos", "macOS"],
  ["windows", "Windows"],
]);

function browserOf(ua: string): string | null {
  for (const [pattern, name] of BROWSERS) if (pattern.test(ua)) return name;
  // An app on iOS that shows a page itself sends no "Safari/" part.
  if (/\((?:iPhone|iPad|iPod);/.test(ua) && /AppleWebKit\//.test(ua)) return "WebView";
  return null;
}

function osOf(ua: string): string | null {
  if (/iPhone|iPod/.test(ua)) return "iOS";
  if (/iPad/.test(ua)) return "iPadOS";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

function deviceOf(ua: string, os: string | null, hints: UaHints): Device | null {
  const mobileHint = hints.mobile?.trim();
  if (mobileHint === "?1") return "mobile";
  if (/iPad|Tablet|Silk\/|Kindle/.test(ua)) return "tablet";
  if (/iPhone|iPod|Mobi|Windows Phone/.test(ua)) return "mobile";
  // Android tablets send no "Mobile" part, and Chromium sends Sec-CH-UA-Mobile: ?0.
  if (os === "Android") return "tablet";
  if (os === "iOS") return "mobile";
  if (os === "iPadOS") return "tablet";
  if (os || /X11/.test(ua)) return "desktop";
  return null;
}

/** The platform hint as a stored OS name, or null when it is missing or not known. */
function hintedOs(platform: string | null | undefined): string | null {
  if (!platform || platform.length > 64) return null;
  const name = platform
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .toLowerCase();
  return HINT_PLATFORMS.get(name) ?? null;
}

/** Device, browser, and OS. All null when there is no user agent. */
export function parseUserAgent(userAgent: string | null, hints: UaHints = {}): UaInfo {
  const ua = (userAgent ?? "").slice(0, UA_MAX);
  if (!ua.trim()) return { device: null, browser: null, os: null };
  const os = hintedOs(hints.platform) ?? osOf(ua);
  return { device: deviceOf(ua, os, hints), browser: browserOf(ua), os };
}

/**
 * True when the user agent alone shows that no person opened the link (Q50): no user agent,
 * an empty one, or one on the `isbot` list (cut to 512 characters first, R23). A live click
 * also checks the prefetch headers (src/clicks/bot.ts).
 */
export function isBotUserAgent(userAgent: string | null): boolean {
  const ua = (userAgent ?? "").slice(0, UA_MAX);
  if (!ua.trim()) return true;
  return isbot(ua);
}
