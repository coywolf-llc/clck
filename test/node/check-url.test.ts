import { describe, expect, it } from "vitest";
import {
  CHECK_URL_MAX,
  CHECK_URL_REASONS,
  type CheckUrlResult,
  checkRequestUrl,
} from "../../shared/check-url";
import {
  type CheckAnswer,
  type Classified,
  classify,
  FAILED_REASONS,
  HEALTH_REASONS,
  nextHealth,
} from "../../shared/health";
import { LOCAL_SUFFIXES, publicHostProblem } from "../../shared/public-host";
import { checkWebhookUrl, type WebhookUrlProblem } from "../../shared/webhook-url";
import { INSTALL_HOSTS, WEBHOOK_URL_CASES } from "../fixtures/webhook-url";

/**
 * What a link check makes of a webhook URL case. The host rules are the same (both use
 * shared/public-host.ts). The other rules differ on purpose: a link check takes `http`, a
 * fragment, and a URL of up to 8,192 characters.
 */
function expected(
  url: string,
  webhook: { ok: true; url: string; host: string } | { ok: false; code: WebhookUrlProblem },
): CheckUrlResult {
  if (webhook.ok) return { ok: true, url: webhook.url, host: webhook.host };
  const parsed = (() => {
    try {
      return new URL(url.trim());
    } catch {
      return null;
    }
  })();
  switch (webhook.code) {
    case "invalid":
      return { ok: false, reason: "invalid" };
    case "not_https":
      return parsed?.protocol === "http:"
        ? { ok: true, url: parsed.href, host: parsed.hostname }
        : { ok: false, reason: "scheme" };
    case "user_info":
      return { ok: false, reason: "user_info" };
    case "port":
      return { ok: false, reason: "port" };
    case "fragment":
    case "too_long":
      return { ok: true, url: parsed?.href ?? "", host: parsed?.hostname ?? "" };
    case "install_host":
      return { ok: false, reason: "own_host" };
    default:
      return { ok: false, reason: "not_public" };
  }
}

