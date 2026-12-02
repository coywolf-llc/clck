import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLICK_THRESHOLDS, parseWebhookEvents, WEBHOOK_EVENTS } from "../../shared/webhook-events";
import {
  checkWebhookUrl,
  LOCAL_SUFFIXES,
  sameZoneHost,
  WEBHOOK_URL_TEXT,
} from "../../shared/webhook-url";
import { INSTALL_HOSTS, WEBHOOK_URL_CASES } from "../fixtures/webhook-url";

describe("webhook URL rules (Q85)", () => {
  it.each(WEBHOOK_URL_CASES.map((c) => [c.url.slice(0, 80), c] as const))("%s", (_, c) => {
    const result = checkWebhookUrl(c.url, INSTALL_HOSTS);
    if (c.expect.ok) {
      expect(result).toEqual(c.expect);
    } else {
      expect(result).toEqual({
        ok: false,
        code: c.expect.code,
        message: WEBHOOK_URL_TEXT[c.expect.code],
      });
    }
  });

  it("names the install hostname whose zone a URL seems to share, for the warning of the form (W5)", () => {
    const hosts = ["go.example.com", "clck.io", "links.shop.co.uk"];
    expect(sameZoneHost("https://hooks.example.com/in", hosts)).toBe("go.example.com");
    expect(sameZoneHost("https://a.b.EXAMPLE.com/", hosts)).toBe("go.example.com");
    expect(sameZoneHost("https://example.com/", hosts)).toBe("go.example.com");
    expect(sameZoneHost("https://api.clck.io/h", hosts)).toBe("clck.io");
    expect(sameZoneHost("https://hooks.shop.co.uk/", hosts)).toBe("links.shop.co.uk");
    // Another owner under the same registry name, and other zones: no warning.
    expect(sameZoneHost("https://other.co.uk/", hosts)).toBeNull();
    expect(sameZoneHost("https://hooks.zapier.com/", hosts)).toBeNull();
    expect(sameZoneHost("https://example.org/", hosts)).toBeNull();
    expect(sameZoneHost("https://notexample.com/", hosts)).toBeNull();
    expect(sameZoneHost("not a url", hosts)).toBeNull();
    expect(sameZoneHost("", hosts)).toBeNull();
    expect(sameZoneHost(undefined, hosts)).toBeNull();
    expect(sameZoneHost("https://hooks.example.com/", [])).toBeNull();
  });

  it("has a case for every rule and every local ending", () => {
    const codes = new Set(WEBHOOK_URL_CASES.flatMap((c) => (c.expect.ok ? [] : [c.expect.code])));
    expect([...codes].sort()).toEqual(Object.keys(WEBHOOK_URL_TEXT).sort());
    for (const suffix of LOCAL_SUFFIXES) {
      if (suffix === "localhost") continue;
      const found = WEBHOOK_URL_CASES.some(
        (c) => !c.expect.ok && new URL(c.url).hostname.endsWith(`.${suffix}`),
      );
      expect(found, `a case that ends in .${suffix}`).toBe(true);
    }
  });

  it("refuses values that are not text", () => {
    for (const value of [null, undefined, 42, {}, ["https://hooks.example.com/"]]) {
      expect(checkWebhookUrl(value)).toMatchObject({ ok: false, code: "invalid" });
    }
  });

  it("checks the URL that the parser made, which is the URL that is stored and sent", () => {
    // Every good URL is its own parser form, so checking it again gives the same result.
    for (const c of WEBHOOK_URL_CASES) {
      if (!c.expect.ok) continue;
      expect(checkWebhookUrl(c.expect.url, INSTALL_HOSTS)).toEqual(c.expect);
    }
  });
});

describe("webhook events", () => {
  it("parses the subscribed events in a fixed order, each one time", () => {
    expect(parseWebhookEvents(["links.deleted", "links.created", "links.deleted"])).toEqual([
      "links.created",
      "links.deleted",
    ]);
    expect(parseWebhookEvents([])).toBeNull();
    expect(parseWebhookEvents(["webhook.test"])).toBeNull();
    expect(parseWebhookEvents(["links.created", "clicks"])).toBeNull();
    expect(parseWebhookEvents("links.created")).toBeNull();
    expect(WEBHOOK_EVENTS).toEqual([
      "links.created",
      "links.updated",
      "links.deleted",
      "link.click_threshold",
    ]);
    expect(CLICK_THRESHOLDS).toEqual([100, 1_000, 10_000, 100_000, 1_000_000]);
  });
});

/** Every .ts file under a folder. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** A source text without its comments (and without the rest of a line after `//`). */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("webhook sources", () => {
  it("only src/webhooks/deliver.ts calls fetch( in src/webhooks/ and src/cron/", () => {
    const callers: string[] = [];
    for (const file of [...files(join("src", "webhooks")), ...files(join("src", "cron"))]) {
      const source = code(readFileSync(file, "utf8"));
      if (/(^|[^\w.])fetch\s*\(/m.test(source)) callers.push(file);
    }
    expect(callers).toEqual([join("src", "webhooks", "deliver.ts")]);
  });

  it("only src/webhooks/events.ts builds a body, and it never gets a request", () => {
    for (const file of files("src")) {
      const source = code(readFileSync(file, "utf8"));
      if (file === join("src", "webhooks", "events.ts")) {
        expect(source).toContain("export function renderBody(");
        // No request, no headers, no click values reach the body.
        expect(source).not.toMatch(/\bRequest\b|\.headers\b|\breferrer\b|\bcountry\b|\bnote:/);
      } else {
        expect(source, file).not.toMatch(/function renderBody\(|function eventLink\(/);
      }
    }
  });
});
