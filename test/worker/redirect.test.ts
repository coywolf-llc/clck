import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { buildDestination } from "../../shared/build-url";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";

const HOST = "https://two.example.net";
const get = (path: string, init?: RequestInit) =>
  exports.default.fetch(`${HOST}${path}`, { redirect: "manual", ...init });
const noUtm = { source: null, medium: null, campaign: null, term: null, content: null, extra: {} };

let domainId: number;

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

  it("makes one D1 query and no D1 write", async () => {
    await seedLink(domainId, "hot", "https://example.com/hot");
    const statements: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            statements.push(sql);
            return target.prepare(sql);
          };
        }
        if (prop === "batch" || prop === "exec") {
          return () => {
            throw new Error(`${String(prop)} on the hot path`);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const res = await handleRequest(
      new Request(`${HOST}/hot`),
      { ...env, DB: db } as AppEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(301);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^\s*SELECT/);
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
