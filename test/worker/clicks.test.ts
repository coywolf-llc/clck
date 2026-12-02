import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, dayOf } from "../../shared/day";
import { createSession } from "../../src/auth/sessions";
import { uaSummary } from "../../src/auth/ua-summary";
import { type ClickLimits, clickLimits, clicksStopped, type DayUsage } from "../../src/budget";
import { isBotClick } from "../../src/clicks/bot";
import { type ClickRequest, readClickInput, readVisitor } from "../../src/clicks/input";
import { REFERRER_MAX, readReferrer } from "../../src/clicks/referrer";
import { parseUserAgent, type UaInfo } from "../../src/clicks/ua";
import { countClickStatement } from "../../src/db/links";
import { clicksGoOnSql } from "../../src/db/write-usage";
import type { AppEnv } from "../../src/env";
import {
  CHROME_UA,
  fixedSource,
  hex,
  isolate,
  openLink,
  storedClicks,
  storedSalts,
  wrapDb,
  writeUsage,
} from "./helpers/clicks";
import { orphanRows, resetDb, seedDomain, seedLink } from "./helpers/db";

/**
 * The click values of Task 2, and the click write of Task 3. These run in the Workers
 * runtime, so they also show that `isbot` loads and runs there.
 */

const CHROME = "Chrome/143.0.0.0";

interface Case {
  name: string;
  ua: string | null;
  hints?: { mobile?: string; platform?: string };
  expected: UaInfo;
  bot: boolean;
}

const desktop = (browser: string | null, os: string | null): UaInfo => ({
  device: "desktop",
  browser,
  os,
});
const mobile = (browser: string | null, os: string | null): UaInfo => ({
  device: "mobile",
  browser,
  os,
});
const tablet = (browser: string | null, os: string | null): UaInfo => ({
  device: "tablet",
  browser,
  os,
});
const none: UaInfo = { device: null, browser: null, os: null };

