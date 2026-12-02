import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDestination, FINAL_URL_MAX } from "../../shared/build-url";
import { dayOf } from "../../shared/day";
import { checkTargeting } from "../../shared/targeting";
import { handleRequest } from "../../src/app";
import { createSession } from "../../src/auth/sessions";
import { clickLimits } from "../../src/budget";
import { readConfig } from "../../src/config";
import { findDomainById } from "../../src/db/domains";
import { countClickStatement } from "../../src/db/links";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import { PAGE_CSP } from "../../src/http/security-headers";
import { createLinks } from "../../src/links/create-many";
import { changeLink } from "../../src/links/service";
import { PATH_DESTINATION } from "../fixtures/path-rest";
import {
  CHROME_UA,
  fixedSource,
  isolate,
  openLink,
  storedClicks,
  wrapDb,
  writeUsage,
} from "./helpers/clicks";
import { groupErrors, orphanRows, resetDb, seedDomain, seedLink } from "./helpers/db";
import { readMeter } from "./helpers/reports";

const HOST = "https://two.example.net";
const get = (path: string, init?: RequestInit) =>
  exports.default.fetch(`${HOST}${path}`, { redirect: "manual", ...init });
const noUtm = { source: null, medium: null, campaign: null, term: null, content: null, extra: {} };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Clicks with a referrer that only one test sends. The tests that use exports.default.fetch
 * write their clicks in the background, so a test counts only its own clicks.
 */