describe("the URL rules of a link check (Q112)", () => {
  it.each(WEBHOOK_URL_CASES.map((c) => [c.url.slice(0, 80), c] as const))(
    "webhook case %s",
    (_, c) => {
      expect(checkRequestUrl(c.url, INSTALL_HOSTS)).toEqual(expected(c.url, c.expect));
    },
  );

  it("takes http and https on their default ports only", () => {
    expect(checkRequestUrl("http://example.com/a?b=1", INSTALL_HOSTS)).toEqual({
      ok: true,
      url: "http://example.com/a?b=1",
      host: "example.com",
    });
    // The parser drops the default port of the scheme.
    expect(checkRequestUrl("http://example.com:80/", INSTALL_HOSTS)).toMatchObject({ ok: true });
    expect(checkRequestUrl("https://example.com:443/", INSTALL_HOSTS)).toMatchObject({
      ok: true,
      url: "https://example.com/",
    });
    for (const url of [
      "http://example.com:443/",
      "https://example.com:80/",
      "http://example.com:8080/",
      "https://example.com:22/",
      "http://example.com:6379/",
      "https://example.com:0/",
    ]) {
      expect(checkRequestUrl(url, INSTALL_HOSTS), url).toEqual({ ok: false, reason: "port" });
    }
    for (const url of [
      "ftp://example.com/",
      "file:///etc/passwd",
      "data:text/plain,x",
      "ws://example.com/",
    ]) {
      expect(checkRequestUrl(url, INSTALL_HOSTS), url).toEqual({ ok: false, reason: "scheme" });
    }
    expect(checkRequestUrl("http://user:pw@example.com/", INSTALL_HOSTS)).toEqual({
      ok: false,
      reason: "user_info",
    });
  });

  it("never requests a hostname of the install, in any case or with a dot at the end", () => {
    expect(checkRequestUrl("http://LINKS.example.com/slug", INSTALL_HOSTS)).toEqual({
      ok: false,
      reason: "own_host",
    });
    expect(checkRequestUrl("https://clck.example.org/x", [" CLCK.Example.org. "])).toEqual({
      ok: false,
      reason: "own_host",
    });
    // A subdomain is another host. A dot at the end is refused before the own hosts.
    expect(checkRequestUrl("https://a.links.example.com/", INSTALL_HOSTS)).toMatchObject({
      ok: true,
    });
    expect(checkRequestUrl("https://links.example.com./", INSTALL_HOSTS)).toEqual({
      ok: false,
      reason: "not_public",
    });
  });

  it("refuses every local name and IP address form as not public", () => {
    for (const suffix of LOCAL_SUFFIXES) {
      expect(checkRequestUrl(`http://a.${suffix}/`), suffix).toEqual({
        ok: false,
        reason: "not_public",
      });
    }
    for (const host of [
      "127.0.0.1",
      "0x7f.1",
      "2130706433",
      "[::1]",
      "169.254.169.254",
      "localhost",
      "a..b",
    ]) {
      expect(checkRequestUrl(`http://${host}/`), host).toEqual({ ok: false, reason: "not_public" });
    }
  });

  it("takes a URL up to its length limit", () => {
    const base = "https://example.com/";
    const at = `${base}${"a".repeat(CHECK_URL_MAX - base.length)}`;
    expect(checkRequestUrl(at)).toMatchObject({ ok: true });
    expect(checkRequestUrl(`${at}a`)).toEqual({ ok: false, reason: "too_long" });
    for (const value of [null, undefined, 42, {}, "", "   "]) {
      expect(checkRequestUrl(value)).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("uses the host rules of the webhook URLs, from one file (shared/public-host.ts)", () => {
    const hostCodes = new Set<string>([
      "ip_address",
      "trailing_dot",
      "empty_label",
      "no_dot",
      "bad_name",
      "local_name",
      "install_host",
    ]);
    let n = 0;
    for (const c of WEBHOOK_URL_CASES) {
      if (c.expect.ok || !hostCodes.has(c.expect.code)) continue;
      expect(publicHostProblem(new URL(c.url).hostname, INSTALL_HOSTS), c.url).toBe(c.expect.code);
      expect(checkWebhookUrl(c.url, INSTALL_HOSTS)).toMatchObject({
        ok: false,
        code: c.expect.code,
      });
      n += 1;
    }
    expect(n).toBeGreaterThan(40);
  });
});

describe("classify() of a link check (Q111)", () => {
  const rows: [string, CheckAnswer, Classified][] = [
    ["200", { status: 200 }, { outcome: "ok", code: 200, reason: null }],
    ["204", { status: 204 }, { outcome: "ok", code: 204, reason: null }],
    ["299", { status: 299 }, { outcome: "ok", code: 299, reason: null }],
    ["404", { status: 404 }, { outcome: "failed", code: 404, reason: null }],
    ["410", { status: 410 }, { outcome: "failed", code: 410, reason: null }],
    ["500", { status: 500 }, { outcome: "failed", code: 500, reason: null }],
    ["502", { status: 502 }, { outcome: "failed", code: 502, reason: null }],
    ["503", { status: 503 }, { outcome: "failed", code: 503, reason: null }],
    ["599", { status: 599 }, { outcome: "failed", code: 599, reason: null }],
    ["no answer", { reason: "network" }, { outcome: "failed", code: null, reason: "network" }],
    ["time limit", { reason: "timeout" }, { outcome: "failed", code: null, reason: "timeout" }],
    [
      "too many hops",
      { reason: "redirects" },
      { outcome: "failed", code: null, reason: "redirects" },
    ],
    ["401", { status: 401 }, { outcome: "unknown", code: 401, reason: null }],
    ["403", { status: 403 }, { outcome: "unknown", code: 403, reason: null }],
    ["405", { status: 405 }, { outcome: "unknown", code: 405, reason: null }],
    ["406", { status: 406 }, { outcome: "unknown", code: 406, reason: null }],
    ["429", { status: 429 }, { outcome: "unknown", code: 429, reason: null }],
    ["451", { status: 451 }, { outcome: "unknown", code: 451, reason: null }],
    ["400", { status: 400 }, { outcome: "unknown", code: 400, reason: null }],
    ["304", { status: 304 }, { outcome: "unknown", code: 304, reason: null }],
    ["100", { status: 100 }, { outcome: "unknown", code: 100, reason: null }],
    [
      "a hop to a private host",
      { reason: "not_public" },
      { outcome: "unknown", code: null, reason: "not_public" },
    ],
    ["a hop to a port", { reason: "port" }, { outcome: "unknown", code: null, reason: "port" }],
    [
      "a hop to the install",
      { reason: "own_host" },
      { outcome: "unknown", code: null, reason: "own_host" },
    ],
    ["a hop to ftp:", { reason: "scheme" }, { outcome: "unknown", code: null, reason: "scheme" }],
    ["a status out of range", { status: 999 }, { outcome: "unknown", code: null, reason: null }],
    ["not a whole number", { status: 200.5 }, { outcome: "unknown", code: null, reason: null }],
  ];

  it.each(rows)("%s", (_, answer, result) => {
    expect(classify(answer)).toEqual(result);
  });

  it("has a row for every reason", () => {
    for (const reason of HEALTH_REASONS) {
      const r = classify({ reason });
      expect(r.reason, reason).toBe(reason);
      expect(r.outcome).toBe(
        (FAILED_REASONS as readonly string[]).includes(reason) ? "failed" : "unknown",
      );
    }
    expect(HEALTH_REASONS).toEqual([...FAILED_REASONS, ...CHECK_URL_REASONS]);
    // A reason that is not known is never stored.
    expect(classify({ reason: "body text" as never })).toEqual({
      outcome: "unknown",
      code: null,
      reason: null,
    });
  });

  it("makes a link broken after two failed checks in a row, never after one", () => {
    expect(nextHealth(0, "failed")).toEqual({ status: "failing", fails: 1 });
    expect(nextHealth(1, "failed")).toEqual({ status: "broken", fails: 2 });
    expect(nextHealth(2, "failed")).toEqual({ status: "broken", fails: 3 });
    expect(nextHealth(1, "ok")).toEqual({ status: "ok", fails: 0 });
    expect(nextHealth(5, "unknown")).toEqual({ status: "unknown", fails: 0 });
    // 404 then 200 is ok.
    const first = nextHealth(0, classify({ status: 404 }).outcome);
    expect(nextHealth(first.fails, classify({ status: 200 }).outcome)).toEqual({
      status: "ok",
      fails: 0,
    });
  });
});
