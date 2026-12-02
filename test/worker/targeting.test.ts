import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf } from "../../shared/day";
import { checkTargeting, pickVariant, SPLIT_BUCKETS } from "../../shared/targeting";
import { handleRequest } from "../../src/app";
import { splitKey } from "../../src/auth/crypto";
import { grantCookie } from "../../src/auth/link-password";
import { hashPassword } from "../../src/auth/password";
import { CLICK_USAGE_SAMPLE, RULE_CLICK_WEIGHT } from "../../src/budget";
import { bucketOf, splitBucket, splitRuntime, visitorBucket } from "../../src/clicks/split";
import type { AppEnv } from "../../src/env";
import {
  CHROME_UA,
  type FixedSource,
  fixedSource,
  isolate,
  openLink,
  storedClicks,
  storedSalts,
  writeUsage,
} from "./helpers/clicks";
import { orphanRows, resetDb, seedDomain, seedLink } from "./helpers/db";
import { readMeter } from "./helpers/reports";

/**
 * Targeting and the A/B split on the redirect path (docs/plan-phase-4.md, section 3, step 4,
 * "A/B split", Task 5, Q108 to Q110): rules by country and device, the bucket of a visitor,
 * the variant of the click, and how targeting works with the other link rules.
 */

const HOST = "https://two.example.net";
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const D = dayOf(NOW);
const DEST = "https://example.com/own";
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const PERSON = { "User-Agent": CHROME_UA };

let domainId: number;

/** The JSON of a targeting value that passes `checkTargeting()`. */
function targeting(value: unknown): string {
  const r = checkTargeting(value);
  if (!r.ok || r.json === null) throw new Error(`bad targeting: ${JSON.stringify(r)}`);
  return r.json;
}

const RULES = targeting({
  rules: [
    { id: "both", countries: ["FR"], devices: ["mobile"], destination: "https://example.com/fr-m" },
    { id: "de", countries: ["DE", "AT"], destination: "https://example.com/de" },
    { id: "mob", devices: ["mobile"], destination: "https://example.com/mobile" },
  ],
});

const SPLIT = targeting({
  rules: [{ id: "de", countries: ["DE"], destination: "https://example.com/de" }],
  split: [
    { id: "a", weight: 50, destination: null },
    { id: "b", weight: 50, destination: "https://example.com/b" },
  ],
});

interface OpenOptions {
  headers?: Record<string, string>;
  country?: string;
  env?: Record<string, unknown>;
  source?: FixedSource;
  method?: string;
}

/** Opens a short link at a fixed time and waits for its click write. */
function open(path: string, o: OpenOptions = {}): Promise<Response> {
  return openLink(`${HOST}${path}`, {
    method: o.method ?? "GET",
    headers: o.headers ?? PERSON,
    ...(o.country ? { cf: { country: o.country } } : {}),
    env: o.env ?? {},
    recorder: isolate(o.source ?? fixedSource({ now: NOW })),
  });
}

/** A visitor with an address, for UNIQUE_VISITORS=on. */
const visitor = (ip: string, ua = CHROME_UA) => ({ "User-Agent": ua, "CF-Connecting-IP": ip });

/** A salt of a day, as the lookup reads it (`hex(salt)`, review S6). */
const SALT = "A1".repeat(32);

/** Stores a salt for `day`, as the first click of that day does. */
function seedSalt(day: number, hex = SALT) {
  return env.DB.prepare("INSERT INTO salts (day, salt) VALUES (?, unhex(?))").bind(day, hex).run();
}