const CASES: Case[] = [
  {
    name: "Chrome on Windows",
    ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
    hints: { mobile: "?0", platform: '"Windows"' },
    expected: desktop("Chrome", "Windows"),
    bot: false,
  },
  {
    name: "Chrome on macOS",
    ua: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
    hints: { mobile: "?0", platform: '"macOS"' },
    expected: desktop("Chrome", "macOS"),
    bot: false,
  },
  {
    name: "Chrome on ChromeOS",
    ua: `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
    expected: desktop("Chrome", "ChromeOS"),
    bot: false,
  },
  {
    name: "Chrome on an Android phone (reduced user agent and hints)",
    ua: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Mobile Safari/537.36`,
    hints: { mobile: "?1", platform: '"Android"' },
    expected: mobile("Chrome", "Android"),
    bot: false,
  },
  {
    name: "Chrome on an Android tablet",
    ua: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
    hints: { mobile: "?0", platform: '"Android"' },
    expected: tablet("Chrome", "Android"),
    bot: false,
  },
  {
    name: "Chrome on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1",
    expected: mobile("Chrome", "iOS"),
    bot: false,
  },
  {
    name: "Safari on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
    expected: mobile("Safari", "iOS"),
    bot: false,
  },
  {
    name: "Safari on macOS",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
    expected: desktop("Safari", "macOS"),
    bot: false,
  },
  {
    name: "Safari on iPad with the iPad user agent",
    ua: "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
    expected: tablet("Safari", "iPadOS"),
    bot: false,
  },
  {
    // Safari on iPad asks for desktop sites by default and sends the macOS user agent.
    // It cannot be told apart from a Mac, so it counts as a Mac.
    name: "Safari on iPad with the desktop user agent",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
    expected: desktop("Safari", "macOS"),
    bot: false,
  },
  {
    name: "Firefox on Windows",
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
    expected: desktop("Firefox", "Windows"),
    bot: false,
  },
  {
    name: "Firefox on Linux",
    ua: "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
    expected: desktop("Firefox", "Linux"),
    bot: false,
  },
  {
    name: "Firefox on Android",
    ua: "Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0",
    expected: mobile("Firefox", "Android"),
    bot: false,
  },
  {
    name: "Firefox on an Android tablet",
    ua: "Mozilla/5.0 (Android 15; Tablet; rv:146.0) Gecko/146.0 Firefox/146.0",
    expected: tablet("Firefox", "Android"),
    bot: false,
  },
  {
    name: "Firefox on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15",
    expected: mobile("Firefox", "iOS"),
    bot: false,
  },
  {
    name: "Edge on Windows",
    ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36 Edg/143.0.0.0`,
    hints: { mobile: "?0", platform: '"Windows"' },
    expected: desktop("Edge", "Windows"),
    bot: false,
  },
  {
    name: "Edge on Android",
    ua: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Mobile Safari/537.36 EdgA/143.0.0.0`,
    expected: mobile("Edge", "Android"),
    bot: false,
  },
  {
    name: "Opera on Windows",
    ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36 OPR/125.0.0.0`,
    expected: desktop("Opera", "Windows"),
    bot: false,
  },
  {
    name: "Samsung Internet",
    ua: "Mozilla/5.0 (Linux; Android 15; SAMSUNG SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
    expected: mobile("Samsung Internet", "Android"),
    bot: false,
  },
  {
    name: "Facebook app on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/530.0.0.41.106;FBBV/812345678;FBDV/iPhone16,2;FBMD/iPhone;FBSN/iOS;FBSV/18.7;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/80]",
    expected: mobile("Facebook", "iOS"),
    bot: false,
  },
  {
    name: "Facebook app on Android",
    ua: "Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.92 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/530.0.0.41.106;]",
    expected: mobile("Facebook", "Android"),
    bot: false,
  },
  {
    name: "Instagram app on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 410.0.0.27.83 (iPhone16,2; iOS 18_7; en_US; en; scale=3.00; 1179x2556; 812345678)",
    expected: mobile("Instagram", "iOS"),
    bot: false,
  },
  {
    name: "LinkedIn app on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.31.1234",
    expected: mobile("LinkedIn", "iOS"),
    bot: false,
  },
  {
    name: "An app web view on Android",
    ua: "Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.92 Mobile Safari/537.36",
    expected: mobile("WebView", "Android"),
    bot: false,
  },
  {
    name: "An app web view on iPhone",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    expected: mobile("WebView", "iOS"),
    bot: false,
  },
  {
    name: "Googlebot",
    ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    expected: none,
    bot: true,
  },
  {
    name: "Googlebot for smartphones",
    ua: "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.92 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    expected: mobile("Chrome", "Android"),
    bot: true,
  },
  {
    name: "Bing",
    ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
    expected: { device: null, browser: "Chrome", os: null },
    bot: true,
  },
  {
    name: "GPTBot",
    ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
    expected: none,
    bot: true,
  },
  {
    name: "Slack link preview",
    ua: "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    expected: none,
    bot: true,
  },
  {
    name: "Facebook link preview",
    ua: "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    expected: none,
    bot: true,
  },
  { name: "X link preview", ua: "Twitterbot/1.0", expected: none, bot: true },
  { name: "curl", ua: "curl/8.7.1", expected: none, bot: true },
  { name: "Python requests", ua: "python-requests/2.32.3", expected: none, bot: true },
  { name: "an empty user agent", ua: "", expected: none, bot: true },
  { name: "spaces only", ua: "   ", expected: none, bot: true },
  { name: "no user agent", ua: null, expected: none, bot: true },
];

/** A request with these headers. Every header name that the code reads is recorded. */
function fakeRequest(
  headers: Record<string, string>,
  cf?: { country?: unknown },
): ClickRequest & { read: string[] } {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const read: string[] = [];
  return {
    read,
    cf,
    headers: {
      get(name: string) {
        read.push(name.toLowerCase());
        return lower.get(name.toLowerCase()) ?? null;
      },
    },
  };
}

const ALLOWED = {
  device: [null, "desktop", "mobile", "tablet"],
  browser: [
    null,
    "Facebook",
    "Instagram",
    "LinkedIn",
    "TikTok",
    "Snapchat",
    "Pinterest",
    "WeChat",
    "LINE",
    "Edge",
    "Opera",
    "Samsung Internet",
    "Yandex",
    "Vivaldi",
    "UC Browser",
    "DuckDuckGo",
    "Firefox",
    "WebView",
    "Chrome",
    "Safari",
  ],
  os: [null, "iOS", "iPadOS", "Android", "ChromeOS", "macOS", "Windows", "Linux"],
};

describe("device, browser, and OS", () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(parseUserAgent(c.ua, c.hints)).toEqual(c.expected);
      const headers: Record<string, string> = {};
      if (c.ua !== null) headers["User-Agent"] = c.ua;
      if (c.hints?.mobile) headers["Sec-CH-UA-Mobile"] = c.hints.mobile;
      if (c.hints?.platform) headers["Sec-CH-UA-Platform"] = c.hints.platform;
      const input = readClickInput(fakeRequest(headers));
      expect({ device: input.device, browser: input.browser, os: input.os }).toEqual(c.expected);
      expect(input.isBot).toBe(c.bot);
    });
  }

  it("uses the platform hint before the user agent, and ignores a hint it does not know", () => {
    const ua = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`;
    expect(parseUserAgent(ua, { platform: '"Chrome OS"' }).os).toBe("ChromeOS");
    expect(parseUserAgent(ua, { platform: '"Chromium OS"' }).os).toBe("ChromeOS");
    expect(parseUserAgent(ua, { platform: '"Unknown"' }).os).toBe("Linux");
    expect(parseUserAgent(ua, { platform: '"<b>Evil</b>"' }).os).toBe("Linux");
    expect(parseUserAgent(ua, { mobile: "?1" }).device).toBe("mobile");
    expect(parseUserAgent(ua, { mobile: "?0" }).device).toBe("desktop");
  });

  it("gives only names from fixed lists, never text from the request", () => {
    const samples = [
      ...CASES.map((c) => c.ua),
      "Mozilla/5.0 (EvilOS 1.0) MyBrowser/9.9",
      "Chrome/", // a name with no version
      `${"Mozilla/5.0 ".repeat(100)}<script>alert(1)</script>`,
      "\u0000ÿ😀",
    ];
    for (const ua of samples) {
      for (const platform of [
        undefined,
        '"Windows"',
        '"Robot"',
        "Windows; DROP TABLE",
        '"constructor"',
        "__proto__",
        "toString",
      ]) {
        const info = parseUserAgent(ua, { platform, mobile: "?1" });
        expect(ALLOWED.device).toContain(info.device);
        expect(ALLOWED.browser).toContain(info.browser);
        expect(ALLOWED.os).toContain(info.os);
      }
    }
  });

  it("reads only the first 512 characters of the user agent", () => {
    const padding = "x".repeat(600);
    expect(parseUserAgent(`Mozilla/5.0 (Windows NT 10.0) ${padding} Firefox/146.0`)).toEqual(
      desktop(null, "Windows"),
    );
  });

  it("the session summary uses the same parser (Q58)", () => {
    expect(
      uaSummary(
        "Mozilla/5.0 (Linux; Android 15; SAMSUNG SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Samsung Internet on Android");
    expect(uaSummary("curl/8.7.1")).toBe("Browser");
    expect(uaSummary("")).toBeNull();
  });
});