async function clicksWithReferrer(referrer: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE referrer = ?")
    .bind(referrer)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

let domainId: number;

/**
 * A main link with two channel links on the test domain (Phase 3): `<slug>`, `<slug>-bs`,
 * and `<slug>-nl`. Returns their IDs.
 */
async function seedGroup(
  slug: string,
  destination: string,
  extra: Record<string, unknown> = {},
): Promise<number[]> {
  await env.DB.prepare(
    `INSERT INTO channels (domain_id, key, name, source, medium, suffix, created_at)
     VALUES (?1, 'bluesky', 'Bluesky', 'bluesky', 'social', 'bs', 0),
            (?1, 'newsletter', 'Newsletter', 'newsletter', 'email', 'nl', 0)
     ON CONFLICT DO NOTHING`,
  )
    .bind(domainId)
    .run();
  const domain = (await findDomainById(env.DB, domainId)) as DomainRow;
  const made = await createLinks(
    env.DB,
    domain,
    { destination, slug, channels: ["bluesky", "newsletter"], ...extra },
    { userId: null, source: "api" },
    { config: { d1WriteBudget: 0 } },
  );
  return made.links.map((l) => l.link.id);
}

/**
 * Targeting JSON of almost 16 KB that passes `checkTargeting()`: 8 rules with long
 * destinations, for a country that the hot-path requests do not have. The redirect lookup
 * reads it with the link row (Phase 4). With `split`, also an A/B split of 4 variants, which
 * then decides: the bucket is an HMAC of the address in memory (Task 5).
 */
function bigTargeting(split = false): string {
  for (let n = 2_000; n > 0; n -= 10) {
    const r = checkTargeting({
      rules: Array.from({ length: 8 }, (_, i) => ({
        id: `r${i}`,
        countries: ["DE"],
        destination: `https://example.com/${"p".repeat(n)}${i}`,
      })),
      split: split ? ["a", "b", "c", "d"].map((id) => ({ id, weight: 25, destination: null })) : [],
    });
    if (r.ok && r.json) return r.json;
  }
  throw new Error("no targeting fits");
}
const BIG_TARGETING = bigTargeting();
const BIG_SPLIT = bigTargeting(true);

/** The headers of a hot-path request: a person with an address (for the uniques hash). */
const HOT_HEADERS = { "User-Agent": CHROME_UA, "CF-Connecting-IP": "203.0.113.195" };

/**
 * The path that a hot-path test opens: a link without a group, a channel link (Q72), a link
 * with every rule of Phase 4 Task 3 (an expiry, a limit, path passthrough, and 16 KB of
 * targeting), opened with a rest of the path, and a link with 16 KB of targeting whose A/B
 * split decides (Task 5). The last value is true for a limited link.
 */
const KINDS = [
  [
    "a link without a group",
    (slug: string, to: string) => seedLink(domainId, slug, to).then(() => slug),
    false,
  ],
  [
    "a channel link",
    (slug: string, to: string) => seedGroup(slug, to).then(() => `${slug}-bs`),
    false,
  ],
  [
    "a link with an expiry, a limit, path passthrough, and 16 KB of targeting",
    (slug: string, to: string) =>
      seedLink(domainId, slug, to, {
        expires_at: Date.now() + 3_600_000,
        max_clicks: 1_000,
        path_passthrough: 1,
        targeting: BIG_TARGETING,
      }).then(() => `${slug}/a/b`),
    true,
  ],
  [
    "a link with an A/B split and 16 KB of targeting (Task 5)",
    (slug: string, to: string) =>
      seedLink(domainId, slug, to, { targeting: BIG_SPLIT }).then(() => slug),
    false,
  ],
] as const;

describe("redirect path", () => {
  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    domainId = await seedDomain({ hostname: "two.example.net" });
  });

  it("redirects with the link's status code", async () => {
    for (const status of [301, 302, 307, 308]) {
      await seedLink(domainId, `s${status}`, `https://example.com/${status}`, {
        status_code: status,
      });
      const res = await get(`/s${status}`);
      expect(res.status).toBe(status);
      expect(res.headers.get("Location")).toBe(`https://example.com/${status}`);
    }
  });

  it("adds Cache-Control: private, max-age=90 to 301 and 308 only (spec section 17)", async () => {
    for (const status of [301, 302, 307, 308]) {
      await seedLink(domainId, `c${status}`, "https://example.com/", { status_code: status });
      const res = await get(`/c${status}`);
      const expected = status === 301 || status === 308 ? "private, max-age=90" : null;
      expect(res.headers.get("Cache-Control")).toBe(expected);
    }
  });

  it("sends no Referrer-Policy header", async () => {
    await seedLink(domainId, "ref", "https://example.com/");
    const res = await get("/ref");
    expect(res.headers.get("Referrer-Policy")).toBeNull();
  });

  it("keeps Cache-Control on 301 and 308 and sends no Referrer-Policy while it records clicks (spec section 17)", async () => {
    const recorder = isolate(fixedSource({ now: Date.now() }));
    for (const status of [301, 302, 307, 308]) {
      await seedLink(domainId, `rec${status}`, "https://example.com/", { status_code: status });
      const referrer = `https://headers.example/${status}`;
      const res = await openLink(`${HOST}/rec${status}`, {
        headers: { "User-Agent": CHROME_UA, Referer: referrer },
        recorder,
      });
      expect(res.status).toBe(status);
      const expected = status === 301 || status === 308 ? "private, max-age=90" : null;
      expect(res.headers.get("Cache-Control")).toBe(expected);
      expect(res.headers.get("Referrer-Policy")).toBeNull();
      expect(await clicksWithReferrer(referrer)).toBe(1);
    }
  });

  it("sends a channel link to the group's destination with the channel's UTM values (Q72)", async () => {
    const [, , nl] = (await seedGroup("grp", "https://example.com/post?ref=site", {
      utm: { campaign: "launch", medium: "web" },
    })) as [number, number, number];
    const location = async (path: string) =>
      new URL((await get(path)).headers.get("Location") ?? "");
    const atBs = await location("/grp-bs");
    expect(atBs.origin + atBs.pathname).toBe("https://example.com/post");
    expect(atBs.searchParams.get("ref")).toBe("site");
    expect(atBs.searchParams.get("utm_source")).toBe("bluesky");
    expect(atBs.searchParams.get("utm_medium")).toBe("social");
    expect(atBs.searchParams.get("utm_campaign")).toBe("launch");
    expect((await location("/grp")).searchParams.get("utm_medium")).toBe("web");
    // A change of the destination through a channel link moves every link of the group.
    const domain = (await findDomainById(env.DB, domainId)) as DomainRow;
    await changeLink(
      env.DB,
      domain,
      nl,
      { destination: "https://example.com/moved" },
      {
        userId: null,
        source: "api",
      },
    );
    for (const path of ["/grp", "/grp-bs", "/grp-nl"]) {
      const to = await location(path);
      expect(to.origin + to.pathname, path).toBe("https://example.com/moved");
    }
    expect(await groupErrors()).toEqual([]);
  });

  it("adds Cache-Control: private, max-age=90 to 301 and 308 channel links too (spec section 17)", async () => {
    for (const status of [301, 302, 307, 308]) {
      await seedGroup(`ch${status}`, "https://example.com/", { status_code: status });
      for (const path of [`/ch${status}-bs`, `/ch${status}-nl`]) {
        const res = await get(path);
        expect(res.status).toBe(status);
        const expected = status === 301 || status === 308 ? "private, max-age=90" : null;
        expect(res.headers.get("Cache-Control")).toBe(expected);
      }
    }
  });

  it("finds the slug without case on a domain that is not case-sensitive", async () => {
    await seedLink(domainId, "abc", "https://example.com/abc");
    expect((await get("/ABC")).headers.get("Location")).toBe("https://example.com/abc");
  });

  it("keeps case on a case-sensitive domain", async () => {
    const id = await seedDomain({ hostname: "cs.example.net", case_sensitive: 1 });
    await seedLink(id, "Abc", "https://example.com/upper");
    const ok = await exports.default.fetch("https://cs.example.net/Abc", { redirect: "manual" });
    expect(ok.headers.get("Location")).toBe("https://example.com/upper");
    const miss = await exports.default.fetch("https://cs.example.net/abc", { redirect: "manual" });
    expect(miss.status).toBe(404);
  });

  it("uses the first path segment for /<slug>/<rest>", async () => {
    await seedLink(domainId, "docs", "https://example.com/docs");
    expect((await get("/docs/anything/else")).headers.get("Location")).toBe(
      "https://example.com/docs",
    );
  });

  it("gives the not-found behavior for deleted and unknown slugs", async () => {
    await seedLink(domainId, "gone", "https://example.com/", { deleted_at: Date.now() });
    expect((await get("/gone")).status).toBe(404);
    expect((await get("/never")).status).toBe(404);
  });

  it("does not find a link of another domain", async () => {
    const primaryId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE hostname = 'links.example.com'",
    ).first<number>("id")) as number;
    await seedLink(primaryId, "only-primary", "https://example.com/");
    expect((await get("/only-primary")).status).toBe(404);
  });

  it("merges the query string: UTM values win, the destination's own pairs stay", async () => {
    await seedLink(domainId, "utm", "https://example.com/p?ref=site&utm_source=old", {
      utm_source: "newsletter",
      utm_medium: "email",
      utm_extra: JSON.stringify({ promo: "spring" }),
    });
    const res = await get("/utm?utm_source=visitor&ref=visitor&x=1");
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.searchParams.getAll("utm_source")).toEqual(["newsletter"]);
    expect(location.searchParams.get("utm_medium")).toBe("email");
    expect(location.searchParams.get("promo")).toBe("spring");
    expect(location.searchParams.getAll("ref")).toEqual(["site"]);
    expect(location.searchParams.get("x")).toBe("1");
  });

  it("drops the incoming query string in drop mode", async () => {
    await seedLink(domainId, "drop", "https://example.com/d", { query_mode: "drop" });
    expect((await get("/drop?x=1")).headers.get("Location")).toBe("https://example.com/d");
  });

  it.each(KINDS)(
    "the response needs one query, and every other statement runs inside waitUntil, for %s",
    async (_name, seed, limited) => {
      const path = await seed("hot", "https://example.com/hot");
      const log: string[] = [];
      const db = wrapDb(env.DB, {
        onPrepare: (sql) => log.push(`prepare: ${sql.replace(/\s+/g, " ").trim()}`),
        beforeBatch: () => {
          log.push("batch");
        },
      });
      const ctx = createExecutionContext();
      const waitUntil = ctx.waitUntil.bind(ctx);
      ctx.waitUntil = (promise) => {
        log.push("waitUntil");
        waitUntil(promise);
      };
      const res = await handleRequest(
        new Request(`${HOST}/${path}`, { headers: HOT_HEADERS }),
        { ...env, DB: db } as AppEnv,
        ctx,
        isolate(fixedSource({ now: Date.now(), sample: "always" })),
      );
      expect(res.status).toBe(301);
      await waitOnExecutionContext(ctx);

      // One SELECT (the lookup), then waitUntil, then only the click statements.
      expect(log[0]).toMatch(/^prepare: SELECT d\.id AS d_id/);
      expect(log[1]).toBe("waitUntil");
      const later = log.slice(2);
      expect(later.filter((l) => l === "waitUntil")).toEqual([]);
      for (const entry of later) {
        expect(entry).toMatch(/^batch$|^prepare: .*\b(salts|clicks|write_usage)\b/);
      }
      expect(later.some((l) => l.startsWith("prepare: INSERT OR IGNORE INTO clicks"))).toBe(true);
      expect(later).toContain("batch");
      // The counter of a limited link is a click statement in the same batch (Q100).
      const counter = later.filter((l) => l.startsWith("prepare: UPDATE links SET counted_clicks"));
      expect(counter).toHaveLength(limited ? 1 : 0);
    },
  );

  it.each(KINDS)(
    "the response arrives while the click write is still waiting, for %s (spec section 17)",
    async (_name, seed) => {
      const path = await seed("gate", "https://example.com/gate");
      let openGate = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let waiting = 0;
      const wait = async () => {
        waiting += 1;
        await gate;
      };
      // The first statement (the lookup) runs as usual. Every later statement and every
      // batch waits for the gate.
      const db = wrapDb(env.DB, {
        beforeRun: (_sql, index) => (index === 0 ? undefined : wait()),
        beforeBatch: wait,
      });
      const ctx = createExecutionContext();
      const referrer = "https://gate.example/section-17";
      const pending = handleRequest(
        new Request(`${HOST}/${path}`, { headers: { ...HOT_HEADERS, Referer: referrer } }),
        { ...env, DB: db } as AppEnv,
        ctx,
        isolate(fixedSource({ now: Date.now() })),
      );
      try {
        const first = await Promise.race([pending, sleep(1000).then(() => "no response")]);
        expect(first).toBeInstanceOf(Response);
        expect((first as Response).status).toBe(301);
        // The click function started, and it is waiting at the gate.
        expect(waiting).toBeGreaterThan(0);
        expect(await clicksWithReferrer(referrer)).toBe(0);
      } finally {
        openGate();
      }
      await waitOnExecutionContext(ctx);
      expect(await clicksWithReferrer(referrer)).toBe(1);
    },
  );

  it("the response arrives when the click writes never finish", async () => {
    await seedLink(domainId, "stuck", "https://example.com/stuck");
    const never = () => new Promise<void>(() => {});
    const db = wrapDb(env.DB, {
      beforeRun: (_sql, index) => (index === 0 ? undefined : never()),
      beforeBatch: never,
    });
    const kept: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        kept.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    const res = await Promise.race([
      handleRequest(
        new Request(`${HOST}/stuck`, { headers: { "User-Agent": CHROME_UA } }),
        { ...env, DB: db } as AppEnv,
        ctx,
        isolate(fixedSource({ now: Date.now() })),
      ),
      sleep(1000).then(() => "no response"),
    ]);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(301);
    expect(kept).toHaveLength(1);
  });

  it("redirects and logs nothing when D1 refuses the click write", async () => {
    await seedLink(domainId, "limit", "https://example.com/limit");
    const refuse = () => {
      throw new Error("D1_ERROR: Exceeded maximum daily row writes: SQLITE_ERROR");
    };
    const db = wrapDb(env.DB, {
      beforeRun: (_sql, index) => (index === 0 ? undefined : refuse()),
      beforeBatch: refuse,
    });
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
      vi.spyOn(console, name),
    );
    try {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`${HOST}/limit`, { headers: { "User-Agent": CHROME_UA } }),
        { ...env, DB: db } as AppEnv,
        ctx,
        isolate(fixedSource({ now: Date.now() })),
      );
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe("https://example.com/limit");
      await expect(waitOnExecutionContext(ctx)).resolves.toBeUndefined();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("drops a visitor's UTM parameter in another case", async () => {
    await seedLink(domainId, "case", "https://example.com/c", { utm_source: "new" });
    const res = await get("/case?UTM_SOURCE=evil&x=1");
    expect(res.headers.get("Location")).toBe("https://example.com/c?x=1&utm_source=new");
  });
});