beforeEach(async () => {
  await resetDb();
  await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  domainId = await seedDomain({ hostname: "two.example.net" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  expect(await orphanRows()).toEqual([]);
});

describe("targeting rules (Q108)", () => {
  beforeEach(async () => {
    await seedLink(domainId, "t", DEST, { targeting: RULES });
  });

  it("a rule by country, by device, and by both; else the link's own destination", async () => {
    const cases: [string, Record<string, string>, string | undefined, string, string | null][] = [
      ["by country", PERSON, "DE", "https://example.com/de", "r:de"],
      ["by another country of the rule", PERSON, "AT", "https://example.com/de", "r:de"],
      ["by device", { "User-Agent": IPHONE_UA }, "US", "https://example.com/mobile", "r:mob"],
      ["by both", { "User-Agent": IPHONE_UA }, "FR", "https://example.com/fr-m", "r:both"],
      ["the country of both without its device", PERSON, "FR", DEST, null],
      ["no rule matches", PERSON, "US", DEST, null],
      ["no country matches no country rule", PERSON, undefined, DEST, null],
      [
        "the device from the client hints",
        { "User-Agent": CHROME_UA, "Sec-CH-UA-Mobile": "?1" },
        "US",
        "https://example.com/mobile",
        "r:mob",
      ],
    ];
    for (const [name, headers, country, location, variant] of cases) {
      await resetClicks();
      const res = await open("/t", { headers, ...(country ? { country } : {}) });
      expect(res.status, name).toBe(301);
      expect(res.headers.get("Location"), name).toBe(location);
      const [click] = await storedClicks();
      expect(click?.variant, name).toBe(variant);
    }
  });

  it("the first rule that matches wins, and the rules keep path passthrough, the query, and the UTM values", async () => {
    await seedLink(domainId, "p", DEST, {
      targeting: RULES,
      path_passthrough: 1,
      utm_source: "news",
    });
    // DE on a phone matches "de" and "mob": "de" comes first.
    const res = await open("/p/a/b?x=1", { headers: { "User-Agent": IPHONE_UA }, country: "DE" });
    expect(res.headers.get("Location")).toBe("https://example.com/de/a/b?x=1&utm_source=news");
    expect((await storedClicks())[0]?.variant).toBe("r:de");
  });

  it("reads no IP header for a rule, and none at all with UNIQUE_VISITORS off", async () => {
    for (const unique of ["on", "off"]) {
      await resetClicks();
      const read = await headersRead("/t", unique, { country: "DE" });
      // The click reads the address for the uniques hash with UNIQUE_VISITORS on, never for
      // a rule.
      expect(read).toEqual(unique === "on" ? ["cf-connecting-ip"] : []);
    }
  });
});

describe("the A/B split (Q109)", () => {
  beforeEach(async () => {
    await seedLink(domainId, "ab", DEST, { targeting: SPLIT });
    // Today's salt, as the first click of the day makes it (review S6).
    await seedSalt(D);
  });

  it("without today's salt, the bucket is random and no address is read for it (review S6)", async () => {
    await env.DB.prepare("DELETE FROM salts").run();
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    for (const [bucket, location] of [
      [0, DEST],
      [SPLIT_BUCKETS - 1, "https://example.com/b"],
    ] as const) {
      await env.DB.prepare("DELETE FROM salts").run();
      const source = fixedSource({ now: NOW, bucket });
      const res = await open("/ab", { headers: visitor("198.51.100.9"), source });
      expect(res.headers.get("Location")).toBe(location);
      expect(source.buckets).toBe(1);
    }
    expect(spy).not.toHaveBeenCalled();
    // The click of a person made today's salt: the next request uses the visitor's bucket.
    expect(await storedSalts()).toHaveLength(1);
    const source = fixedSource({ now: NOW });
    await open("/ab", { headers: visitor("198.51.100.9"), source });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(source.buckets).toBe(0);
  });

  it("the bucket of a visitor comes from today's salt (review S6)", async () => {
    const key = await splitKey(env as AppEnv);
    const ip = "198.51.100.77";
    const expected = await visitorBucket(
      key,
      D,
      SALT,
      { ip, userAgent: CHROME_UA },
      await linkIdOf("ab"),
    );
    const res = await open("/ab", { headers: visitor(ip) });
    expect(res.headers.get("Location")).toBe(expected < 5_000 ? DEST : "https://example.com/b");
  });

  it("with UNIQUE_VISITORS on, a visitor keeps one variant on every request of a UTC day", async () => {
    const seen = new Map<string, Set<string | null>>();
    for (let v = 0; v < 12; v++) {
      for (const at of [NOW, NOW - 3_600_000, NOW + 3_600_000]) {
        const res = await open("/ab", {
          headers: visitor(`198.51.100.${v + 1}`),
          source: fixedSource({ now: at, bucket: v % 2 === 0 ? 0 : SPLIT_BUCKETS - 1 }),
        });
        const set = seen.get(String(v)) ?? new Set();
        set.add(res.headers.get("Location"));
        seen.set(String(v), set);
      }
    }
    // The random source is not used: each visitor has one place, whatever the source says.
    for (const [, places] of seen) expect(places.size).toBe(1);
    // And the 12 visitors do not all get the same variant.
    const all = new Set([...seen.values()].map((s) => [...s][0]));
    expect(all.size).toBe(2);
    const clicks = await storedClicks();
    expect(clicks).toHaveLength(36);
    for (const c of clicks) expect(["s:a", "s:b"]).toContain(c.variant);
  });

  it("the variant of a click matches the redirect", async () => {
    for (let v = 0; v < 6; v++) {
      await resetClicks();
      const res = await open("/ab", { headers: visitor(`203.0.113.${v + 7}`) });
      const variant = (await storedClicks())[0]?.variant;
      expect(variant).toBe(res.headers.get("Location") === DEST ? "s:a" : "s:b");
    }
  });

  it("a rule wins over the split, and no bucket is made for it", async () => {
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    const source = fixedSource({ now: NOW });
    const res = await open("/ab", { headers: visitor("198.51.100.9"), country: "DE", source });
    expect(res.headers.get("Location")).toBe("https://example.com/de");
    expect(spy).not.toHaveBeenCalled();
    expect(source.buckets).toBe(0);
  });

  it("with UNIQUE_VISITORS off, readVisitor() is not called and the random source picks the variant", async () => {
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    for (const [bucket, location, variant] of [
      [0, DEST, "s:a"],
      [4_999, DEST, "s:a"],
      [5_000, "https://example.com/b", "s:b"],
      [9_999, "https://example.com/b", "s:b"],
    ] as const) {
      await resetClicks();
      const source = fixedSource({ now: NOW, bucket });
      const res = await open("/ab", {
        headers: visitor("198.51.100.9"),
        env: { UNIQUE_VISITORS: "off" },
        source,
      });
      expect(res.headers.get("Location")).toBe(location);
      expect(source.buckets).toBe(1);
      expect((await storedClicks())[0]?.variant).toBe(variant);
    }
    expect(spy).not.toHaveBeenCalled();
    // The whole path reads no IP header.
    expect(await headersRead("/ab", "off")).toEqual([]);
  });

  it("a bot and a request without an address get a random bucket, and no address is read", async () => {
    for (const [headers, name] of [
      [{ "User-Agent": "curl/8.7.1", "CF-Connecting-IP": "198.51.100.9" }, "a bot"],
      [{ "User-Agent": CHROME_UA }, "no address"],
      [{ "User-Agent": CHROME_UA, "CF-Connecting-IP": "not an address" }, "a bad address"],
    ] as const) {
      for (const [bucket, location] of [
        [0, DEST],
        [SPLIT_BUCKETS - 1, "https://example.com/b"],
      ] as const) {
        const source = fixedSource({ now: NOW, bucket });
        const res = await open("/ab", { headers, source });
        expect(res.headers.get("Location"), name).toBe(location);
        expect(source.buckets, name).toBe(1);
      }
    }
    // A bot click keeps its variant, and no breakdown counts it.
    const bots = (await storedClicks()).filter((c) => c.is_bot === 1);
    expect(bots.map((c) => c.variant)).toEqual(["s:a", "s:b"]);
    expect(await headersRead("/ab", "on", { userAgent: "curl/8.7.1" })).toEqual([]);
  });

  it("with UNIQUE_VISITORS on, a person's request reads CF-Connecting-IP and no other IP header", async () => {
    // One read for the bucket before the response, one for the uniques hash of the click.
    expect(await headersRead("/ab", "on")).toEqual(["cf-connecting-ip", "cf-connecting-ip"]);
  });

  it("the click row has the variant and no other new value", async () => {
    await seedLink(domainId, "plain", DEST);
    await open("/plain", { headers: visitor("198.51.100.9"), country: "US" });
    await open("/ab", { headers: visitor("198.51.100.9"), country: "US" });
    const [plain, split] = await storedClicks();
    expect(plain?.variant).toBeNull();
    expect(["s:a", "s:b"]).toContain(split?.variant);
    const strip = (c: Record<string, unknown> | undefined) => {
      const { id: _id, link_id: _l, ts: _t, visitor_hash: _h, variant: _v, ...rest } = c ?? {};
      return rest;
    };
    expect(strip(split as never)).toEqual(strip(plain as never));
    expect(split?.visitor_hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("needs one query, and reads 3 rows (with today's salt), for a split link with 16 KB of targeting", async () => {
    await seedLink(domainId, "big", DEST, { targeting: bigSplit() });
    const rows = async (vars: Record<string, string> = {}) => {
      const meter = readMeter();
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`${HOST}/big`, { headers: visitor("198.51.100.9") }),
        { ...env, ...vars, DB: meter.db } as AppEnv,
        ctx,
        { now: () => NOW, randomBucket: () => 0, record: async () => {} },
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(301);
      expect(meter.log).toHaveLength(1);
      expect(meter.log[0]?.sql).toMatch(/^SELECT d\.id AS d_id/);
      return meter.rowsRead;
    };
    // The domain, the link, and the salt of the day (review S6), in the one lookup.
    expect(await rows()).toBe(3);
    // With UNIQUE_VISITORS=off, the salt is not read.
    expect(await rows({ UNIQUE_VISITORS: "off" })).toBe(2);
  });
});

describe("the bucket (src/clicks/split.ts)", () => {
  let key: CryptoKey;
  beforeAll(async () => {
    key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(7),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  });

  const made = (i: number) => ({
    ip: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`,
    userAgent: `${CHROME_UA} ${i % 7}`,
  });

  it("10,000 made-up visitors take shares within 2 points of the weights", async () => {
    for (const weights of [
      [50, 50],
      [70, 30],
      [1, 1, 2],
      [10, 20, 30, 40],
    ]) {
      const split = weights.map((weight, i) => ({ id: `v${i}`, weight, destination: null }));
      const sum = weights.reduce((a, b) => a + b, 0);
      const counts = new Map<string, number>();
      for (let i = 0; i < 10_000; i++) {
        const bucket = await visitorBucket(key, D, SALT, made(i), 42);
        expect(bucket).toBeGreaterThanOrEqual(0);
        expect(bucket).toBeLessThan(SPLIT_BUCKETS);
        const id = pickVariant(split, bucket)?.id as string;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      weights.forEach((w, i) => {
        const share = ((counts.get(`v${i}`) ?? 0) / 10_000) * 100;
        expect(Math.abs(share - (w / sum) * 100), `${weights} v${i}`).toBeLessThanOrEqual(2);
      });
    }
  });

  it("a visitor keeps the bucket for one UTC day; the next day is a new draw", async () => {
    const split = [
      { id: "a", weight: 1, destination: null },
      { id: "b", weight: 1, destination: null },
    ];
    let same = 0;
    for (let i = 0; i < 1_000; i++) {
      const today = await visitorBucket(key, D, SALT, made(i), 42);
      expect(await visitorBucket(key, D, SALT, made(i), 42)).toBe(today);
      const tomorrow = await visitorBucket(key, D + 1, SALT, made(i), 42);
      if (pickVariant(split, today)?.id === pickVariant(split, tomorrow)?.id) same += 1;
    }
    // About half agree, as two draws of a coin: the variants of two days cannot join them.
    expect(same).toBeGreaterThan(430);
    expect(same).toBeLessThan(570);
  });

  it("a new salt is a new draw: the variants of two salts cannot join a visitor (review S6)", async () => {
    const split = [
      { id: "a", weight: 1, destination: null },
      { id: "b", weight: 1, destination: null },
    ];
    let same = 0;
    for (let i = 0; i < 1_000; i++) {
      const one = await visitorBucket(key, D, SALT, made(i), 42);
      const other = await visitorBucket(key, D, "B2".repeat(32), made(i), 42);
      if (pickVariant(split, one)?.id === pickVariant(split, other)?.id) same += 1;
    }
    // About half agree, as two draws of a coin: without the salt of that day, which is deleted
    // the next day, a stored variant says nothing about an address.
    expect(same).toBeGreaterThan(430);
    expect(same).toBeLessThan(570);
  });

  it("depends on the link, the address, and the user agent", async () => {
    const differs = async (f: (i: number) => Promise<number>) => {
      let n = 0;
      for (let i = 0; i < 200; i++) {
        if ((await visitorBucket(key, D, SALT, made(i), 42)) !== (await f(i))) n += 1;
      }
      return n;
    };
    expect(await differs((i) => visitorBucket(key, D, SALT, made(i), 43))).toBeGreaterThan(190);
    expect(
      await differs((i) => visitorBucket(key, D, SALT, { ...made(i), ip: `${made(i).ip}0` }, 42)),
    ).toBeGreaterThan(190);
    expect(
      await differs((i) => visitorBucket(key, D, SALT, { ...made(i), userAgent: "x" }, 42)),
    ).toBeGreaterThan(190);
  });

  it("maps 32 bits to the buckets at the edges", () => {
    expect(bucketOf(0)).toBe(0);
    expect(bucketOf(2 ** 32 - 1)).toBe(SPLIT_BUCKETS - 1);
    expect(bucketOf(2 ** 31)).toBe(SPLIT_BUCKETS / 2);
  });

  it("splitBucket() uses a key from ENCRYPTION_KEY, and a random bucket without it", async () => {
    const request = new Request(`${HOST}/ab`, { headers: visitor("198.51.100.9") });
    const input = { linkId: 42, day: D, salt: SALT, uniqueVisitors: true, random: () => 1234 };
    const a = await splitBucket(env as AppEnv, request, input);
    expect(await splitBucket(env as AppEnv, request, input)).toBe(a);
    // A new ENCRYPTION_KEY gives every visitor a new bucket: over 50 visitors, most change.
    let changed = 0;
    for (let i = 0; i < 50; i++) {
      const r = new Request(`${HOST}/ab`, { headers: visitor(`198.51.100.${i + 1}`) });
      const before = await splitBucket(env as AppEnv, r, input);
      const after = await splitBucket(
        { ...env, ENCRYPTION_KEY: "another-encryption-key-0123456789" } as AppEnv,
        r,
        input,
      );
      if (before !== after) changed += 1;
    }
    expect(changed).toBeGreaterThan(45);
    // No key: the random bucket, and no error.
    const noKey = { ...env, ENCRYPTION_KEY: "" } as AppEnv;
    expect(await splitBucket(noKey, request, input)).toBe(1234);
    // No salt of today yet (review S6): the random bucket, and no address is read.
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    expect(await splitBucket(env as AppEnv, request, { ...input, salt: null })).toBe(1234);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("targeting with the other link rules", () => {
  it("expiry, a click limit at its end, HEAD and bots on a limited link: not found, and no bucket", async () => {
    await seedLink(domainId, "old", DEST, { targeting: SPLIT, expires_at: NOW - 1 });
    await seedLink(domainId, "full", DEST, { targeting: SPLIT, max_clicks: 1, counted_clicks: 1 });
    await seedLink(domainId, "lim", DEST, { targeting: SPLIT, max_clicks: 100 });
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    for (const [path, o] of [
      ["/old", {}],
      ["/full", {}],
      ["/lim", { method: "HEAD" }],
      ["/lim", { headers: { "User-Agent": "curl/8.7.1" } }],
    ] as const) {
      const source = fixedSource({ now: NOW });
      const res = await open(path, { ...o, source });
      expect(res.status, path).toBe(404);
      expect(source.buckets, path).toBe(0);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await storedClicks()).toEqual([]);
  });

  it("a limited link with a split counts the click, which weighs 2 (Q110)", async () => {
    const id = await seedLink(domainId, "lim", DEST, { targeting: SPLIT, max_clicks: 100 });
    const res = await open("/lim", {
      source: fixedSource({ now: NOW, sample: "always", bucket: SPLIT_BUCKETS - 1 }),
    });
    expect(res.headers.get("Location")).toBe("https://example.com/b");
    const counted = await env.DB.prepare("SELECT counted_clicks FROM links WHERE id = ?")
      .bind(id)
      .first<number>("counted_clicks");
    expect(counted).toBe(1);
    expect((await writeUsage(D))?.click_rows).toBe(RULE_CLICK_WEIGHT * CLICK_USAGE_SAMPLE);
  });

  it("a click with a variant weighs 2; a click on a link with rules that none matched weighs 1 (Q110)", async () => {
    await seedLink(domainId, "t", DEST, { targeting: RULES });
    await open("/t", { country: "DE", source: fixedSource({ now: NOW, sample: "always" }) });
    expect((await writeUsage(D))?.click_rows).toBe(2 * CLICK_USAGE_SAMPLE);
    await open("/t", { country: "US", source: fixedSource({ now: NOW, sample: "always" }) });
    expect((await writeUsage(D))?.click_rows).toBe(3 * CLICK_USAGE_SAMPLE);
    expect((await storedClicks()).map((c) => c.variant)).toEqual(["r:de", null]);
  });

  it("a password: the form first, with no bucket; then the variant with a grant", async () => {
    const hash = await hashPassword(env as AppEnv, "correct horse battery staple");
    const id = await seedLink(domainId, "pw", DEST, { targeting: SPLIT, password_hash: hash });
    const spy = vi.spyOn(splitRuntime, "readVisitor");
    const source = fixedSource({ now: NOW, bucket: SPLIT_BUCKETS - 1 });
    const form = await open("/pw", { headers: visitor("198.51.100.9"), source });
    expect(form.status).toBe(401);
    expect(source.buckets).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    expect(await form.text()).not.toContain("example.com/b");

    const setCookie = await grantCookie(
      env as AppEnv,
      new Request(`${HOST}/pw`),
      domainId,
      id,
      hash,
      NOW,
    );
    const cookie = setCookie.split(";")[0] as string;
    const res = await open("/pw", {
      headers: { "User-Agent": CHROME_UA, Cookie: cookie },
      source: fixedSource({ now: NOW, bucket: SPLIT_BUCKETS - 1 }),
    });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("https://example.com/b");
    expect((await storedClicks()).map((c) => c.variant)).toEqual(["s:b"]);
  });

  it("the preview page shows the chosen destination, with the rest of the path and the UTM values", async () => {
    await seedLink(domainId, "pv", DEST, {
      targeting: SPLIT,
      preview: 1,
      path_passthrough: 1,
      utm_source: "news",
    });
    const res = await open("/pv/x", {
      source: fixedSource({ now: NOW, bucket: SPLIT_BUCKETS - 1 }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="https://example.com/b/x?utm_source=news"');
    expect(html).not.toContain(DEST);
    // The ~ suffix of a link without preview, with a rule.
    await seedLink(domainId, "r", DEST, { targeting: RULES });
    const tilde = await open("/r~", { country: "DE" });
    expect(await tilde.text()).toContain('href="https://example.com/de"');
    expect((await storedClicks()).map((c) => c.variant)).toEqual(["s:b", "r:de"]);
  });

  it("path passthrough refuses a bad rest for the destination of a variant too", async () => {
    await seedLink(domainId, "pp", DEST, { targeting: SPLIT, path_passthrough: 1 });
    const res = await open("/pp/a%2fb", {
      source: fixedSource({ now: NOW, bucket: SPLIT_BUCKETS - 1 }),
    });
    expect(res.status).toBe(404);
    expect(await storedClicks()).toEqual([]);
  });
});

/** The ID of a link of the test domain, by slug. */
async function linkIdOf(slug: string): Promise<number> {
  return (await env.DB.prepare("SELECT id FROM links WHERE domain_id = ? AND slug = ?")
    .bind(domainId, slug)
    .first<number>("id")) as number;
}

/** Deletes the clicks and the usage rows, so a loop counts only its own click. */
async function resetClicks(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM clicks"),
    env.DB.prepare("DELETE FROM write_usage"),
  ]);
}

const IP_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip"];

/**
 * Opens a link through the router with every IP header set, and returns the IP header names
 * that the request and its click read, in order.
 */
async function headersRead(
  path: string,
  unique: string,
  o: { country?: string; userAgent?: string } = {},
): Promise<string[]> {
  const request = new Request(`${HOST}${path}`, {
    headers: {
      "User-Agent": o.userAgent ?? CHROME_UA,
      "CF-Connecting-IP": "203.0.113.195",
      "X-Forwarded-For": "198.51.100.23",
      "X-Real-IP": "192.0.2.44",
      "True-Client-IP": "2001:db8::beef:1",
    },
    ...(o.country ? { cf: { country: o.country } } : {}),
  } as RequestInit);
  const read: string[] = [];
  const get = request.headers.get.bind(request.headers);
  request.headers.get = (name: string) => {
    read.push(name.toLowerCase());
    return get(name);
  };
  const ctx = createExecutionContext();
  const res = await handleRequest(
    request,
    { ...env, UNIQUE_VISITORS: unique } as AppEnv,
    ctx,
    isolate(fixedSource({ now: NOW })),
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(301);
  return read.filter((n) => IP_HEADERS.includes(n));
}

/**
 * Targeting JSON of almost 16 KB that passes `checkTargeting()`: 10 rules with long
 * destinations that a request from the US does not match, and a split of 4 variants.
 */
function bigSplit(): string {
  for (let n = 1_600; n > 0; n -= 10) {
    const r = checkTargeting({
      rules: Array.from({ length: 10 }, (_, i) => ({
        id: `r${i}`,
        countries: ["DE"],
        destination: `https://example.com/${"p".repeat(n)}${i}`,
      })),
      split: ["a", "b", "c", "d"].map((id) => ({
        id,
        weight: 25,
        destination: `https://example.com/${id}`,
      })),
    });
    if (r.ok && r.json && r.json.length > 15_000) return r.json;
  }
  throw new Error("no targeting fits");
}
