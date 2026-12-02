/**
 * Values of people that must never reach a webhook (docs/plan-phase-3.md, Task 9, privacy):
 * IP addresses in every header that can hold one, user agents, referrers, cookies, a country,
 * and a private note. Made by hand from documentation ranges (RFC 5737, RFC 3849), no real
 * data. test/worker/webhook-privacy.test.ts sends requests with them and reads every outbox
 * row and every webhook request for them.
 */

export interface VisitorRequest {
  headers: Record<string, string>;
  /** `request.cf.country`. */
  country: string;
}

export const VISITOR_IPS = [
  "203.0.113.195",
  "198.51.100.23",
  "192.0.2.150",
  "192.0.2.44",
  "203.0.113.7",
  "198.51.100.254",
  "2001:db8:85a3::8a2e:370:7334",
  "2001:db8::beef:1",
  "2001:db8:1234:5678:9abc:def0:1234:5678",
] as const;

export const VISITOR_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Privacy/1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1 Privacy/2",
  "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0 Privacy/3",
  "curl/8.11.1-privacy-4",
  "EmDash-Publisher/2.3 (+https://emdash.example.com/bot) Privacy/5",
] as const;

export const VISITOR_REFERRERS = [
  "https://social.example.net/@someone/113377?ref=privacy-referrer-1",
  "https://203.0.113.80/private/page?privacy-referrer-2",
  "android-app://com.example.reader/privacy-referrer-3",
] as const;

export const VISITOR_COOKIES = [
  "visitor_id=privacy-cookie-a1b2c3",
  "prefs=privacy-cookie-d4e5",
] as const;

export const PRIVATE_NOTE = "privacy-note: call Dana at 555-0100 before launch";

export const VISITOR_COUNTRY = "IS";

/** The request headers of visitor `i`: every IP header, a user agent, a referrer, a cookie. */
export function visitor(i: number): VisitorRequest {
  const ip = (k: number) => VISITOR_IPS[(i + k) % VISITOR_IPS.length] as string;
  return {
    headers: {
      "CF-Connecting-IP": ip(0),
      "CF-Connecting-IPv6": ip(6),
      "X-Forwarded-For": `${ip(1)}, ${ip(2)}`,
      "X-Real-IP": ip(3),
      "True-Client-IP": ip(4),
      "X-Client-IP": ip(5),
      Forwarded: `for=${ip(1)};proto=https`,
      "User-Agent": VISITOR_AGENTS[i % VISITOR_AGENTS.length] as string,
      Referer: VISITOR_REFERRERS[i % VISITOR_REFERRERS.length] as string,
      Cookie: VISITOR_COOKIES[i % VISITOR_COOKIES.length] as string,
    },
    country: VISITOR_COUNTRY,
  };
}

/** Every value that must not be in a webhook row or request, as text. */
export const FORBIDDEN_VALUES: string[] = [
  ...VISITOR_IPS,
  ...VISITOR_AGENTS,
  ...VISITOR_REFERRERS,
  ...VISITOR_COOKIES,
  ...VISITOR_COOKIES.map((c) => c.split("=")[1] as string),
  "privacy-referrer",
  "privacy-cookie",
  PRIVATE_NOTE,
  "privacy-note",
  "Privacy/",
];
