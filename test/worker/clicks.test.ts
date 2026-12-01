import { describe, expect, it } from "vitest";
import { uaSummary } from "../../src/auth/ua-summary";
import { isBotClick } from "../../src/clicks/bot";
import { type ClickRequest, readClickInput, readVisitor } from "../../src/clicks/input";
import { REFERRER_MAX, readReferrer } from "../../src/clicks/referrer";
import { parseUserAgent, type UaInfo } from "../../src/clicks/ua";

/**
 * The click values of Task 2. These run in the Workers runtime, so they also show that
 * `isbot` loads and runs there.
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
