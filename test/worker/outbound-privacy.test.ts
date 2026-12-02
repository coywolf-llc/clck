import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_DOCUMENT_USER_AGENT,
  HEALTH_USER_AGENT,
  SAFE_BROWSING_USER_AGENT,
  sendOutbound,
} from "../../src/outbound/fetch";
import { WORKERS_CLIENT_IP } from "../../src/webhooks/deliver";
import { fakeServices, redirectTo, trackedBody } from "./helpers/fake-services";

/**
 * The one sender of the Phase 4 requests to other hosts (src/outbound/fetch.ts,
 * docs/plan-phase-4.md, Task 7): fixed headers only, `GET`, `redirect: "manual"`, a time limit,
 * and the body not read. Spec section 17: no request to another host has an IP value.
 */

/** The values of a visitor's request that must never reach another host. */
const VISITOR = {
  ip: "198.51.100.23",
  ipv6: "2001:db8::77",
  cookie: "clck_session=visitor-session-cookie",
  authorization: "Bearer clck_visitor_token_value",
  referer: "https://private.example.org/secret-page",
  ua: "Mozilla/5.0 (Visitor Browser)",
};

/** A request as it reaches the Worker, with every header that can carry a person's data. */
function incomingRequest(): Request {
  return new Request("https://links.example.com/admin/api/domains/1/links", {
    method: "POST",
    headers: {
      "CF-Connecting-IP": VISITOR.ip,
      "CF-Connecting-IPv6": VISITOR.ipv6,
      "X-Forwarded-For": `${VISITOR.ip}, 203.0.113.9`,
      "X-Real-IP": VISITOR.ip,
      "True-Client-IP": VISITOR.ip,
      Cookie: VISITOR.cookie,
      Authorization: VISITOR.authorization,
      Referer: VISITOR.referer,
      "User-Agent": VISITOR.ua,
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("requests to other hosts (src/outbound/fetch.ts)", () => {
  it("sends only the fixed headers, never a header of the request that started it", async () => {
    // The real global fetch of the runtime, replaced: the default runtime calls it.
    const seen: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response("ok");
    });
    // A route with a visitor's request in scope, as the Safe Browsing check of a save will be.
    const handler = async (request: Request) => {
      void request;
      return sendOutbound({
        kind: "health",
        url: "https://destination.example.org/page?x=1",
        timeoutMs: 5_000,
      });
    };
    const answer = await handler(incomingRequest());
    expect(answer).toEqual({ ok: true, status: 200, location: null, body: null });
    expect(seen).toHaveLength(1);
    const call = seen[0] as { url: string; init: RequestInit };
    expect(call.url).toBe("https://destination.example.org/page?x=1");
    expect(call.init.method).toBe("GET");
    expect(call.init.body).toBeUndefined();
    expect(call.init.redirect).toBe("manual");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    const headers: Record<string, string> = {};
    new Headers(call.init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    expect(headers).toEqual({
      "user-agent": HEALTH_USER_AGENT,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
      "x-real-ip": WORKERS_CLIENT_IP,
    });
    // Section 17: no value of the visitor, and no IP address but the Workers constant.
    const text = JSON.stringify({ url: call.url, headers });
    for (const value of Object.values(VISITOR)) expect(text).not.toContain(value);
    expect(text).not.toContain("203.0.113.9");
    expect(Object.values(headers).filter((v) => /\d+\.\d+\.\d+\.\d+|:.*:/.test(v))).toEqual([
      WORKERS_CLIENT_IP,
    ]);
  });

  it("sends only the fixed headers of an app's metadata document read, with no key (Phase 6)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response("{}");
    });
    const handler = async (request: Request) => {
      void request;
      return sendOutbound({
        kind: "client_document",
        url: "https://client.example.com/oauth/client.json",
        timeoutMs: 5_000,
        maxBodyBytes: 5_120,
      });
    };
    const answer = await handler(incomingRequest());
    expect(answer.ok && new TextDecoder().decode(answer.body ?? new Uint8Array())).toBe("{}");
    const call = seen[0] as { url: string; init: RequestInit };
    expect([call.init.method, call.init.redirect]).toEqual(["GET", "manual"]);
    const headers: Record<string, string> = {};
    new Headers(call.init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    expect(headers).toEqual({
      "user-agent": CLIENT_DOCUMENT_USER_AGENT,
      accept: "application/json",
      "x-real-ip": WORKERS_CLIENT_IP,
    });
    const text = JSON.stringify({ url: call.url, headers });
    for (const value of Object.values(VISITOR)) expect(text).not.toContain(value);
    // The kind has no key header: a key sends nothing.
    const keyed = await sendOutbound({
      kind: "client_document",
      url: "https://client.example.com/oauth/client.json",
      timeoutMs: 5_000,
      key: "secret",
    });
    expect(keyed).toEqual({ ok: false, code: "blocked" });
    expect(seen).toHaveLength(1);
  });

  it("does not follow a redirect: it returns the status and the Location of a 3xx only", async () => {
    const fake = fakeServices((call) =>
      call.url.endsWith("/moved")
        ? redirectTo("/next", 301, { "Set-Cookie": "tracker=1" })
        : new Response("ok", { headers: { Location: "https://ignored.example.org/" } }),
    );
    const moved = await sendOutbound(
      { kind: "health", url: "https://a.example.org/moved", timeoutMs: 5_000 },
      fake.runtime,
    );
    expect(moved).toEqual({ ok: true, status: 301, location: "/next", body: null });
    const ok = await sendOutbound(
      { kind: "health", url: "https://a.example.org/ok", timeoutMs: 5_000 },
      fake.runtime,
    );
    // A Location of an answer that is not a redirect is not read.
    expect(ok).toEqual({ ok: true, status: 200, location: null, body: null });
    expect(fake.calls.map((c) => c.redirect)).toEqual(["manual", "manual"]);
    // The Set-Cookie of the first answer is not sent with the second request.
    expect(fake.calls[1]?.headers.cookie).toBeUndefined();
  });

  it("never reads the body of an answer unless asked, and cancels it", async () => {
    const body = trackedBody();
    const fake = fakeServices(() => new Response(body.stream, { status: 200 }));
    const answer = await sendOutbound(
      { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000 },
      fake.runtime,
    );
    expect(answer).toEqual({ ok: true, status: 200, location: null, body: null });
    expect(body.state.pulled).toBe(false);
    expect(body.state.cancelled).toBe(true);
    // An error answer is not read either, also when a body is asked for.
    const errorBody = trackedBody("<h1>Not found</h1>");
    const error = await sendOutbound(
      { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000, maxBodyBytes: 1_000 },
      fakeServices(() => new Response(errorBody.stream, { status: 404 })).runtime,
    );
    expect(error).toEqual({ ok: true, status: 404, location: null, body: null });
    expect(errorBody.state.pulled).toBe(false);
  });

  it("reads the body of a 2xx answer only when asked, up to the size given", async () => {
    const small = await sendOutbound(
      { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000, maxBodyBytes: 5 },
      fakeServices(() => new Response("12345")).runtime,
    );
    expect(small.ok && new TextDecoder().decode(small.body ?? new Uint8Array())).toBe("12345");
    const large = trackedBody("123456");
    const cut = await sendOutbound(
      { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000, maxBodyBytes: 5 },
      fakeServices(() => new Response(large.stream)).runtime,
    );
    expect(cut).toEqual({ ok: false, code: "too_large" });
  });

  it("ends a request at its time limit", async () => {
    const fake = fakeServices(() => "wait");
    const started = Date.now();
    const answer = await sendOutbound(
      { kind: "health", url: "https://slow.example.org/", timeoutMs: 50 },
      fake.runtime,
    );
    expect(answer).toEqual({ ok: false, code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.calls[0]?.signal?.aborted).toBe(true);
  });

  it("turns every error into a fixed code, never a message", async () => {
    const send = (answer: "network" | "limit" | "timeout") =>
      sendOutbound(
        { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000 },
        fakeServices(() => answer).runtime,
      );
    expect(await send("network")).toEqual({ ok: false, code: "network" });
    expect(await send("limit")).toEqual({ ok: false, code: "limit" });
    expect(await send("timeout")).toEqual({ ok: false, code: "timeout" });
    const thrown = await sendOutbound(
      { kind: "health", url: "https://a.example.org/", timeoutMs: 5_000 },
      {
        fetch: () => {
          throw new Error("secret message from 198.51.100.23");
        },
      },
    );
    expect(thrown).toEqual({ ok: false, code: "network" });
  });

  it("sends a key only in the key header of its kind, and only a key of visible ASCII", async () => {
    const fake = fakeServices(() => new Response(new Uint8Array()));
    const key = "AIzaKey_0123-abc";
    const url = "https://safebrowsing.googleapis.com/v5/hashes:search?hashPrefixes=AAAAAA";
    const answer = await sendOutbound(
      { kind: "safe_browsing", url, timeoutMs: 2_000, key, maxBodyBytes: 1_024 },
      fake.runtime,
    );
    expect(answer).toMatchObject({ ok: true, status: 200, location: null });
    expect(fake.calls[0]?.headers).toEqual({
      "user-agent": SAFE_BROWSING_USER_AGENT,
      accept: "application/x-protobuf, application/json;q=0.5",
      "x-goog-api-key": key,
      "x-real-ip": WORKERS_CLIENT_IP,
    });
    expect(fake.calls[0]?.url).toBe(url);
    // A kind without a key header, and a key with a line break or a space: nothing is sent.
    for (const request of [
      { kind: "health" as const, key },
      { kind: "safe_browsing" as const, key: "a\r\nX-Other: 1" },
      { kind: "safe_browsing" as const, key: "with space" },
      { kind: "safe_browsing" as const, key: "" },
    ]) {
      expect(await sendOutbound({ ...request, url, timeoutMs: 2_000 }, fake.runtime)).toEqual({
        ok: false,
        code: "blocked",
      });
    }
    expect(fake.calls).toHaveLength(1);
  });

  it("sends nothing to a URL that is not http or https", async () => {
    const fake = fakeServices();
    for (const url of ["ftp://a.example.org/", "javascript:alert(1)", "/relative", "", "data:,x"]) {
      expect(
        await sendOutbound({ kind: "health", url, timeoutMs: 5_000 }, fake.runtime),
        url,
      ).toEqual({ ok: false, code: "blocked" });
    }
    expect(fake.calls).toEqual([]);
  });
});