describe("speed", () => {
  /** The median time of 5 runs, after one run to warm up. */
  function medianMs(fn: () => void): number {
    fn();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      fn();
      times.push(performance.now() - start);
    }
    return times.sort((a, b) => a - b)[2] ?? Number.POSITIVE_INFINITY;
  }

  it("a 100,000-character user agent and referrer take less than 5 ms (R23)", () => {
    const shapes = [
      "a".repeat(100_000),
      "Mozilla/5.0 ".repeat(8_400),
      "(".repeat(100_000),
      "a/1.0; ".repeat(14_300),
      `${" ".repeat(99_999)}x`,
      `Mozilla/5.0 (iPhone; ${"Version/1.1.1 ".repeat(7_200)}Safari/`,
      `${"google".repeat(16_700)}bot`,
    ];
    for (const ua of shapes) {
      expect(ua.length).toBeGreaterThanOrEqual(99_000);
      const req = fakeRequest({
        "User-Agent": ua,
        Referer: `https://example.com/${ua}`,
        "Sec-CH-UA-Platform": ua,
        "Sec-CH-UA-Mobile": ua,
        "CF-Connecting-IP": "203.0.113.7",
      });
      const ms = medianMs(() => {
        const input = readClickInput(req);
        readVisitor(req, input, true);
      });
      expect(ms, ua.slice(0, 20)).toBeLessThan(5);
    }
  });
});

describe("bot clicks", () => {
  const chrome = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`;
  const headers = (h: Record<string, string>) => fakeRequest(h).headers;

  it("a person's browser is not a bot", () => {
    expect(isBotClick(chrome, headers({}))).toBe(false);
  });

  it("a prefetch or prerender is a bot click (Q50)", () => {
    expect(isBotClick(chrome, headers({ "Sec-Purpose": "prefetch" }))).toBe(true);
    expect(isBotClick(chrome, headers({ "Sec-Purpose": "prefetch;prerender" }))).toBe(true);
    expect(isBotClick(chrome, headers({ "Sec-Purpose": "Prefetch;anonymous-client-ip" }))).toBe(
      true,
    );
    expect(isBotClick(chrome, headers({ Purpose: "prefetch" }))).toBe(true);
    expect(isBotClick(chrome, headers({ "X-Moz": "prefetch" }))).toBe(true);
    expect(isBotClick(chrome, headers({ "Sec-Purpose": "prefetchx" }))).toBe(false);
    expect(isBotClick(chrome, headers({ "Sec-Purpose": "preview" }))).toBe(false);
    expect(isBotClick(chrome, headers({ "X-Moz": "something" }))).toBe(false);
  });

  it("no user agent is a bot click (Q50)", () => {
    expect(isBotClick(null, headers({}))).toBe(true);
    expect(isBotClick("", headers({}))).toBe(true);
  });
});

describe("referrer", () => {
  it("keeps the header as received, and the host in lowercase", () => {
    expect(readReferrer("https://News.Example.COM/a/B?q=1#x")).toEqual({
      referrer: "https://News.Example.COM/a/B?q=1#x",
      referrerHost: "news.example.com",
    });
    expect(readReferrer("http://example.com.:8080/")).toEqual({
      referrer: "http://example.com.:8080/",
      referrerHost: "example.com",
    });
  });

  it("keeps the app name of an android-app referrer as its host", () => {
    expect(readReferrer("android-app://com.Google.Android.gm/")).toEqual({
      referrer: "android-app://com.Google.Android.gm/",
      referrerHost: "com.google.android.gm",
    });
  });

  it("has no host when the value is not a URL or the host is not a host name", () => {
    for (const value of [
      "not a url",
      "example.com/page",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://192.0.2.10/",
      "http://0x7f.1/",
      "http://[2001:db8::1]/",
      "https://a_b.example/",
      "android-app://com.example%20app/",
      `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.example/`,
    ]) {
      expect(readReferrer(value), value).toEqual({ referrer: value, referrerHost: null });
    }
  });

  it("puts an international host name in its ASCII form", () => {
    expect(readReferrer("https://bücher.example/").referrerHost).toBe("xn--bcher-kva.example");
  });

  it("cuts a long referrer to 1,024 characters (Q47)", () => {
    const long = `https://example.com/${"a".repeat(5000)}`;
    const r = readReferrer(long);
    expect(r.referrer).toBe(long.slice(0, REFERRER_MAX));
    expect(r.referrer).toHaveLength(1024);
    expect(r.referrerHost).toBe("example.com");
    const pair = `https://example.com/${"a".repeat(1003)}😀`;
    expect(readReferrer(pair).referrer).toHaveLength(1023);
  });

  it("has no referrer when the header is missing or blank", () => {
    expect(readReferrer(null)).toEqual({ referrer: null, referrerHost: null });
    expect(readReferrer("")).toEqual({ referrer: null, referrerHost: null });
    expect(readReferrer("  ")).toEqual({ referrer: null, referrerHost: null });
  });
});

