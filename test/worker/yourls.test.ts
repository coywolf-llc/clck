import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import { resetDb, seedDomain } from "./helpers/db";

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
    const res = await yourls({ action: "stats", signature: write, format: "json" });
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
});
