import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDestination } from "../../shared/build-url";
import { handleRequest } from "../../src/app";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import { createLinks } from "../../src/links/create-many";
import { changeLink } from "../../src/links/service";
import { CHROME_UA, fixedSource, isolate, openLink, wrapDb } from "./helpers/clicks";
import { groupErrors, resetDb, seedDomain, seedLink } from "./helpers/db";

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

/** The slug that a hot-path test opens: a link without a group, or a channel link (Q72). */
const KINDS = [
  [
    "a link without a group",
    (slug: string, to: string) => seedLink(domainId, slug, to).then(() => slug),
  ],
  ["a channel link", (slug: string, to: string) => seedGroup(slug, to).then(() => `${slug}-bs`)],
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
    async (_name, seed) => {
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
        new Request(`${HOST}/${path}`, { headers: { "User-Agent": CHROME_UA } }),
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
        new Request(`${HOST}/${path}`, {
          headers: { "User-Agent": CHROME_UA, Referer: referrer },
        }),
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