describe("click input", () => {
  const person = {
    "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Safari/537.36`,
    Referer: "https://news.example/item",
    "CF-Connecting-IP": "203.0.113.7",
    "X-Forwarded-For": "198.51.100.1",
  };
  const IP_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip"];

  it("reads the click values and the country from Cloudflare, and no IP header", () => {
    const req = fakeRequest(person, { country: "DE" });
    expect(readClickInput(req)).toEqual({
      referrer: "https://news.example/item",
      referrerHost: "news.example",
      country: "DE",
      device: "desktop",
      browser: "Chrome",
      os: "Windows",
      isBot: false,
    });
    for (const name of IP_HEADERS) expect(req.read).not.toContain(name);
  });

  it("keeps only a country code from Cloudflare", () => {
    expect(readClickInput(fakeRequest(person, { country: "T1" })).country).toBe("T1");
    expect(readClickInput(fakeRequest(person)).country).toBeNull();
    expect(readClickInput(fakeRequest(person, { country: "Germany" })).country).toBeNull();
    expect(readClickInput(fakeRequest(person, { country: 49 })).country).toBeNull();
  });

  it("with UNIQUE_VISITORS off, the code never reads CF-Connecting-IP", () => {
    const req = fakeRequest(person);
    const input = readClickInput(req);
    expect(readVisitor(req, input, false)).toBeNull();
    expect(req.read.length).toBeGreaterThan(0);
    for (const name of IP_HEADERS) expect(req.read).not.toContain(name);
  });

  it("a bot click never reads CF-Connecting-IP", () => {
    const req = fakeRequest({ ...person, "User-Agent": "curl/8.7.1" });
    const input = readClickInput(req);
    expect(input.isBot).toBe(true);
    expect(readVisitor(req, input, true)).toBeNull();
    for (const name of IP_HEADERS) expect(req.read).not.toContain(name);
  });

  it("with UNIQUE_VISITORS on, a person's click reads CF-Connecting-IP and no other IP header", () => {
    const req = fakeRequest(person);
    const input = readClickInput(req);
    expect(readVisitor(req, input, true)).toEqual({
      ip: "203.0.113.7",
      userAgent: person["User-Agent"],
    });
    expect(req.read.filter((n) => IP_HEADERS.includes(n))).toEqual(["cf-connecting-ip"]);
  });

  it("gives no visitor when the header is missing or not an address", () => {
    for (const ip of [undefined, "", "not an ip", "1".repeat(46)]) {
      const headers: Record<string, string> = { "User-Agent": person["User-Agent"] };
      if (ip !== undefined) headers["CF-Connecting-IP"] = ip;
      const req = fakeRequest(headers);
      expect(readVisitor(req, readClickInput(req), true)).toBeNull();
    }
    const v6 = fakeRequest({ ...person, "CF-Connecting-IP": "2001:db8::1" });
    expect(readVisitor(v6, readClickInput(v6), true)?.ip).toBe("2001:db8::1");
  });

  it("works with a real Request", () => {
    const request = new Request("https://links.example.com/abc", { headers: person });
    expect(readClickInput(request).browser).toBe("Chrome");
  });
});

/* Task 3: recording clicks on the redirect path. */

const PRIMARY = "https://links.example.com";
const TWO = "https://two.example.net";
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const D = dayOf(NOW);
const IP = "203.0.113.7";
const PERSON = { "User-Agent": CHROME_UA, "CF-Connecting-IP": IP };

/** The hash of Q37, computed here with Web Crypto and nothing from src/. */
async function expectedHash(salt: Uint8Array<ArrayBuffer>, ip: string, ua: string, linkId: number) {
  const text = new TextEncoder();
  const secret = (env as AppEnv).ENCRYPTION_KEY ?? "";
  const hkdf = await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  const base = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: text.encode("clck:visitor-hash:v1"),
    },
    hkdf,
    256,
  );
  const hmacKey = (raw: ArrayBuffer) =>
    crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const daily = await crypto.subtle.sign("HMAC", await hmacKey(base), salt);
  const message = text.encode(`${ip}\u0000${ua}\u0000${linkId}`);
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(daily), message);
  return hex(new Uint8Array(mac).slice(0, 8));
}

