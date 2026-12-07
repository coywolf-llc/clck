import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { SHARE_BODY_MAX, SHARE_LAUNCH_META } from "../../src/routes/admin-shell";
import { resetDb, seedDomain } from "./helpers/db";

/**
 * The share target of the installed app (docs/spec.md section 12, "Share to CLCK"): a form
 * `POST` of `/admin/share` gets the admin shell with what was shared, and the mark of a share
 * that the browser itself started. Only that mark lets the share screen make a link with no tap.
 */

const PRIMARY = "https://links.example.com";
const SHARE = `${PRIMARY}/admin/share`;
const FORM = "application/x-www-form-urlencoded";
/** A title that tries to leave the attribute and the head. */
const SHARED = {
  title: `A "title" with <script>alert(1)</script> & 'quotes'`,
  text: "Look https://example.com/?utm_source=x",
  url: "",
};

function load(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  return handleRequest(
    new Request(url, { redirect: "manual", ...init }),
    env,
    createExecutionContext(),
  );
}

function post(site: string | null, body = new URLSearchParams(SHARED).toString()) {
  const headers: Record<string, string> = { "Content-Type": FORM };
  if (site !== null) headers["Sec-Fetch-Site"] = site;
  return load(SHARE, { method: "POST", headers, body });
}

/** The shared fields in the shell, as the share screen reads them, or null. */
function sharedIn(html: string): unknown {
  const m = /<meta name="clck-share" content="([^"]*)">/.exec(html);
  if (!m?.[1]) return null;
  const text = m[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  return JSON.parse(text);
}

describe("the share target", () => {
  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    await seedDomain({ hostname: "two.example.net" });
  });

  it("gives a share that the browser started the shell with the share and the mark, kept out of every cache", async () => {
    const res = await post("none");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const html = await res.text();
    expect(html).toContain(`${SHARE_LAUNCH_META}</head>`);
    expect(html.split(SHARE_LAUNCH_META)).toHaveLength(2);
    expect(sharedIn(html)).toEqual(SHARED);
    // Every value is escaped: the shared text adds no element.
    expect(html).not.toContain("<script>alert");
    expect(html.split("<meta name=").length).toBe(
      (await (await load(`${PRIMARY}/admin/links`)).text()).split("<meta name=").length + 2,
    );
  });

  it("never marks a share that a page or another site sent", async () => {
    for (const site of ["cross-site", "same-site", "same-origin", null]) {
      const res = await post(site);
      expect(res.status, String(site)).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html, String(site)).not.toContain("clck-share-launch");
      // The screen still shows what was shared, and asks first.
      expect(sharedIn(html), String(site)).toEqual(SHARED);
    }
  });

  it("never marks a GET, also from outside the browser and with a query", async () => {
    // A link that a person taps in another app is a GET with `none`, also after redirects.
    const query = `${SHARE}?${new URLSearchParams(SHARED).toString()}`;
    for (const url of [query, SHARE]) {
      const res = await load(url, { headers: { "Sec-Fetch-Site": "none" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html).not.toContain("clck-share-launch");
      expect(sharedIn(html)).toBeNull();
    }
    const head = await load(SHARE, { method: "HEAD", headers: { "Sec-Fetch-Site": "none" } });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const other = await load(`${PRIMARY}/admin/links?text=https%3A%2F%2Fexample.com`, {
      headers: { "Sec-Fetch-Site": "none" },
    });
    expect(other.headers.get("Cache-Control")).toBe("no-cache");
    expect(await other.text()).not.toContain("clck-share");
  });

  it("refuses a body that is not a form or that is too large, and a POST of another admin page", async () => {
    const json = await load(SHARE, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "none" },
      body: JSON.stringify(SHARED),
    });
    expect(json.status).toBe(415);
    const big = await post("none", `text=${"a".repeat(SHARE_BODY_MAX)}`);
    expect(big.status).toBe(413);
    expect(await big.text()).not.toContain("clck-share");
    const other = await load(`${PRIMARY}/admin/links`, {
      method: "POST",
      headers: { "Content-Type": FORM, "Sec-Fetch-Site": "none" },
      body: "url=https%3A%2F%2Fexample.com",
    });
    expect(other.status).toBe(405);
  });

  it("sends a share on another domain to the primary domain", async () => {
    const res = await load(SHARE.replace(PRIMARY, "https://two.example.net"), {
      method: "POST",
      headers: { "Content-Type": FORM, "Sec-Fetch-Site": "none" },
      body: new URLSearchParams(SHARED).toString(),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(SHARE);
  });
});
