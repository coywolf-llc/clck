import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { handleRequest } from "../../src/app";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { addClicks, readMeter, setRollupDay } from "./helpers/reports";

const A = "https://a.example.net";
let aId: number;
let bId: number;
let write: string;

async function token(domainId: number, scopes: Scope[]): Promise<string> {
  return (
    await createApiToken(env.DB, domainId, { name: "y", scopes, expiresAt: null, createdBy: null })
  ).token;
}

function yourls(params: Record<string, string>, base = A, method = "GET"): Promise<Response> {
  const q = new URLSearchParams(params);
  if (method === "POST") {
    return exports.default.fetch(`${base}/yourls-api.php`, {
      method,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: q.toString(),
    });
  }
  return exports.default.fetch(`${base}/yourls-api.php?${q}`);
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("YOURLS-compatible API", () => {
  beforeEach(async () => {
    await resetDb();
    aId = await seedDomain({ hostname: "a.example.net" });
    bId = await seedDomain({ hostname: "b.example.net" });
    write = await token(aId, ["links:write", "links:read"]);
  });

  it("shortens with a keyword (json)", async () => {
    const res = await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/a",
      keyword: "abc",
      title: "A",
      format: "json",
    });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({
      status: "success",
      shorturl: "https://a.example.net/abc",
      title: "A",
      statusCode: 200,
      url: { keyword: "abc", url: "https://example.com/a", title: "A" },
    });
    expect(JSON.stringify(body)).not.toContain('"ip"');
  });

  it("shortens without a keyword, by POST", async () => {
    const res = await yourls(
      { action: "shorturl", signature: write, url: "https://example.com/b", format: "json" },
      A,
      "POST",
    );
    const body = await jsonOf(res);
    expect(body.status).toBe("success");
    expect(String(body.shorturl)).toMatch(/^https:\/\/a\.example\.net\/[a-z2-9]{6}$/);
  });

  it("returns error:keyword for a taken or reserved keyword, in any case (spec section 17)", async () => {
    await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/1",
      keyword: "taken",
      format: "json",
    });
    const taken = await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/2",
      keyword: "taken",
      format: "json",
    });
    expect(taken.status).toBe(400);
    expect(await jsonOf(taken)).toMatchObject({ status: "fail", code: "error:keyword" });
    for (const r of RESERVED_SEGMENTS) {
      const res = await yourls({
        action: "shorturl",
        signature: write,
        url: "https://example.com/3",
        keyword: r.toUpperCase(),
        format: "json",
      });
      expect(await jsonOf(res)).toMatchObject({ code: "error:keyword" });
    }
  });

  it("returns error:nourl for a missing URL", async () => {
    const res = await yourls({ action: "shorturl", signature: write, format: "json" });
    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toMatchObject({ code: "error:nourl" });
  });

  it("returns error:url with the existing short URL for a known destination", async () => {
    await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/same",
      keyword: "first",
      format: "json",
    });
    const again = await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/same",
      format: "json",
    });
    expect(again.status).toBe(400);
    expect(await jsonOf(again)).toMatchObject({
      code: "error:url",
      shorturl: "https://a.example.net/first",
    });
  });

  it("expands a keyword or a short URL", async () => {
    await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/x",
      keyword: "xx",
      format: "json",
    });
    for (const shorturl of ["xx", "https://a.example.net/xx", "XX"]) {
      const res = await yourls({ action: "expand", signature: write, shorturl, format: "json" });
      expect(res.status).toBe(200);
      expect(await jsonOf(res)).toMatchObject({
        keyword: "xx",
        longurl: "https://example.com/x",
        message: "success",
      });
    }
    const miss = await yourls({
      action: "expand",
      signature: write,
      shorturl: "nope",
      format: "json",
    });
    expect(miss.status).toBe(404);
    expect(await jsonOf(miss)).toMatchObject({
      errorCode: 404,
      message: "Error: short URL not found",
    });
  });

  it("answers in xml by default and in simple text", async () => {
    await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/s",
      keyword: "s1",
      format: "json",
    });
    const xml = await yourls({ action: "expand", signature: write, shorturl: "s1" });
    expect(xml.headers.get("Content-Type")).toMatch(/^application\/xml/);
    expect(await xml.text()).toContain("<longurl>https://example.com/s</longurl>");
    const simple = await yourls({
      action: "expand",
      signature: write,
      shorturl: "s1",
      format: "simple",
    });
    expect(await simple.text()).toBe("https://example.com/s");
  });

  it("gives 403 to a token of another domain and without the scope", async () => {
    const tokB = await token(bId, ["links:write", "links:read"]);
    const res = await yourls({
      action: "shorturl",
      signature: tokB,
      url: "https://example.com/",
      format: "json",
    });
    expect(res.status).toBe(403);
    const readOnly = await token(aId, ["links:read"]);
    const noScope = await yourls({
      action: "shorturl",
      signature: readOnly,
      url: "https://example.com/",
      format: "json",
    });
    expect(noScope.status).toBe(403);
    const none = await yourls({ action: "expand", shorturl: "x", format: "json" });
    expect(none.status).toBe(403);
  });

  it("answers an unknown action like YOURLS", async () => {
    const res = await yourls({ action: "version", signature: write, format: "json" });
    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toEqual({
      errorCode: 400,
      message: 'Unknown or missing "action" parameter',
    });
  });

  it("does not support jsonp", async () => {
    const res = await yourls({
      action: "expand",
      signature: write,
      shorturl: "x",
      format: "jsonp",
    });
    expect(res.status).toBe(400);
  });

  it("adds http:// to a URL without a scheme, like YOURLS", async () => {
    const res = await yourls({
      action: "shorturl",
      signature: write,
      url: "example.com/page",
      keyword: "noscheme",
      format: "json",
    });
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toMatchObject({
      status: "success",
      url: { keyword: "noscheme", url: "http://example.com/page" },
    });
    const bad = await yourls({
      action: "shorturl",
      signature: write,
      url: "javascript:alert(1)",
      format: "json",
    });
    expect(await jsonOf(bad)).toMatchObject({ code: "error:nourl" });
  });

  it("checks the token before the action", async () => {
    const none = await yourls({ format: "json" });
    expect(none.status).toBe(403);
    expect(await jsonOf(none)).toEqual({ message: "Please log in", errorCode: 403 });
    const wrong = await yourls({ action: "nope", signature: "clck_wrong", format: "json" });
    expect(wrong.status).toBe(403);
    // With a valid token of any scope, an unknown action gets the YOURLS answer.
    const readOnly = await token(aId, ["links:read"]);
    const unknown = await yourls({ action: "nope", signature: readOnly, format: "json" });
    expect(unknown.status).toBe(400);
    // A name of an object property is not an action.
    for (const action of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const res = await yourls({ action, signature: readOnly, format: "json" });
      expect(res.status, action).toBe(400);
    }
  });

  it("refuses a POST body over 16 KB before it reads the parameters", async () => {
    const body = new URLSearchParams({
      action: "shorturl",
      signature: write,
      url: "https://example.com/big",
      format: "json",
      pad: "x".repeat(17 * 1024),
    }).toString();
    const post = (init: RequestInit) =>
      exports.default.fetch(`${A}/yourls-api.php`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        ...init,
      });
    const res = await post({ body });
    expect(res.status).toBe(413);
    // The same without a Content-Length header (a stream).
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    const streamed = await post({ body: stream, duplex: "half" } as RequestInit);
    expect(streamed.status).toBe(413);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first<number>("n");
    expect(n).toBe(0);
  });
});