async function seedUsage(row: {
  day: number;
  click_rows?: number;
  import_rows?: number;
  cron_rows?: number;
  api_rows?: number;
}): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO write_usage (day, click_rows, import_rows, cron_rows, api_rows) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(row.day, row.click_rows ?? 0, row.import_rows ?? 0, row.cron_rows ?? 0, row.api_rows ?? 0)
    .run();
}

describe("recording clicks", () => {
  let primaryId: number;
  let domainId: number;
  let linkA: number;
  let linkB: number;

  beforeEach(async () => {
    await resetDb();
    primaryId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    domainId = await seedDomain({ hostname: "two.example.net" });
    linkA = await seedLink(domainId, "a", "https://example.com/a");
    linkB = await seedLink(domainId, "b", "https://example.com/b");
  });

  afterEach(async () => {
    expect(await orphanRows()).toEqual([]);
  });

  it("records the values of a click, and no IP address or user agent", async () => {
    const source = fixedSource({ now: NOW });
    const recorder = isolate(source);
    const res = await openLink(`${TWO}/A?x=1`, {
      headers: { ...PERSON, Referer: "https://News.example/item?q=1" },
      cf: { country: "DE" },
      recorder,
    });
    expect(res.status).toBe(301);
    const clicks = await storedClicks();
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).toMatchObject({
      domain_id: domainId,
      day: D,
      link_id: linkA,
      id: source.ids[0],
      ts: NOW,
      referrer: "https://News.example/item?q=1",
      referrer_host: "news.example",
      country: "DE",
      device: "desktop",
      browser: "Chrome",
      os: "Windows",
      is_bot: 0,
    });
    expect(clicks[0]?.visitor_hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("makes the hash of Q37: HMAC with the daily key, 8 bytes", async () => {
    const source = fixedSource({ now: NOW, saltByte: 0x5a });
    await openLink(`${TWO}/a`, { headers: PERSON, recorder: isolate(source) });
    const [click] = await storedClicks();
    const salt = new Uint8Array(32).fill(0x5a);
    expect(click?.visitor_hash).toBe(await expectedHash(salt, IP, CHROME_UA, linkA));
    expect(await storedSalts()).toEqual([{ day: D, salt: hex(salt) }]);
  });

  it("uniques: same visitor, link, and day give the same hash; another link or day another", async () => {
    const source = fixedSource({ now: NOW, saltByte: 0x11 });
    const recorder = isolate(source);
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });
    source.time += 60_000;
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });
    source.time += 60_000;
    await openLink(`${TWO}/b`, { headers: PERSON, recorder });
    // The next day has a new random salt.
    source.time = NOW + DAY_MS;
    source.saltByte = 0x22;
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });

    const [first, second, other, nextDay] = await storedClicks();
    expect(first?.visitor_hash).toBeTruthy();
    expect(second?.visitor_hash).toBe(first?.visitor_hash);
    expect(other?.link_id).toBe(linkB);
    expect(other?.visitor_hash).not.toBe(first?.visitor_hash);
    expect(nextDay?.day).toBe(D + 1);
    expect(nextDay?.visitor_hash).toBeTruthy();
    expect(nextDay?.visitor_hash).not.toBe(first?.visitor_hash);
    // The first click of the new day deleted the older salt.
    expect(await storedSalts()).toEqual([{ day: D + 1, salt: "22".repeat(32) }]);
  });

  it("with UNIQUE_VISITORS off, stores no hash and makes no salt", async () => {
    const recorder = isolate(fixedSource({ now: NOW }));
    await openLink(`${TWO}/a`, { headers: PERSON, env: { UNIQUE_VISITORS: "off" }, recorder });
    const clicks = await storedClicks();
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.visitor_hash).toBeNull();
    expect(await storedSalts()).toEqual([]);
  });

  it("a bot click has no hash", async () => {
    const recorder = isolate(fixedSource({ now: NOW }));
    await openLink(`${TWO}/a`, {
      headers: { ...PERSON, "User-Agent": "curl/8.7.1" },
      recorder,
    });
    await openLink(`${TWO}/a`, {
      headers: { ...PERSON, "Sec-Purpose": "prefetch" },
      recorder,
    });
    const clicks = await storedClicks();
    expect(clicks.map((c) => [c.is_bot, c.visitor_hash])).toEqual([
      [1, null],
      [1, null],
    ]);
    expect(await storedSalts()).toEqual([]);
  });

  it("without ENCRYPTION_KEY, stores the click without a hash and makes no salt", async () => {
    const recorder = isolate(fixedSource({ now: NOW }));
    await openLink(`${TWO}/a`, { headers: PERSON, env: { ENCRYPTION_KEY: undefined }, recorder });
    const clicks = await storedClicks();
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.visitor_hash).toBeNull();
    expect(await storedSalts()).toEqual([]);
  });

  it("the day border: a late click of an older day cannot change the salt of the newer day", async () => {
    // Isolate A records a click on day D. Isolate B records a click on day D + 1.
    const a = isolate(fixedSource({ now: NOW, saltByte: 0x11 }));
    const b = isolate(fixedSource({ now: NOW + DAY_MS, saltByte: 0x22 }));
    await openLink(`${TWO}/a`, { headers: PERSON, recorder: a });
    await openLink(`${TWO}/a`, { headers: PERSON, recorder: b });
    const saltOfNextDay = [{ day: D + 1, salt: "22".repeat(32) }];
    expect(await storedSalts()).toEqual(saltOfNextDay);

    // A again, with an empty memory (a new isolate), and its clock still on day D.
    const lateA = isolate(fixedSource({ now: NOW + 1_000, saltByte: 0x33 }));
    await openLink(`${TWO}/a`, { headers: PERSON, recorder: lateA });
    expect(await storedSalts()).toEqual(saltOfNextDay);

    // A next click of D + 1, in another new isolate, gets the same key as B.
    const c = isolate(fixedSource({ now: NOW + DAY_MS + 5_000, saltByte: 0x44 }));
    await openLink(`${TWO}/a`, { headers: PERSON, recorder: c });
    expect(await storedSalts()).toEqual(saltOfNextDay);

    const [onD, late, onNextDay, nextAgain] = await storedClicks();
    expect(onD?.day).toBe(D);
    expect(onD?.visitor_hash).toBeTruthy();
    expect(late?.day).toBe(D);
    expect(late?.visitor_hash).toBeNull();
    expect(onNextDay?.day).toBe(D + 1);
    expect(onNextDay?.visitor_hash).toBeTruthy();
    expect(nextAgain?.visitor_hash).toBe(onNextDay?.visitor_hash);
  });

  it("the day border: an isolate that has the newer key gives a late click of an older day no hash", async () => {
    const source = fixedSource({ now: NOW + DAY_MS, saltByte: 0x22 });
    const recorder = isolate(source);
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });
    // A late request of day D in the same isolate: its salt is gone, so no hash.
    source.time = NOW + 2_000;
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });
    // Back on day D + 1: the key in memory is still used.
    source.time = NOW + DAY_MS + 3_000;
    await openLink(`${TWO}/a`, { headers: PERSON, recorder });

    const [late, onNextDay, nextAgain] = await storedClicks();
    expect(late?.day).toBe(D);
    expect(late?.visitor_hash).toBeNull();
    expect(onNextDay?.visitor_hash).toBeTruthy();
    expect(nextAgain?.visitor_hash).toBe(onNextDay?.visitor_hash);
    expect(await storedSalts()).toEqual([{ day: D + 1, salt: "22".repeat(32) }]);
  });

  it("a valid admin session on the primary domain means no click; a forged cookie does not", async () => {
    await seedLink(primaryId, "p", "https://example.com/p");
    const user = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'owner', ?) RETURNING id",
    )
      .bind("owner@example.com", "user-handle-1", Date.now())
      .first<{ id: number }>();
    const { setCookie } = await createSession(env as AppEnv, user?.id ?? 0, null);
    const cookie = setCookie.split(";")[0] as string;
    const recorder = isolate(fixedSource({ now: Date.now() }));

    const signedIn = await openLink(`${PRIMARY}/p`, {
      headers: { ...PERSON, Cookie: `theme=dark; ${cookie}` },
      recorder,
    });
    expect(signedIn.status).toBe(301);
    expect(await storedClicks()).toEqual([]);

    const value = cookie.slice(cookie.indexOf("=") + 1);
    const forged = [
      "__Host-clck_session=forged",
      // Change the last two characters, also when they already are "xx".
      `__Host-clck_session=${value.slice(0, -2)}${value.endsWith("xx") ? "yy" : "xx"}`,
      `__Host-clck_session=other.${value.split(".")[1]}`,
    ];
    for (const c of forged) {
      await openLink(`${PRIMARY}/p`, { headers: { ...PERSON, Cookie: c }, recorder });
    }
    expect(await storedClicks()).toHaveLength(forged.length);
  });

  it("record() resolves, and never throws, when D1 fails", async () => {
    const refuse = () => {
      throw new Error("D1_ERROR: Exceeded maximum daily row writes: SQLITE_ERROR");
    };
    const db = wrapDb(env.DB, { beforeRun: refuse, beforeBatch: refuse });
    const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
    const request = new Request(`${TWO}/a`, {
      headers: { ...PERSON, Cookie: "__Host-clck_session=forged.value" },
    });
    await expect(
      recorder.record(request, { ...env, DB: db } as AppEnv, {
        domainId,
        linkId: linkA,
        limited: false,
        variant: null,
      }),
    ).resolves.toBeUndefined();
    expect(await storedClicks()).toEqual([]);
  });

  it("HEAD records nothing, and a deleted or unknown slug records nothing", async () => {
    await seedLink(domainId, "gone", "https://example.com/gone", { deleted_at: Date.now() });
    const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
    const head = await openLink(`${TWO}/a`, { method: "HEAD", headers: PERSON, recorder });
    expect(head.status).toBe(301);
    expect((await openLink(`${TWO}/gone`, { headers: PERSON, recorder })).status).toBe(404);
    expect((await openLink(`${TWO}/never`, { headers: PERSON, recorder })).status).toBe(404);
    expect(await storedClicks()).toEqual([]);
    expect(await storedSalts()).toEqual([]);
    expect(await writeUsage(D)).toBeNull();
  });

  describe("limits (write budget, Q38)", () => {
    it("MAX_CLICKS_PER_DAY: at the limit no row is written and clicks_stopped is 1", async () => {
      await seedUsage({ day: D, click_rows: 3 });
      const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
      for (let i = 0; i < 2; i++) {
        const res = await openLink(`${TWO}/a`, {
          headers: PERSON,
          env: { MAX_CLICKS_PER_DAY: "3" },
          recorder,
        });
        expect(res.status).toBe(301);
      }
      expect(await storedClicks()).toEqual([]);
      // A click that was not written adds nothing to click_rows.
      expect(await writeUsage(D)).toMatchObject({ click_rows: 3, clicks_stopped: 1 });
    });

    it("MAX_CLICKS_PER_DAY: under the limit the click is written", async () => {
      await seedUsage({ day: D, click_rows: 2 });
      await seedUsage({ day: D - 1, click_rows: 100 });
      const recorder = isolate(fixedSource({ now: NOW }));
      await openLink(`${TWO}/a`, { headers: PERSON, env: { MAX_CLICKS_PER_DAY: "3" }, recorder });
      expect(await storedClicks()).toHaveLength(1);
      expect(await writeUsage(D)).toMatchObject({ click_rows: 2, clicks_stopped: 0 });
    });

    it("D1_WRITE_BUDGET: the reserve of 5,000 and the other writers count", async () => {
      // The rows of the API writers (Q79) count as much as the import's.
      await seedUsage({ day: D, import_rows: 500, api_rows: 500 });
      const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
      const limited = { D1_WRITE_BUDGET: "6000", MAX_CLICKS_PER_DAY: "7500" };
      await openLink(`${TWO}/a`, { headers: PERSON, env: limited, recorder });
      expect(await storedClicks()).toEqual([]);
      expect(await writeUsage(D)).toMatchObject({ click_rows: 0, clicks_stopped: 1 });

      // One row under: the click is written.
      await env.DB.prepare(
        "UPDATE write_usage SET import_rows = 300, cron_rows = 399, api_rows = 300, clicks_stopped = 0 WHERE day = ?",
      )
        .bind(D)
        .run();
      await openLink(`${TWO}/a`, { headers: PERSON, env: limited, recorder });
      expect(await storedClicks()).toHaveLength(1);
    });

    it("a budget at or under the reserve records no click, also on a day with no usage row (R3)", async () => {
      // 1,000 is under the reserve. 5,010 leaves 10 rows: less than the 11 of one click.
      for (const budget of ["1000", "5000", "5010"]) {
        await env.DB.prepare("DELETE FROM write_usage").run();
        const recorder = isolate(fixedSource({ now: NOW, sample: "never" }));
        for (let i = 0; i < 3; i++) {
          const res = await openLink(`${TWO}/a`, {
            headers: PERSON,
            env: { D1_WRITE_BUDGET: budget },
            recorder,
          });
          expect(res.status).toBe(301);
        }
        expect(await storedClicks()).toEqual([]);
        // The admin shows that clicks are stopped, and no click was counted.
        expect(await writeUsage(D)).toMatchObject({ click_rows: 0, clicks_stopped: 1 });
      }
      // A sampled click adds nothing either.
      const sampled = isolate(fixedSource({ now: NOW, sample: "always" }));
      await openLink(`${TWO}/a`, {
        headers: PERSON,
        env: { D1_WRITE_BUDGET: "1000" },
        recorder: sampled,
      });
      expect(await storedClicks()).toEqual([]);
      expect(await writeUsage(D)).toMatchObject({ click_rows: 0, clicks_stopped: 1 });
    });

    it("a low budget caps the clicks of a day, so the day can always be rolled up (R2)", async () => {
      // 1,100 rows after the reserve pay for 100 clicks at 11 rows each. MAX_CLICKS_PER_DAY
      // allows 7,500, and the budget alone would allow 1,100 clicks.
      const vars = { D1_WRITE_BUDGET: String(5_000 + 1_100), MAX_CLICKS_PER_DAY: "7500" };
      const recorder = isolate(fixedSource({ now: NOW, sample: "counter" }));
      for (let i = 0; i < 130; i++) {
        await openLink(`${TWO}/a`, { headers: PERSON, env: vars, recorder });
      }
      // click_rows moves in steps of 16: it passes 100 at the 112th click.
      expect(await storedClicks()).toHaveLength(112);
      expect(await writeUsage(D)).toMatchObject({ click_rows: 112, clicks_stopped: 1 });
    });

    it("0 means no limit", async () => {
      await seedUsage({ day: D, click_rows: 1e6, import_rows: 1e6, cron_rows: 1e6 });
      const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
      const none = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
      await openLink(`${TWO}/a`, { headers: PERSON, env: none, recorder });
      expect(await storedClicks()).toHaveLength(1);
      expect(await writeUsage(D)).toMatchObject({ click_rows: 1e6 + 16, clicks_stopped: 0 });
    });

    it("a click on a limited link adds 2 x 16 to click_rows when it is sampled (Q110)", async () => {
      const limited = await seedLink(domainId, "lim", "https://example.com/lim", {
        max_clicks: 10,
      });
      const recorder = isolate(fixedSource({ now: NOW, sample: "always" }));
      await openLink(`${TWO}/lim`, { headers: PERSON, recorder });
      expect(await writeUsage(D)).toMatchObject({ click_rows: 32 });
      // A click on a link without a limit keeps the weight 1.
      await openLink(`${TWO}/a`, { headers: PERSON, recorder });
      expect(await writeUsage(D)).toMatchObject({ click_rows: 48 });
      const counted = await env.DB.prepare("SELECT counted_clicks FROM links WHERE id = ?")
        .bind(limited)
        .first<number>("counted_clicks");
      expect(counted).toBe(1);
      expect(await storedClicks()).toHaveLength(2);
    });

    it("the counter writes 1 row, and none at the limit, without a limit, for a deleted link, or when clicks are stopped", async () => {
      const lim = await seedLink(domainId, "lim", "https://example.com/lim", { max_clicks: 2 });
      const free = await seedLink(domainId, "free", "https://example.com/free");
      const gone = await seedLink(domainId, "gone", "https://example.com/gone", {
        max_clicks: 2,
        deleted_at: NOW,
      });
      const limits = clickLimits({ d1WriteBudget: 90_000, maxClicksPerDay: 3 });
      const count = (id: number, l: ClickLimits = limits, on = domainId) =>
        countClickStatement(env.DB, on, id, D, l).run();
      const one = await count(lim);
      expect([one.meta.changes, one.meta.rows_written]).toEqual([1, 1]);
      // The rows read: the link, and the usage row of the stop test (measured: 2).
      expect(one.meta.rows_read).toBeLessThanOrEqual(2);
      for (const result of [
        await count(free),
        await count(gone),
        await count(lim, limits, primaryId),
      ]) {
        expect([result.meta.changes, result.meta.rows_written]).toEqual([0, 0]);
      }
      await count(lim);
      const atLimit = await count(lim);
      expect([atLimit.meta.changes, atLimit.meta.rows_written]).toEqual([0, 0]);
      await env.DB.prepare("UPDATE links SET max_clicks = 10 WHERE id = ?").bind(lim).run();
      await seedUsage({ day: D, click_rows: 3 });
      const stopped = await count(lim);
      expect([stopped.meta.changes, stopped.meta.rows_written]).toEqual([0, 0]);
      const off = await count(lim, clickLimits({ d1WriteBudget: 5_010, maxClicksPerDay: 7_500 }));
      expect(off.meta.changes).toBe(0);
    });

    it("the stop test of the redirect (clicksStopped) and of the click statements (SQL) agree", async () => {
      const cases: [ClickLimits, { click_rows: number; import_rows: number } | null][] = [];
      const limitsList = [
        clickLimits({ d1WriteBudget: 90_000, maxClicksPerDay: 7_500 }),
        clickLimits({ d1WriteBudget: 90_000, maxClicksPerDay: 0 }),
        clickLimits({ d1WriteBudget: 0, maxClicksPerDay: 100 }),
        clickLimits({ d1WriteBudget: 0, maxClicksPerDay: 0 }),
        clickLimits({ d1WriteBudget: 5_010, maxClicksPerDay: 7_500 }),
        clickLimits({ d1WriteBudget: 6_000, maxClicksPerDay: 50 }),
      ];
      for (const limits of limitsList) {
        cases.push([limits, null]);
        for (const click_rows of [0, 49, 50, 99, 100, 7_499, 7_500, 7_727, 8_000]) {
          for (const import_rows of [0, 900, 950, 990, 1_000, 84_999 - click_rows, 85_000]) {
            cases.push([limits, { click_rows, import_rows: Math.max(0, import_rows) }]);
          }
        }
      }
      const sql = `SELECT ${clicksGoOnSql({ day: 1, maxClicks: 2, budget: 3, reserve: 4, off: 5 })} AS go`;
      for (const [limits, row] of cases) {
        await env.DB.prepare("DELETE FROM write_usage").run();
        let usage: DayUsage | null = null;
        if (row) {
          await seedUsage({ day: D, ...row });
          usage = {
            clickRows: row.click_rows,
            usedRows: row.click_rows + row.import_rows,
            marked: false,
          };
        }
        const go = await env.DB.prepare(sql)
          .bind(D, limits.maxClicks, limits.budget, limits.reserve, limits.off ? 1 : 0)
          .first<number>("go");
        expect(go === 0, JSON.stringify({ limits, row })).toBe(clicksStopped(limits, usage));
      }
    });

    it("exactly every 16th click of the fixed source adds 16 to click_rows", async () => {
      const source = fixedSource({ now: NOW, sample: "counter" });
      const recorder = isolate(source);
      const seen: number[] = [];
      for (let i = 1; i <= 33; i++) {
        await openLink(`${TWO}/a`, { headers: PERSON, recorder });
        seen.push((await writeUsage(D))?.click_rows ?? 0);
      }
      expect(source.samples).toBe(33);
      expect(seen).toEqual(Array.from({ length: 33 }, (_, i) => Math.floor((i + 1) / 16) * 16));
      expect(await storedClicks()).toHaveLength(33);
    });
  });
});