/* Phase 4, Task 3: expiry, click limit, and path passthrough on the redirect path. */

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const D = dayOf(NOW);
const DAY_MS = 86_400_000;
const PERSON = { "User-Agent": CHROME_UA };
const BOT = { "User-Agent": "curl/8.7.1" };

/** The `counted_clicks` of a link. */
async function counted(id: number): Promise<number> {
  return (await env.DB.prepare("SELECT counted_clicks FROM links WHERE id = ?")
    .bind(id)
    .first<number>("counted_clicks")) as number;
}

async function seedUsage(row: {
  day: number;
  click_rows?: number;
  import_rows?: number;
  api_rows?: number;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO write_usage (day, click_rows, import_rows, api_rows) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (day) DO UPDATE SET click_rows = excluded.click_rows,
       import_rows = excluded.import_rows, api_rows = excluded.api_rows, clicks_stopped = 0`,
  )
    .bind(row.day, row.click_rows ?? 0, row.import_rows ?? 0, row.api_rows ?? 0)
    .run();
}

describe("link rules on the redirect path (Phase 4, Task 3)", () => {
  let thirdId: number;

  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    domainId = await seedDomain({ hostname: "two.example.net" });
    thirdId = await seedDomain({ hostname: "three.example.net", not_found_mode: "redirect_root" });
  });

  afterEach(async () => {
    expect(await orphanRows()).toEqual([]);
  });

  const open = (
    path: string,
    o: { at?: number; method?: string; headers?: Record<string, string>; env?: object } = {},
  ) =>
    openLink(`${HOST}${path}`, {
      method: o.method ?? "GET",
      headers: o.headers ?? PERSON,
      env: o.env ?? {},
      recorder: isolate(fixedSource({ now: o.at ?? NOW })),
    });

  it("gives Cache-Control: no-store to every redirect of a link with every rule (review D4)", async () => {
    for (const status of [301, 302, 307, 308]) {
      await seedLink(domainId, `r${status}`, PATH_DESTINATION, {
        status_code: status,
        expires_at: NOW + 60_000,
        max_clicks: 10,
        path_passthrough: 1,
        targeting: BIG_TARGETING,
      });
      const res = await open(`/r${status}/clck/issues`);
      expect(res.status).toBe(status);
      expect(res.headers.get("Location")).toBe(`${PATH_DESTINATION}/clck/issues`);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Referrer-Policy")).toBeNull();
    }
  });

  it("no-store for each rule that a cached redirect would skip; 301 and 308 of other links keep max-age=90 (review D4)", async () => {
    type Extra = Parameters<typeof seedLink>[3];
    const rules: [string, Extra, string | null, string][] = [
      ["an expiry", { expires_at: NOW + 60_000 }, null, "no-store"],
      ["a click limit", { max_clicks: 10 }, null, "no-store"],
      ["targeting", { targeting: BIG_TARGETING }, null, "no-store"],
      ["a pending Safe Browsing check", {}, "pending", "no-store"],
      ["a flagged link without a key", {}, "flagged", "no-store"],
      ["path passthrough", { path_passthrough: 1 }, null, "private, max-age=90"],
      ["a Safe Browsing check with no match", {}, "ok", "private, max-age=90"],
      ["no rule", {}, null, "private, max-age=90"],
    ];
    let n = 0;
    for (const [name, extra, safety, cache] of rules) {
      for (const status of [301, 302, 307, 308]) {
        n += 1;
        const id = await seedLink(domainId, `k${n}`, "https://example.com/k", {
          status_code: status,
          ...extra,
        });
        if (safety !== null) {
          await env.DB.prepare(
            "UPDATE links SET safety_status = ?, safety_checked_at = ? WHERE id = ?",
          )
            .bind(safety, NOW, id)
            .run();
        }
        const res = await open(`/k${n}`);
        expect(res.status, name).toBe(status);
        const permanent = status === 301 || status === 308;
        expect(res.headers.get("Cache-Control"), `${name} ${status}`).toBe(
          cache === "no-store" ? "no-store" : permanent ? cache : null,
        );
      }
    }
  });

  it("an expired link and a link at its limit get the 404 page, or the 302 to the root (Q125)", async () => {
    for (const id of [domainId, thirdId]) {
      await seedLink(id, "old", "https://example.com/old", { expires_at: NOW - 1 });
      await seedLink(id, "used", "https://example.com/used", { max_clicks: 2, counted_clicks: 2 });
      await seedLink(id, "soon", "https://example.com/soon", { expires_at: NOW + 60_000 });
    }
    for (const path of ["/old", "/used"]) {
      const page = await open(path);
      expect(page.status).toBe(404);
      expect(await page.text()).toContain("Link not found");
      const root = await openLink(`https://three.example.net${path}`, {
        headers: PERSON,
        recorder: isolate(fixedSource({ now: NOW })),
      });
      expect(root.status).toBe(302);
      expect(root.headers.get("Location")).toBe("/");
    }
    // A link that expires in one minute still redirects, and stops at its time.
    expect((await open("/soon")).headers.get("Location")).toBe("https://example.com/soon");
    expect((await open("/soon", { at: NOW + 59_999 })).status).toBe(301);
    expect((await open("/soon", { at: NOW + 60_000 })).status).toBe(404);
    // Only the redirects recorded a click.
    expect(await storedClicks()).toHaveLength(2);
  });

  it("a limit of 3: three clicks one after the other redirect, the fourth does not", async () => {
    const id = await seedLink(domainId, "three", "https://example.com/3", { max_clicks: 3 });
    const recorder = isolate(fixedSource({ now: NOW }));
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await openLink(`${HOST}/three`, { headers: PERSON, recorder });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([301, 301, 301, 404]);
    expect(await counted(id)).toBe(3);
    expect(await storedClicks()).toHaveLength(3);
  });

  it("a click with an admin session redirects and does not count", async () => {
    const primaryId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE hostname = 'links.example.com'",
    ).first<number>("id")) as number;
    const id = await seedLink(primaryId, "mine", "https://example.com/mine", { max_clicks: 1 });
    const user = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'owner', ?) RETURNING id",
    )
      .bind("owner@example.com", "user-handle-1", Date.now())
      .first<{ id: number }>();
    const { setCookie } = await createSession(env as AppEnv, user?.id ?? 0, null);
    const cookie = setCookie.split(";")[0] as string;
    const recorder = isolate(fixedSource({ now: Date.now() }));
    for (let i = 0; i < 2; i++) {
      const res = await openLink("https://links.example.com/mine", {
        headers: { ...PERSON, Cookie: cookie },
        recorder,
      });
      expect(res.status).toBe(301);
    }
    expect(await counted(id)).toBe(0);
    expect(await storedClicks()).toEqual([]);
  });

  it("redirects when the counter write fails, and logs nothing", async () => {
    const id = await seedLink(domainId, "fail", "https://example.com/fail", { max_clicks: 5 });
    const db = wrapDb(env.DB, {
      replaceInBatch: (sql) =>
        sql.startsWith("UPDATE links SET counted_clicks")
          ? env.DB.prepare("INSERT INTO no_such_table (x) VALUES (1)")
          : null,
    });
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
      vi.spyOn(console, name),
    );
    try {
      const res = await open("/fail", { env: { DB: db } });
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe("https://example.com/fail");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // The batch failed as a whole: no click and no count.
    expect(await counted(id)).toBe(0);
    expect(await storedClicks()).toEqual([]);
  });

  it("a limited link gives the not-found behavior to HEAD and to bots, and counts nothing (Q100)", async () => {
    const lim = await seedLink(domainId, "lim", "https://example.com/lim", { max_clicks: 100 });
    await seedLink(domainId, "free", "https://example.com/free");
    const bots = [BOT, { ...PERSON, "Sec-Purpose": "prefetch" }, {}];
    expect((await open("/lim", { method: "HEAD" })).status).toBe(404);
    for (const headers of bots) expect((await open("/lim", { headers })).status).toBe(404);
    expect(await counted(lim)).toBe(0);
    expect(await storedClicks()).toEqual([]);
    // The same requests on a link without a limit get the redirect. Bots are recorded as bots.
    const head = await open("/free", { method: "HEAD" });
    expect(head.status).toBe(301);
    expect(head.headers.get("Location")).toBe("https://example.com/free");
    for (const headers of bots) expect((await open("/free", { headers })).status).toBe(301);
    expect((await storedClicks()).map((c) => c.is_bot)).toEqual([1, 1, 1]);
  });

  describe("a limited link fails closed when clicks are stopped (Q127)", () => {
    let lim: number;
    beforeEach(async () => {
      lim = await seedLink(domainId, "lim", "https://example.com/lim", { max_clicks: 100 });
      await seedLink(domainId, "free", "https://example.com/free");
    });

    const STOPPED: [string, Record<string, string>, () => Promise<void>][] = [
      [
        "click_rows at the click limit of the day",
        { MAX_CLICKS_PER_DAY: "3" },
        () => seedUsage({ day: D, click_rows: 3 }),
      ],
      [
        "the used rows at the budget minus the reserve",
        { D1_WRITE_BUDGET: "90000" },
        () => seedUsage({ day: D, import_rows: 80_000, api_rows: 5_000 }),
      ],
      ["a budget with no room for a click", { D1_WRITE_BUDGET: "5010" }, async () => {}],
    ];

    it.each(STOPPED)("%s", async (_name, vars, seed) => {
      await seed();
      const res = await open("/lim", { env: vars });
      expect(res.status).toBe(404);
      expect(await counted(lim)).toBe(0);
      // The counter statement writes no row on such a day.
      const limits = clickLimits(readConfig({ ...env, ...vars } as AppEnv));
      const result = await countClickStatement(env.DB, domainId, lim, D, limits).run();
      expect(result.meta.changes).toBe(0);
      expect(result.meta.rows_written).toBe(0);
      // The admin shows that clicks are stopped.
      expect((await writeUsage(D))?.clicks_stopped).toBe(1);
      // A link without a limit redirects. Its click is not recorded.
      const free = await open("/free", { env: vars });
      expect(free.status).toBe(301);
      expect(free.headers.get("Location")).toBe("https://example.com/free");
      expect(await storedClicks()).toEqual([]);
      // On the next UTC day the limited link redirects again (the budget with no room for a
      // click never lets it count).
      const next = await open("/lim", { env: vars, at: NOW + DAY_MS });
      expect(next.status).toBe(vars.D1_WRITE_BUDGET === "5010" ? 404 : 301);
    });

    it("redirects with the Paid plan values, and counts", async () => {
      await seedUsage({ day: D, click_rows: 1e6, import_rows: 1e6 });
      const paid = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
      const res = await open("/lim", { env: paid });
      expect(res.status).toBe(301);
      expect(await counted(lim)).toBe(1);
      expect(await storedClicks()).toHaveLength(1);
    });

    it("sets clicks_stopped one time, and only when it is 0", async () => {
      await seedUsage({ day: D, click_rows: 3 });
      const vars = { MAX_CLICKS_PER_DAY: "3" };
      const meter = readMeter();
      for (let i = 0; i < 3; i++) {
        expect((await open("/lim", { env: { ...vars, DB: meter.db } })).status).toBe(404);
      }
      const marks = meter.log.filter((l) =>
        l.sql.startsWith("UPDATE write_usage SET clicks_stopped"),
      );
      expect(marks).toHaveLength(1);
      expect(marks[0]?.rowsWritten).toBe(1);
      expect((await writeUsage(D))?.clicks_stopped).toBe(1);
    });
  });

  it("a crowd on a limited link writes no more rows than write_usage counts, plus one sample", async () => {
    const id = await seedLink(domainId, "crowd", "https://example.com/crowd", {
      max_clicks: 1_000_000,
    });
    // 10 rows of the budget are left: 90,000 - 5,000 - 84,990.
    await seedUsage({ day: D, import_rows: 84_990 });
    const meter = readMeter();
    const recorder = isolate(fixedSource({ now: NOW, sample: "counter" }));
    let redirects = 0;
    for (let i = 0; i < 200; i++) {
      const res = await openLink(`${HOST}/crowd`, {
        headers: PERSON,
        env: { DB: meter.db, D1_WRITE_BUDGET: "90000" },
        recorder,
      });
      if (res.status === 301) redirects += 1;
    }
    const usage = await writeUsage(D);
    // The 16th click is sampled and adds 2 x 16: then clicks stop, and the link with them.
    expect(redirects).toBe(16);
    expect(usage?.click_rows).toBe(32);
    expect(await counted(id)).toBe(16);
    expect(meter.rowsWritten).toBeLessThanOrEqual((usage?.click_rows ?? 0) + 2 * 16);
  });

  it("the lookup is one query: 2 rows read for a link, 3 for a limited link or a link with targeting", async () => {
    await seedLink(domainId, "plain", "https://example.com/p");
    await seedLink(domainId, "big", "https://example.com/p", { targeting: BIG_TARGETING });
    await seedLink(domainId, "lim", "https://example.com/l", { max_clicks: 9 });
    await seedLink(domainId, "both", "https://example.com/b", {
      max_clicks: 9,
      targeting: BIG_TARGETING,
    });
    await seedLink(domainId, "gone", "https://example.com/g", { expires_at: NOW - 1 });
    await seedUsage({ day: D, click_rows: 10 });
    // Today's salt (review S6), as the first click of the day makes it.
    await env.DB.prepare("INSERT INTO salts (day, salt) VALUES (?, randomblob(32))").bind(D).run();
    const rows = async (path: string) => {
      const meter = readMeter();
      const res = await open(path, { env: { DB: meter.db } });
      const lookups = meter.log.filter((l) => l.sql.startsWith("SELECT d.id AS d_id"));
      expect(lookups).toHaveLength(1);
      return { status: res.status, lookup: lookups[0]?.rowsRead, log: meter.log };
    };
    expect(await rows("/plain")).toMatchObject({ status: 301, lookup: 2 });
    // A link with targeting also reads today's salt for the A/B bucket (review S6).
    expect(await rows("/big")).toMatchObject({ status: 301, lookup: 3 });
    expect(await rows("/lim")).toMatchObject({ status: 301, lookup: 3 });
    expect(await rows("/both")).toMatchObject({ status: 301, lookup: 4 });
    // With UNIQUE_VISITORS=off, no salt is read.
    const off = readMeter();
    await open("/big", { env: { DB: off.db, UNIQUE_VISITORS: "off" } });
    expect(off.log[0]?.rowsRead).toBe(2);
    // On a day without a salt yet, the sub-select finds no row: D1 counts its search as 1 row.
    await env.DB.prepare("DELETE FROM salts").run();
    const none = readMeter();
    await open("/big", { env: { DB: none.db } });
    expect(none.log[0]?.sql).toMatch(/^SELECT d\.id AS d_id/);
    expect(none.log[0]?.rowsRead).toBe(3);
    // The expired link: the lookup, then the 404 suggestions.
    const gone = await rows("/gone");
    expect(gone).toMatchObject({ status: 404, lookup: 2 });
    // With the Paid plan values, a limited link does not read the usage row.
    const meter = readMeter();
    await open("/lim", { env: { DB: meter.db, D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" } });
    expect(meter.log[0]?.rowsRead).toBe(2);
  });

  describe("path passthrough (Q107)", () => {
    beforeEach(async () => {
      await seedLink(domainId, "gh", PATH_DESTINATION, { path_passthrough: 1 });
      await seedLink(domainId, "ghoff", PATH_DESTINATION);
    });

    const CASES: [string, string | null][] = [
      ["/gh", PATH_DESTINATION],
      ["/gh/", PATH_DESTINATION],
      ["/gh/clck/issues", `${PATH_DESTINATION}/clck/issues`],
      ["/gh/clck/", `${PATH_DESTINATION}/clck/`],
      ["/gh/a%20b", `${PATH_DESTINATION}/a%20b`],
      ["/gh/clck?x=1", `${PATH_DESTINATION}/clck?x=1`],
      ["/gh//evil.example/x", null],
      ["/gh/a//b", null],
      ["/gh/a%2fb", null],
      ["/gh/a%2Fb", null],
      ["/gh/a%5cb", null],
      ["/gh/%252e%252e/x", null],
      ["/gh/a%252fb", null],
      ["/gh/%zz", null],
      // The URL parser removes dot segments before the Worker sees the path: /gh/x and /x.
      ["/gh/./x", `${PATH_DESTINATION}/x`],
      ["/gh/../x", null],
      ["/gh/%2e%2e/x", null],
      // The URL parser turns a backslash into a slash: /gh/a/b.
      ["/gh/a\\b", `${PATH_DESTINATION}/a/b`],
      // Phase 4 review (D1): the URL parser keeps these, and a server can read them as `..`.
      ["/gh/..;/admin/users", null],
      ["/gh/%2e%2e%3b/admin", null],
      ["/gh/%EF%BC%8E%EF%BC%8E/admin", null],
      ["/gh/%E2%80%A5/admin", null],
      ["/gh/..%00/admin", null],
      ["/gh/..%20/admin", null],
      ["/gh/a;b/c", `${PATH_DESTINATION}/a;b/c`],
    ];

    it.each(CASES)("%s", async (path, final) => {
      const res = await open(path);
      if (final === null) {
        expect(res.status).toBe(404);
        expect(res.headers.get("Location")).toBeNull();
      } else {
        expect(res.status).toBe(301);
        expect(res.headers.get("Location")).toBe(final);
      }
    });

    it("ignores the rest with path passthrough off", async () => {
      for (const path of [
        "/ghoff/clck/issues",
        "/ghoff//evil.example/x",
        "/ghoff/a%2fb",
        "/ghoff/%zz",
        "/ghoff/a\\b",
      ]) {
        const res = await open(path);
        expect(res.status, path).toBe(301);
        expect(res.headers.get("Location"), path).toBe(PATH_DESTINATION);
      }
    });

    it("gives the not-found behavior to a final URL of more than 8,192 characters", async () => {
      const fits = "a".repeat(FINAL_URL_MAX - PATH_DESTINATION.length - 1);
      const ok = await open(`/gh/${fits}`);
      expect(ok.headers.get("Location")?.length).toBe(FINAL_URL_MAX);
      expect((await open(`/gh/${fits}b`)).status).toBe(404);
    });
  });

  it("no request path ever becomes a redirect to another host (review finding 14)", async () => {
    await seedLink(domainId, "evil.example", "https://example.com/safe");
    await seedLink(domainId, "gh", PATH_DESTINATION, { path_passthrough: 1 });
    await seedLink(thirdId, "gh", PATH_DESTINATION, { path_passthrough: 1 });
    const paths = [
      "//evil.example/x",
      "///evil.example",
      "/\\evil.example",
      "/gh//evil.example/x",
      "/gh/%2f%2fevil.example",
      "/gh/@evil.example",
      "/gh/%40evil.example",
      "//Admin//evil.example/x",
      "/nothing//evil.example",
    ];
    for (const host of [HOST, "https://three.example.net"]) {
      for (const path of paths) {
        const res = await openLink(`${host}${path}`, {
          headers: PERSON,
          recorder: isolate(fixedSource({ now: NOW })),
        });
        const location = res.headers.get("Location");
        if (location === null) continue;
        const to = new URL(location, host).host;
        expect(["github.com", "example.com", new URL(host).host], `${host}${path}`).toContain(to);
      }
    }
    // `//evil.example/x` is the link `evil.example` (leading slashes are removed).
    const res = await open("//evil.example/x");
    expect(res.headers.get("Location")).toBe("https://example.com/safe");
    // On a domain with redirect_root, a missing link goes to `/` exactly.
    const root = await openLink("https://three.example.net//nothing.example/x", {
      headers: PERSON,
      recorder: isolate(fixedSource({ now: NOW })),
    });
    expect(root.headers.get("Location")).toBe("/");
  });
});

describe("the preview page (Phase 4, Task 4, Q106)", () => {
  let thirdId: number;

  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    domainId = await seedDomain({ hostname: "two.example.net" });
    thirdId = await seedDomain({ hostname: "three.example.net", not_found_mode: "redirect_root" });
  });

  afterEach(async () => {
    expect(await orphanRows()).toEqual([]);
  });

  const open = (path: string, o: { method?: string; host?: string; env?: object } = {}) =>
    openLink(`${o.host ?? HOST}${path}`, {
      method: o.method ?? "GET",
      headers: PERSON,
      env: o.env ?? {},
      recorder: isolate(fixedSource({ now: NOW })),
    });

  /** The text of the `.url` paragraph and the `href` of the one link, both unescaped. */
  function shown(html: string): { text: string; href: string; links: number } {
    const decode = (t: string) =>
      t
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    const text = /<p class="url" translate="no">([^<]*)<\/p>/.exec(html)?.[1] ?? "";
    const href = /<a class="button" href="([^"]*)">Continue<\/a>/.exec(html)?.[1] ?? "";
    return { text: decode(text), href: decode(href), links: html.split("<a ").length - 1 };
  }

  it("shows the final URL with its UTM values as text and in one link, for preview on", async () => {
    await seedLink(domainId, "look", PATH_DESTINATION, {
      preview: 1,
      path_passthrough: 1,
      utm_source: "news",
      utm_campaign: "launch",
    });
    const res = await open("/look/clck/issues?x=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const html = await res.text();
    const final = `${PATH_DESTINATION}/clck/issues?x=1&utm_source=news&utm_campaign=launch`;
    expect(html).toContain("This short link goes to");
    expect(html).toContain(`<strong>${new URL(PATH_DESTINATION).host}</strong>`);
    expect(shown(html)).toEqual({ text: final, href: final, links: 1 });
    expect(html).not.toMatch(/<script|<img|<link |https:\/\/fonts/i);
    // The click is counted when the page is shown.
    expect(await storedClicks()).toHaveLength(1);
  });

  it("escapes the destination", async () => {
    const tricky = "https://example.com/a?q=\"><script>alert(1)</script>&r='1'";
    await seedLink(domainId, "tricky", tricky, { preview: 1, query_mode: "drop" });
    const html = await (await open("/tricky")).text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('q="');
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;r=&#39;1&#39;");
    expect(shown(html)).toEqual({ text: tricky, href: tricky, links: 1 });
    // With UTM values, the URL parser encodes the quote and the brackets of the path.
    await seedLink(domainId, "tricky2", 'https://example.com/"<b>&', {
      preview: 1,
      utm_source: "a&b",
    });
    const second = shown(await (await open("/tricky2")).text());
    expect(second.text).toBe("https://example.com/%22%3Cb%3E&?utm_source=a%26b");
    expect(second.href).toBe(second.text);
  });

  it("is shown for /slug~ of a link without preview, also with a rest of the path", async () => {
    await seedLink(domainId, "plain", "https://example.com/plain", { utm_source: "x" });
    await seedLink(domainId, "gh", PATH_DESTINATION, { path_passthrough: 1 });
    const res = await open("/plain~");
    expect(res.status).toBe(200);
    expect(shown(await res.text()).href).toBe("https://example.com/plain?utm_source=x");
    expect(shown(await (await open("/gh~/clck/issues")).text()).href).toBe(
      `${PATH_DESTINATION}/clck/issues`,
    );
    // An encoded ~ is the same, and the link itself still redirects.
    expect((await open("/plain%7E")).status).toBe(200);
    expect((await open("/plain")).status).toBe(301);
    // A rest that path passthrough refuses gets the not-found behavior, page or not.
    expect((await open("/gh~//evil.example")).status).toBe(404);
    expect(await storedClicks()).toHaveLength(4);
  });

  it("gives the not-found behavior to /slug~ of a slug that does not exist, and to ~~", async () => {
    await seedLink(domainId, "plain", "https://example.com/plain");
    await seedLink(thirdId, "plain", "https://example.com/plain");
    for (const path of ["/nothing~", "/plain~~", "/~", "/plain~x"]) {
      const res = await open(path);
      expect(res.status, path).toBe(404);
      expect(await res.text()).toContain("Link not found");
      const root = await open(path, { host: "https://three.example.net" });
      expect(root.status, path).toBe(302);
      expect(root.headers.get("Location")).toBe("/");
    }
    expect(await storedClicks()).toEqual([]);
  });

  it("gives HEAD the page headers and records no click", async () => {
    await seedLink(domainId, "look", "https://example.com/look", { preview: 1 });
    const res = await open("/look", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(await storedClicks()).toEqual([]);
  });

  it("keeps the rules of a limited link: counted on view, not found for HEAD and bots", async () => {
    const id = await seedLink(domainId, "lim", "https://example.com/lim", {
      preview: 1,
      max_clicks: 2,
    });
    expect((await open("/lim")).status).toBe(200);
    expect(await counted(id)).toBe(1);
    expect((await open("/lim", { method: "HEAD" })).status).toBe(404);
    const bot = await openLink(`${HOST}/lim~`, {
      headers: BOT,
      recorder: isolate(fixedSource({ now: NOW })),
    });
    expect(bot.status).toBe(404);
    expect((await open("/lim~")).status).toBe(200);
    expect((await open("/lim")).status).toBe(404);
    expect(await counted(id)).toBe(2);
  });

  it("needs one query, and the response does not wait for the click write (spec section 17)", async () => {
    await seedLink(domainId, "look", "https://example.com/look", { preview: 1 });
    const meter = readMeter();
    expect((await open("/look", { env: { DB: meter.db } })).status).toBe(200);
    expect(meter.log[0]?.sql).toMatch(/^SELECT d\.id AS d_id/);
    expect(meter.log[0]?.rowsRead).toBe(2);
    for (const l of meter.log.slice(1)) expect(l.sql).toMatch(/clicks|salts|write_usage/);

    let openGate = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let waiting = 0;
    const wait = async () => {
      waiting += 1;
      await gate;
    };
    const db = wrapDb(env.DB, {
      beforeRun: (_sql, index) => (index === 0 ? undefined : wait()),
      beforeBatch: wait,
    });
    const ctx = createExecutionContext();
    const referrer = "https://gate.example/preview";
    const pending = handleRequest(
      new Request(`${HOST}/look~`, { headers: { ...PERSON, Referer: referrer } }),
      { ...env, DB: db } as AppEnv,
      ctx,
      isolate(fixedSource({ now: NOW })),
    );
    try {
      const first = await Promise.race([pending, sleep(1000).then(() => "no response")]);
      expect(first).toBeInstanceOf(Response);
      expect((first as Response).status).toBe(200);
      expect(waiting).toBeGreaterThan(0);
      expect(await clicksWithReferrer(referrer)).toBe(0);
    } finally {
      openGate();
    }
    await waitOnExecutionContext(ctx);
    expect(await clicksWithReferrer(referrer)).toBe(1);
  });
});

describe("buildDestination", () => {
  it("returns the destination unchanged when nothing is added", () => {
    const d = "https://example.com/a?q=a+b&x=%2F";
    expect(buildDestination(d, "pass", noUtm, "")).toBe(d);
    expect(buildDestination(d, "drop", noUtm, "?y=1")).toBe(d);
  });

  it("keeps the destination's pairs as written", () => {
    expect(buildDestination("https://example.com/a?q=a+b", "pass", noUtm, "?y=2")).toBe(
      "https://example.com/a?q=a+b&y=2",
    );
  });

  it("keeps the fragment", () => {
    const out = buildDestination(
      "https://example.com/a#top",
      "pass",
      { ...noUtm, source: "x" },
      "",
    );
    expect(out).toBe("https://example.com/a?utm_source=x#top");
  });

  it("lets the link's UTM values win over names in another case", () => {
    const utm = { ...noUtm, source: "new", extra: { promo: "a" } };
    expect(
      buildDestination(
        "https://example.com/a?Utm_Source=old&k=1",
        "pass",
        utm,
        "?UTM_SOURCE=evil&PROMO=b&K=2",
      ),
    ).toBe("https://example.com/a?k=1&K=2&utm_source=new&promo=a");
  });
});