/** A fixed time, so the `timestamp` of a fixture is known. */
const at = (day: number, h: number) => Date.UTC(2024, 0, day, h, 4, 5);

const T = dayOf(Date.now());

/** Clicks of each seeded link (Q51): offset + link_totals + raw clicks after rollup_day. */
const CLICKS = { abc: 5 + 10 + 2 + 2, def: 1, ghi: 3 };

describe("YOURLS-compatible stats actions", () => {
  let reader: string;
  let abc: number;

  beforeEach(async () => {
    await resetDb();
    aId = await seedDomain({ hostname: "a.example.net" });
    bId = await seedDomain({ hostname: "b.example.net" });
    reader = await token(aId, ["stats:read"]);
    abc = await seedLink(aId, "abc", "https://example.com/a");
    const def = await seedLink(aId, "def", "https://example.com/d");
    const ghi = await seedLink(aId, "ghi", "https://example.com/g");
    const del = await seedLink(aId, "del", "https://example.com/x", { deleted_at: Date.now() });
    const other = await seedLink(bId, "abc", "https://example.com/b");
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE links SET title = 'A & <B>', imported_click_offset = 5, created_at = ? WHERE id = ?",
      ).bind(at(2, 3), abc),
      env.DB.prepare("UPDATE links SET created_at = ? WHERE id = ?").bind(at(3, 3), def),
      env.DB.prepare("UPDATE links SET created_at = ? WHERE id = ?").bind(at(4, 3), ghi),
      env.DB.prepare(
        `INSERT INTO link_totals (domain_id, link_id, clicks, bots, imported, imported_bots)
         VALUES (?1, ?2, 10, 3, 2, 1), (?1, ?3, 1, 0, 0, 0), (?1, ?4, 100, 0, 0, 0),
                (?5, ?6, 50, 0, 0, 0)`,
      ).bind(aId, abc, def, del, bId, other),
    ]);
    await setRollupDay(aId, T - 1);
    await addClicks([
      // Rolled up already (in link_totals): never counted again.
      ...new Array(4).fill(0).map(() => ({ domainId: aId, linkId: abc, day: T - 1 })),
      // Today, after rollup_day: counted, without the bot click.
      { domainId: aId, linkId: abc, day: T },
      { domainId: aId, linkId: abc, day: T },
      { domainId: aId, linkId: abc, day: T, isBot: true },
      { domainId: aId, linkId: ghi, day: T },
      { domainId: aId, linkId: ghi, day: T },
      { domainId: aId, linkId: ghi, day: T },
      { domainId: aId, linkId: del, day: T },
      { domainId: bId, linkId: other, day: T },
    ]);
  });

  const ABC = {
    shorturl: "https://a.example.net/abc",
    url: "https://example.com/a",
    title: "A & <B>",
    timestamp: "2024-01-02 03:04:05",
    clicks: CLICKS.abc,
  };
  const DEF = {
    shorturl: "https://a.example.net/def",
    url: "https://example.com/d",
    title: "",
    timestamp: "2024-01-03 03:04:05",
    clicks: CLICKS.def,
  };
  const GHI = {
    shorturl: "https://a.example.net/ghi",
    url: "https://example.com/g",
    title: "",
    timestamp: "2024-01-04 03:04:05",
    clicks: CLICKS.ghi,
  };
  const TOTALS = { total_links: 3, total_clicks: CLICKS.abc + CLICKS.def + CLICKS.ghi };
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const ABC_XML =
    "<shorturl>https://a.example.net/abc</shorturl><url>https://example.com/a</url>" +
    `<title>A &#38; &#60;B&#62;</title><timestamp>2024-01-02 03:04:05</timestamp><clicks>${CLICKS.abc}</clicks>`;

  async function text(
    params: Record<string, string>,
  ): Promise<{ status: number; type: string; body: string }> {
    const res = await yourls({ signature: reader, ...params });
    return {
      status: res.status,
      type: res.headers.get("Content-Type") ?? "",
      body: await res.text(),
    };
  }

  it("url-stats in each format", async () => {
    for (const shorturl of ["abc", "https://a.example.net/abc", "ABC"]) {
      const json = await text({ action: "url-stats", shorturl, format: "json" });
      expect(json.status).toBe(200);
      expect(json.type).toBe("application/json; charset=utf-8");
      expect(json.body).toBe(JSON.stringify({ statusCode: 200, message: "success", link: ABC }));
    }
    const xml = await text({ action: "url-stats", shorturl: "abc" });
    expect(xml.type).toBe("application/xml; charset=utf-8");
    expect(xml.body).toBe(
      `${XML_HEAD}<root><statusCode>200</statusCode><message>success</message><link>${ABC_XML}</link></root>\n`,
    );
    const simple = await text({ action: "url-stats", shorturl: "abc", format: "simple" });
    expect(simple).toEqual({
      status: 200,
      type: "text/plain; charset=utf-8",
      body: "Need either XML or JSON format for stats",
    });
  });

  it("url-stats gives 404 for an unknown, deleted, or other domain's slug", async () => {
    for (const shorturl of ["nope", "del", "", "https://b.example.net/abc"]) {
      const json = await text({ action: "url-stats", shorturl, format: "json" });
      expect(json.status, shorturl).toBe(404);
      expect(json.body).toBe('{"statusCode":404,"message":"Error: short URL not found"}');
    }
    const xml = await text({ action: "url-stats", shorturl: "nope", format: "xml" });
    expect(xml.status).toBe(404);
    expect(xml.body).toBe(
      `${XML_HEAD}<root><statusCode>404</statusCode><message>Error: short URL not found</message></root>\n`,
    );
    const simple = await text({ action: "url-stats", shorturl: "nope", format: "simple" });
    expect(simple.status).toBe(404);
    expect(simple.body).toBe("Need either XML or JSON format for stats");
  });

  it("db-stats in each format", async () => {
    const json = await text({ action: "db-stats", format: "json" });
    expect(json.status).toBe(200);
    expect(json.body).toBe(
      JSON.stringify({ "db-stats": TOTALS, statusCode: 200, message: "success" }),
    );
    const xml = await text({ action: "db-stats" });
    expect(xml.body).toBe(
      `${XML_HEAD}<root><db-stats><total_links>3</total_links><total_clicks>${TOTALS.total_clicks}</total_clicks></db-stats><statusCode>200</statusCode><message>success</message></root>\n`,
    );
    const simple = await text({ action: "db-stats", format: "simple" });
    expect(simple.body).toBe("Need either XML or JSON format for stats");
  });

  it("stats in each format", async () => {
    const json = await text({ action: "stats", filter: "top", limit: "3", format: "json" });
    expect(json.status).toBe(200);
    expect(json.body).toBe(
      JSON.stringify({
        links: { link_1: ABC, link_2: GHI, link_3: DEF },
        stats: TOTALS,
        statusCode: 200,
        message: "success",
      }),
    );
    const xml = await text({ action: "stats", limit: "1" });
    expect(xml.body).toBe(
      `${XML_HEAD}<root><links><link_1>${ABC_XML}</link_1></links><stats><total_links>3</total_links><total_clicks>${TOTALS.total_clicks}</total_clicks></stats><statusCode>200</statusCode><message>success</message></root>\n`,
    );
    const simple = await text({ action: "stats", limit: "1", format: "simple" });
    expect(simple.body).toBe("Need either XML or JSON format for stats");
  });

  it("stats: each filter, limit, and start", async () => {
    const links = async (params: Record<string, string>) => {
      const res = await yourls({ action: "stats", signature: reader, format: "json", ...params });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        links?: Record<string, { shorturl: string }>;
        stats: unknown;
      };
      expect(body.stats).toEqual(TOTALS);
      return body.links === undefined
        ? undefined
        : Object.entries(body.links).map(([k, v]) => `${k}:${v.shorturl.split("/").pop()}`);
    };
    expect(await links({ filter: "top", limit: "10" })).toEqual([
      "link_1:abc",
      "link_2:ghi",
      "link_3:def",
    ]);
    expect(await links({ filter: "bottom", limit: "10" })).toEqual([
      "link_1:def",
      "link_2:ghi",
      "link_3:abc",
    ]);
    expect(await links({ filter: "last", limit: "10" })).toEqual([
      "link_1:ghi",
      "link_2:def",
      "link_3:abc",
    ]);
    for (const filter of ["rand", "random"]) {
      const got = await links({ filter, limit: "10" });
      expect(got?.map((l) => l.split(":")[0])).toEqual(["link_1", "link_2", "link_3"]);
      expect(got?.map((l) => l.split(":")[1]).sort()).toEqual(["abc", "def", "ghi"]);
    }
    // Another filter means top, as in YOURLS.
    expect(await links({ filter: "nope", limit: "1" })).toEqual(["link_1:abc"]);
    expect(await links({ limit: "1" })).toEqual(["link_1:abc"]);
    // start is the offset. The keys start at link_1 on every page.
    expect(await links({ filter: "top", limit: "2", start: "1" })).toEqual([
      "link_1:ghi",
      "link_2:def",
    ]);
    expect(await links({ filter: "last", limit: "1", start: "2" })).toEqual(["link_1:abc"]);
    // No links key: no limit, limit 0 or below, a limit that is not a number, or an empty page.
    for (const params of [
      {},
      { limit: "0" },
      { limit: "-3" },
      { limit: "x" },
      { limit: "5", start: "3" },
    ] as Record<string, string>[]) {
      expect(await links(params), JSON.stringify(params)).toBeUndefined();
    }
    // PHP intval(): leading digits count, and a negative start is 0.
    expect(await links({ limit: "1abc", start: "-4" })).toEqual(["link_1:abc"]);
  });

  it("stats: limit is at most 100 (Q51)", async () => {
    await env.DB.prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 110)
       INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       SELECT ?1, 'm' || i, 'https://example.com/m/' || i, 301, ?2, ?2 FROM seq`,
    )
      .bind(aId, Date.now())
      .run();
    const res = await yourls({ action: "stats", signature: reader, limit: "500", format: "json" });
    const body = (await res.json()) as {
      links: Record<string, unknown>;
      stats: { total_links: number };
    };
    expect(Object.keys(body.links)).toHaveLength(100);
    expect(body.stats.total_links).toBe(113);
  });

  it("stats with filter=top reads no click of a day that is rolled up", async () => {
    // 400 more raw clicks of yesterday: rolled up, still kept for 90 days.
    await addClicks(new Array(400).fill(0).map(() => ({ domainId: aId, linkId: abc, day: T - 1 })));
    const meter = readMeter();
    const res = await handleRequest(
      new Request(
        `${A}/yourls-api.php?${new URLSearchParams({ action: "stats", filter: "top", limit: "10", signature: reader, format: "json" })}`,
      ),
      { ...env, DB: meter.db } as AppEnv,
      createExecutionContext(),
    );
    const body = (await res.json()) as {
      links: Record<string, { clicks: number }>;
      stats: unknown;
    };
    expect(body.links.link_1?.clicks).toBe(CLICKS.abc);
    expect(body.stats).toEqual(TOTALS);
    // The links (5), their link_totals rows, today's 9 raw clicks, and the token: far
    // fewer than the 404 raw clicks of yesterday.
    expect(meter.rowsRead).toBeLessThan(100);
  });

  it("answers no ip key in any action or format", async () => {
    const write = await token(aId, ["links:write", "links:read", "stats:read"]);
    for (const format of ["json", "xml"]) {
      for (const params of [
        { action: "url-stats", shorturl: "abc" },
        { action: "url-stats", shorturl: "nope" },
        { action: "stats", limit: "10" },
        { action: "db-stats" },
        { action: "expand", shorturl: "abc" },
        { action: "shorturl", url: "https://example.com/a" },
        { action: "shorturl", url: "https://example.com/new", keyword: "new1" },
      ] as Record<string, string>[]) {
        const body = await (await yourls({ signature: write, format, ...params })).text();
        expect(body).not.toMatch(/"ip"|<ip>/);
      }
    }
  });

  it("gives the same clicks in shorturl for a URL that exists (Q51)", async () => {
    const write = await token(aId, ["links:write"]);
    const res = await yourls({
      action: "shorturl",
      signature: write,
      url: "https://example.com/a",
      format: "json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; url: { keyword: string; clicks: number } };
    expect(body.code).toBe("error:url");
    expect(body.url).toMatchObject({ keyword: "abc", clicks: CLICKS.abc });
  });

  it("needs links:read or stats:read for the stats actions (spec section 11 and 17)", async () => {
    const writeOnly = await token(aId, ["links:write"]);
    const linksRead = await token(aId, ["links:read"]);
    const tokB = await token(bId, ["links:read", "stats:read", "links:write"]);
    for (const params of [
      { action: "url-stats", shorturl: "abc" },
      { action: "stats", limit: "1" },
      { action: "db-stats" },
    ] as (Record<string, string> & { action: string })[]) {
      const ask = (signature: string) => yourls({ signature, format: "json", ...params });
      const refused = await ask(writeOnly);
      expect(refused.status, params.action).toBe(403);
      expect(await refused.json()).toEqual({
        message: "Invalid username or password",
        errorCode: 403,
      });
      expect((await ask(tokB)).status, params.action).toBe(403);
      expect((await ask(linksRead)).status, params.action).toBe(200);
      expect((await ask(reader)).status, params.action).toBe(200);
    }
    // expand keeps links:read only (Phase 1, Q9).
    const expandRes = await yourls({
      action: "expand",
      shorturl: "abc",
      signature: reader,
      format: "json",
    });
    expect(expandRes.status).toBe(403);
  });
});
