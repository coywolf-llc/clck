import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { DAY_MS, dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import {
  ATTEMPT_ROWS,
  GRANT_MAX,
  grantCookie,
  LINKS_COOKIE,
  linkPasswordRuntime,
} from "../../src/auth/link-password";
import { hashPassword } from "../../src/auth/password";
import { attemptRowsPerDay } from "../../src/budget";
import { readConfig } from "../../src/config";
import { findDomainById } from "../../src/db/domains";
import { PASSWORD_DAY_MAX } from "../../src/db/links";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import { FORM_CSP, PAGE_CSP } from "../../src/http/security-headers";
import { createLinks } from "../../src/links/create-many";
import { CHROME_UA, fixedSource, isolate, openLink, storedClicks } from "./helpers/clicks";
import { orphanRows, resetDb, seedDomain, seedLink } from "./helpers/db";
import { seedChannels } from "./helpers/groups";
import { readMeter } from "./helpers/reports";
import { api, memberSession, setupOwner } from "./helpers/request";

/**
 * The password form of a link on the redirect path (docs/plan-phase-4.md, Task 4, "Link
 * password", Q102 to Q105): the form, the `POST` check with its reservation, the budget gate,
 * and the lock, the cookie with its grants, the "Password correct" page, and "Unlock now".
 */

const HOST = "https://two.example.net";
const OTHER_HOST = "https://three.example.net";
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const DEST = "https://example.com/secret-place";
const PASSWORD = "correct horse battery staple";
const WRONG = "this is not the password";
const PERSON = { "User-Agent": CHROME_UA };
const MINUTE = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let domainId: number;
let otherId: number;
/** One hash of PASSWORD for the links of this file: a hash costs about 7 ms of CPU. */
let HASH: string;

beforeAll(async () => {
  HASH = await hashPassword(env as AppEnv, PASSWORD);
});

interface PostOptions {
  password?: string;
  /** The raw body, in place of `password`. */
  body?: string;
  /** Headers to add or, with null, to remove. */
  headers?: Record<string, string | null>;
  at?: number;
  env?: Record<string, unknown>;
  host?: string;
  cookie?: string;
}

/** A `POST` of the password form, as a browser sends it from the page, at a fixed time. */
async function post(path: string, o: PostOptions = {}): Promise<Response> {
  const host = o.host ?? HOST;
  const headers: Record<string, string> = {
    ...PERSON,
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: host,
    "Sec-Fetch-Site": "same-origin",
  };
  if (o.cookie) headers.Cookie = o.cookie;
  for (const [name, value] of Object.entries(o.headers ?? {})) {
    if (value === null) delete headers[name];
    else headers[name] = value;
  }
  const body = o.body ?? new URLSearchParams({ password: o.password ?? "" }).toString();
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`${host}${path}`, { method: "POST", headers, body, redirect: "manual" }),
    { ...env, ...o.env } as AppEnv,
    ctx,
    isolate(fixedSource({ now: o.at ?? NOW })),
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** A `GET` (or `HEAD`) of a short link at a fixed time, with the click written when it returns. */
function open(
  path: string,
  o: { at?: number; cookie?: string; method?: string; host?: string; env?: object } = {},
): Promise<Response> {
  return openLink(`${o.host ?? HOST}${path}`, {
    method: o.method ?? "GET",
    headers: o.cookie ? { ...PERSON, Cookie: o.cookie } : PERSON,
    env: o.env ?? {},
    recorder: isolate(fixedSource({ now: o.at ?? NOW })),
  });
}

/** The `name=value` part of the `Set-Cookie` of a response, or null. */
function cookieOf(res: Response): string | null {
  const set = res.headers.get("Set-Cookie");
  return set === null ? null : (set.split(";")[0] as string);
}

/** The grants in a cookie (`name=value`). */
function grantsOf(cookie: string): string[] {
  return cookie.slice(LINKS_COOKIE.length + 1).split("|");
}

/** A correct password for `path`, with the cookie that the browser has. Returns the new cookie. */
async function unlock(path: string, cookie?: string, at = NOW): Promise<string> {
  const res = await post(path, { password: PASSWORD, ...(cookie ? { cookie } : {}), at });
  expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
  return cookieOf(res) as string;
}

interface LockRow {
  password_fails: number;
  password_locked_until: number | null;
  password_pending: number;
  password_pending_at: number | null;
}

function lockOf(id: number): Promise<LockRow | null> {
  return env.DB.prepare(
    `SELECT password_fails, password_locked_until, password_pending, password_pending_at
     FROM links WHERE id = ?`,
  )
    .bind(id)
    .first<LockRow>();
}

async function apiRows(day = dayOf(NOW)): Promise<number> {
  return (
    (await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
      .bind(day)
      .first<number>("api_rows")) ?? 0
  );
}

/** The `href` of the one link of a page, unescaped. */
function hrefOf(html: string): string {
  const m = /<a class="button" href="([^"]*)">/.exec(html);
  if (!m) throw new Error("no link");
  return (m[1] as string)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

beforeEach(async () => {
  await resetDb();
  await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  domainId = await seedDomain({ hostname: "two.example.net" });
  otherId = await seedDomain({ hostname: "three.example.net" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  expect(await orphanRows()).toEqual([]);
});

describe("the password form (GET)", () => {
  it("is a 401 page with FORM_CSP, no-store, noindex, and no cookie, title, or destination", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    await env.DB.prepare("UPDATE links SET title = 'Secret title' WHERE slug = 'locked'").run();
    const res = await open("/locked");
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Security-Policy")).toBe(FORM_CSP);
    expect(FORM_CSP).toContain("form-action 'self'");
    expect(FORM_CSP).toContain("default-src 'none'");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("This link needs a password");
    expect(html).toContain('<form method="post">');
    expect(html).not.toMatch(/action=/i);
    expect(html).toMatch(/<label for="password">Password<\/label>/);
    expect(html).toContain('type="password"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).not.toContain("example.com");
    expect(html).not.toContain("secret-place");
    expect(html).not.toContain("Secret title");
    expect(html).not.toMatch(/<script/i);
    expect(await storedClicks()).toEqual([]);
  });

  it("has no part of the request path or query", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH, path_passthrough: 1 });
    for (const path of ['/locked/"><script>x', '/locked?x="><b>y', "/locked/abc?evil=1"]) {
      const res = await open(path);
      expect(res.status, path).toBe(401);
      const html = await res.text();
      for (const part of ["script", "<b>", "%3C", "%22", "evil", "abc", "x="]) {
        expect(html, `${path}: ${part}`).not.toContain(part);
      }
    }
  });

  it("gives the same headers to HEAD, and records no click", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const get = await open("/locked");
    const head = await open("/locked", { method: "HEAD" });
    expect(head.status).toBe(401);
    for (const name of [
      "Content-Security-Policy",
      "Cache-Control",
      "X-Robots-Tag",
      "Content-Type",
    ]) {
      expect(head.headers.get(name), name).toBe(get.headers.get(name));
    }
    expect(head.headers.get("Set-Cookie")).toBeNull();
    expect(await storedClicks()).toEqual([]);
  });

  it("gives the form to a bot too, and the not-found behavior to a gone link", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    await seedLink(domainId, "old", DEST, { password_hash: HASH, expires_at: NOW - 1 });
    const bot = await openLink(`${HOST}/locked`, {
      headers: { "User-Agent": "curl/8.7.1" },
      recorder: isolate(fixedSource({ now: NOW })),
    });
    expect(bot.status).toBe(401);
    expect((await open("/old")).status).toBe(404);
  });
});

describe("the POST of the form: requests that are refused before the check", () => {
  let verify: MockInstance<typeof linkPasswordRuntime.verify>;
  let id: number;

  beforeEach(async () => {
    id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    verify = vi.spyOn(linkPasswordRuntime, "verify");
  });

  afterEach(async () => {
    expect(verify).not.toHaveBeenCalled();
    expect(await lockOf(id)).toEqual({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 0,
      password_pending_at: null,
    });
    expect(await apiRows()).toBe(0);
  });

  it("refuses another body type with 415", async () => {
    for (const type of [
      null,
      "application/json",
      "multipart/form-data; boundary=x",
      "text/plain",
    ]) {
      const res = await post("/locked", {
        password: PASSWORD,
        headers: { "Content-Type": type },
      });
      expect(res.status, String(type)).toBe(415);
    }
  });

  it("refuses a body of more than 2 KB with 413", async () => {
    const body = `password=${"a".repeat(2_100)}`;
    expect((await post("/locked", { body })).status).toBe(413);
    // A Content-Length that says more is refused before the body is read.
    const declared = await post("/locked", { body, headers: { "Content-Length": "999999" } });
    expect(declared.status).toBe(413);
  });

  it("refuses a request without Origin, from another origin, or from another site with 403", async () => {
    const cases: Record<string, string | null>[] = [
      { Origin: null },
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { Origin: "http://two.example.net" },
      { Origin: OTHER_HOST },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "none" },
    ];
    for (const headers of cases) {
      const res = await post("/locked", { password: PASSWORD, headers });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    // Without Sec-Fetch-Site (an older browser), the same origin is enough.
    verify.mockRestore();
    const ok = await post("/locked", { password: PASSWORD, headers: { "Sec-Fetch-Site": null } });
    expect(ok.status).toBe(200);
    verify = vi.spyOn(linkPasswordRuntime, "verify");
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE links SET password_pending = 0, password_pending_at = NULL WHERE id = ?",
      ).bind(id),
      env.DB.prepare("DELETE FROM write_usage"),
    ]);
  });

  it("writes nothing and checks nothing for an empty password", async () => {
    const res = await post("/locked", { password: "" });
    expect(res.status).toBe(401);
    const missing = await post("/locked", { body: "other=1" });
    expect(missing.status).toBe(401);
  });

  it("tells nothing of the destination: the length and the query names give the same answer (review S4)", async () => {
    // A link whose destination has a query name and a UTM value. A POST without a body never
    // reaches the check, so its status must not depend on the final URL.
    const other = await seedLink(
      domainId,
      "probe",
      "https://docs.example.com/d/abcdefghijklmnop/edit?invite=xyz",
      { password_hash: HASH, utm_campaign: "spring" },
    );
    const big = "a".repeat(8_150);
    const statuses = new Set<number>();
    for (const key of ["invite", "token", "utm_campaign", "utm_source"]) {
      const res = await post(`/probe?${key}=${big}`, { headers: { "Content-Type": null } });
      statuses.add(res.status);
    }
    for (const n of [1, 100, 8_000, 8_150, 8_192]) {
      const res = await post(`/probe?z=${"b".repeat(n)}`, { headers: { "Content-Type": null } });
      statuses.add(res.status);
    }
    expect([...statuses]).toEqual([415]);
    expect(await lockOf(other)).toMatchObject({ password_pending: 0 });
  });
});

describe("the POST of the form: the check and the lock (Q103)", () => {
  it("a wrong password: 401, the form again, and one wrong check", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const res = await post("/locked", { password: WRONG });
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Security-Policy")).toBe(FORM_CSP);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain("This password is not correct.");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="password-error"');
    expect(html).toContain("<title>Error: ");
    expect(html).not.toContain(WRONG);
    expect((await lockOf(id))?.password_fails).toBe(1);
    expect(await storedClicks()).toEqual([]);
  });

  it("allows fewer checks in a minute after wrong passwords", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    // 1 wrong + 1 reservation, 2 + 2, then 3 + 3 is more than 5.
    for (let i = 0; i < 3; i++)
      expect((await post("/locked", { password: WRONG })).status).toBe(401);
    const refused = await post("/locked", { password: PASSWORD });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await refused.text()).toContain("Too many tries. Try again later.");
    // 30 seconds later, the window has 30 seconds left.
    const later = await post("/locked", { password: PASSWORD, at: NOW + 30_000 });
    expect(later.headers.get("Retry-After")).toBe("30");
    // A new window: the password works, and the count of wrong ones goes back to 0.
    expect((await post("/locked", { password: PASSWORD, at: NOW + MINUTE })).status).toBe(200);
  });

  it("locks after the fifth wrong password in a row, refuses without a check, and opens after 15 minutes", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    let at = NOW;
    for (let i = 1; i <= 5; i++) {
      at = NOW + i * (MINUTE + 1_000);
      expect((await post("/locked", { password: WRONG, at })).status).toBe(401);
      expect((await lockOf(id))?.password_fails).toBe(i);
    }
    expect((await lockOf(id))?.password_locked_until).toBe(at + 15 * MINUTE);

    const verify = vi.spyOn(linkPasswordRuntime, "verify");
    const meter = readMeter();
    const locked = await post("/locked", { password: PASSWORD, at, env: { DB: meter.db } });
    expect(locked.status).toBe(429);
    expect(locked.headers.get("Retry-After")).toBe("900");
    expect(locked.headers.get("Set-Cookie")).toBeNull();
    expect(meter.rowsWritten).toBe(0);
    const later = await post("/locked", { password: PASSWORD, at: at + 15 * MINUTE - 1_000 });
    expect(later.status).toBe(429);
    expect(later.headers.get("Retry-After")).toBe("1");
    expect(verify).not.toHaveBeenCalled();
    verify.mockRestore();

    // A visitor with a grant from before is not affected by the lock.
    const before = await grantFor(id, NOW);
    expect((await open("/locked", { at, cookie: before })).status).toBe(301);

    const open15 = await post("/locked", { password: PASSWORD, at: at + 15 * MINUTE });
    expect(open15.status).toBe(200);
    expect(await lockOf(id)).toMatchObject({ password_fails: 0, password_locked_until: null });
  });

  it("a correct password writes the reservation, its usage row, and gives its place back (review D2)", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const meter = readMeter();
    const res = await post("/locked", { password: PASSWORD, env: { DB: meter.db } });
    expect(res.status).toBe(200);
    // The reservation, its usage row, and the place given back: the 3 counted rows.
    expect(meter.rowsWritten).toBe(ATTEMPT_ROWS);
    expect(await apiRows()).toBe(ATTEMPT_ROWS);
    expect(await lockOf(id)).toEqual({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 0,
      password_pending_at: NOW,
    });
  });

  it("a correct password after two wrong ones sets password_fails to 0", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    await post("/locked", { password: WRONG });
    await post("/locked", { password: WRONG });
    expect((await lockOf(id))?.password_fails).toBe(2);
    const meter = readMeter();
    expect((await post("/locked", { password: PASSWORD, env: { DB: meter.db } })).status).toBe(200);
    expect(meter.rowsWritten).toBe(3);
    expect((await lockOf(id))?.password_fails).toBe(0);
  });

  it("each attempt adds 3 to api_rows and writes no more than 3 rows", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    // A correct password after no wrong one writes 3 (its place back, review D2), a wrong one
    // 3, and a correct one after a wrong one 3 (the reset of the count with the place back).
    for (const [password, at, rows] of [
      [PASSWORD, NOW, 3],
      [WRONG, NOW, 3],
      [PASSWORD, NOW + MINUTE, 3],
    ] as const) {
      const meter = readMeter();
      const before = await apiRows();
      await post("/locked", { password, at, env: { DB: meter.db } });
      expect(await apiRows()).toBe(before + ATTEMPT_ROWS);
      expect(meter.rowsWritten).toBe(rows);
      expect(meter.rowsWritten).toBeLessThanOrEqual(ATTEMPT_ROWS);
    }
  });

  it("a check that is killed after its reservation is never a wrong password", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    // The way a request ends at the CPU limit: the code after verifyPassword() never runs.
    const killed = vi
      .spyOn(linkPasswordRuntime, "verify")
      .mockRejectedValue(new Error("Worker exceeded CPU time limit."));
    for (let i = 0; i < 4; i++) {
      await expect(post("/locked", { password: PASSWORD })).rejects.toThrow(/CPU/);
    }
    expect(killed).toHaveBeenCalledTimes(4);
    killed.mockRestore();
    expect(await lockOf(id)).toEqual({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 4,
      password_pending_at: NOW,
    });
    // A fifth request gets a check. A correct password gives its place back (review D2), so the
    // four killed checks still count, and one more killed check fills the minute.
    const verify = vi.spyOn(linkPasswordRuntime, "verify");
    expect((await post("/locked", { password: PASSWORD })).status).toBe(200);
    expect(verify).toHaveBeenCalledTimes(1);
    expect((await lockOf(id))?.password_pending).toBe(4);
    verify.mockRejectedValueOnce(new Error("Worker exceeded CPU time limit."));
    await expect(post("/locked", { password: PASSWORD })).rejects.toThrow(/CPU/);
    expect(verify).toHaveBeenCalledTimes(2);
    const sixth = await post("/locked", { password: PASSWORD, at: NOW + 1_000 });
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("Retry-After")).toBe("59");
    const same = await post("/locked", { password: PASSWORD });
    expect(same.headers.get("Retry-After")).toBe("60");
    expect(verify).toHaveBeenCalledTimes(2);
    // After 61 seconds, the reservations no longer count, and a correct password works.
    expect((await post("/locked", { password: PASSWORD, at: NOW + 61_000 })).status).toBe(200);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(await lockOf(id)).toMatchObject({ password_fails: 0, password_locked_until: null });
  });

  it("20 requests at the same moment get at most 5 checks", async () => {
    await seedLink(domainId, "crowd", DEST, { password_hash: HASH });
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Each request that got a reservation waits here, so every reservation is in flight.
    vi.spyOn(linkPasswordRuntime, "verify").mockImplementation(async () => {
      calls += 1;
      await gate;
      return false;
    });
    let done = 0;
    const all = Array.from({ length: 20 }, () =>
      post("/crowd", { password: WRONG }).then((res) => {
        done += 1;
        return res;
      }),
    );
    for (let i = 0; i < 500 && done + calls < 20; i++) await sleep(5);
    expect(done + calls).toBe(20);
    release();
    const answers = await Promise.all(all);
    expect(calls).toBe(5);
    expect(answers.filter((r) => r.status === 401)).toHaveLength(5);
    expect(answers.filter((r) => r.status === 429)).toHaveLength(15);
    expect(await apiRows()).toBe(5 * ATTEMPT_ROWS);
  });

  it("at the write budget, a POST gets 429, writes nothing, and checks nothing", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const verify = vi.spyOn(linkPasswordRuntime, "verify");
    const day = dayOf(NOW);
    const setUsed = (rows: number) =>
      env.DB.prepare(
        `INSERT INTO write_usage (day, api_rows) VALUES (?1, ?2)
         ON CONFLICT (day) DO UPDATE SET api_rows = excluded.api_rows`,
      )
        .bind(day, rows)
        .run();
    // An attempt is a visitor's write: it stops where clicks stop, at the budget minus the
    // reserve of the admin (90,000 - 5,000).
    for (const used of [90_000, 85_000 - ATTEMPT_ROWS + 1]) {
      await setUsed(used);
      const meter = readMeter();
      const res = await post("/locked", { password: PASSWORD, env: { DB: meter.db } });
      expect(res.status, String(used)).toBe(429);
      expect(res.headers.get("Retry-After")).toBe(String(12 * 3600));
      expect(await res.text()).toContain("Password checks are paused for today.");
      expect(meter.rowsWritten).toBe(0);
      expect(await apiRows()).toBe(used);
    }
    expect(verify).not.toHaveBeenCalled();
    // The last attempt that fits.
    await setUsed(85_000 - ATTEMPT_ROWS);
    expect((await post("/locked", { password: PASSWORD })).status).toBe(200);
    expect(await apiRows()).toBe(85_000);
    // With the Paid plan values there is no limit.
    await setUsed(10_000_000);
    const paid = await post("/locked", {
      password: PASSWORD,
      at: NOW + MINUTE,
      env: { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" },
    });
    expect(paid.status).toBe(200);
  });

  it("checks nothing for a link that would not redirect, and gives 405 to a link without a password", async () => {
    await seedLink(domainId, "plain", DEST);
    await seedLink(domainId, "old", DEST, { password_hash: HASH, expires_at: NOW - 1 });
    await seedLink(domainId, "used", DEST, {
      password_hash: HASH,
      max_clicks: 1,
      counted_clicks: 1,
    });
    await seedLink(domainId, "gone", DEST, { password_hash: HASH, deleted_at: NOW - 1 });
    const verify = vi.spyOn(linkPasswordRuntime, "verify");
    const plain = await post("/plain", { password: PASSWORD });
    expect(plain.status).toBe(405);
    expect(plain.headers.get("Allow")).toBe("GET, HEAD");
    for (const path of ["/old", "/used", "/gone", "/nothing"]) {
      const res = await post(path, { password: PASSWORD });
      expect(res.status, path).toBe(404);
      expect(await res.text()).toContain("Link not found");
    }
    expect(verify).not.toHaveBeenCalled();
    expect(await apiRows()).toBe(0);
  });

  it("never stores or answers the password", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const answers = [
      await post("/locked", { password: WRONG }),
      await post("/locked", { password: PASSWORD }),
    ];
    for (const res of answers) {
      const text = await res.text();
      expect(text).not.toContain(WRONG);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain("pbkdf2");
    }
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'",
    ).all<{ name: string }>();
    for (const { name } of tables.results) {
      const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
      const text = JSON.stringify(rows.results);
      expect(text, name).not.toContain(WRONG);
      expect(text, name).not.toContain(PASSWORD);
    }
  });
});

/** A grant cookie for a link, made as a correct password at `at` makes it. */
async function grantFor(linkId: number, at: number, domain = domainId): Promise<string> {
  const set = await grantCookie(env as AppEnv, new Request(HOST), domain, linkId, HASH, at);
  return set.split(";")[0] as string;
}

describe("the answer to a correct password (Q105)", () => {
  it("is a 200 page with the cookie, a link, and a refresh, never a redirect", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const res = await post("/locked", { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    const html = await res.text();
    expect(html).toContain("Password correct");
    expect(html).toContain('<meta http-equiv="refresh" content="0; url=/locked">');
    expect(hrefOf(html)).toBe("/locked");
    expect(html).not.toContain("example.com");
    expect(html).not.toMatch(/<script/i);
  });

  it("builds the Continue URL from the slug and the rest, never another host", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH, path_passthrough: 1 });
    await seedLink(domainId, "plain", DEST, { password_hash: HASH });
    await seedLink(domainId, "evil.example", DEST, { password_hash: HASH });
    const cases: [string, string][] = [
      ["/locked", "/locked"],
      ["/locked~", "/locked~"],
      ["/locked/a/b?x=1", "/locked/a/b?x=1"],
      ["//evil.example/x", "/evil.example/x"],
      ["///evil.example", "/evil.example"],
      ["/plain//evil.example", "/plain//evil.example"],
      ["/plain/%2f%2fevil.example", "/plain/%2f%2fevil.example"],
      ["/LOCKED/a?q=%22%3E", "/LOCKED/a?q=%22%3E"],
    ];
    let at = NOW;
    for (const [path, expected] of cases) {
      at += MINUTE;
      const res = await post(path, { password: PASSWORD, at });
      expect(res.status, path).toBe(200);
      const html = await res.text();
      const next = hrefOf(html);
      expect(next, path).toBe(expected);
      expect(next).toMatch(/^\/[A-Za-z0-9._-]/);
      expect(new URL(next, "https://clck.test").host, path).toBe("clck.test");
      const refresh = /content="0; url=([^"]*)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
      expect(refresh).toBe(next);
    }
    // With path passthrough on, a rest with an empty part gets the not-found behavior before
    // a check, as its GET does.
    expect((await post("/locked//evil.example", { password: PASSWORD, at })).status).toBe(404);
  });

  it("goes on to the destination: the GET with the cookie redirects and records one click", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const cookie = await unlock("/locked");
    const res = await open("/locked", { cookie });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(DEST);
    // A browser must not keep the redirect of a link with a password: the grant ends, and the
    // password can change (review D4).
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBeNull();
    const clicks = await storedClicks();
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.link_id).toBe(id);
  });
});

describe("the cookie with the grants (Q104)", () => {
  it("is __Host-clck_links: host-only, Secure, HttpOnly, SameSite=Lax, 24 hours", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const res = await post("/locked", { password: PASSWORD });
    const set = res.headers.get("Set-Cookie") as string;
    expect(set).toMatch(
      /^__Host-clck_links=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400$/,
    );
    expect(set).not.toMatch(/Domain=/i);
    // One grant: the link ID, the expiry (24 hours, rounded up to a full hour), and the MAC.
    const [grant] = grantsOf(cookieOf(res) as string);
    const [linkId, expiry, mac] = (grant as string).split(".");
    expect(Number(linkId)).toBeGreaterThan(0);
    expect(Number(expiry)).toBe((NOW + 24 * 3_600_000) / 1000);
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Every visitor of one hour gets the same grant: a grant is not an ID.
    const first = await post("/locked", { password: PASSWORD, at: NOW + 1 });
    const last = await post("/locked", { password: PASSWORD, at: NOW + 59 * MINUTE });
    const [hourGrant] = grantsOf(cookieOf(first) as string);
    expect(hourGrant).not.toBe(grant);
    expect(Number((hourGrant as string).split(".")[1])).toBe((NOW + 25 * 3_600_000) / 1000);
    expect(grantsOf(cookieOf(last) as string)).toEqual([hourGrant]);
  });

  it("works for its own link only, until it expires, and only with its own MAC", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const other = await seedLink(domainId, "other", DEST, { password_hash: HASH });
    const sameSlug = await seedLink(otherId, "locked", DEST, { password_hash: HASH });
    expect(sameSlug).not.toBe(id);
    const cookie = await unlock("/locked");
    expect((await open("/locked", { cookie })).status).toBe(301);
    // Another link, and the same slug on another domain.
    expect((await open("/other", { cookie })).status).toBe(401);
    expect((await open("/locked", { cookie, host: OTHER_HOST })).status).toBe(401);
    // A grant for this link ID made with another domain.
    const otherDomain = await grantFor(id, NOW, otherId);
    expect((await open("/locked", { cookie: otherDomain })).status).toBe(401);
    // Expired: 24 hours after the check, rounded up to a full hour.
    expect((await open("/locked", { cookie, at: NOW + 24 * 3_600_000 - 1 })).status).toBe(301);
    expect((await open("/locked", { cookie, at: NOW + 24 * 3_600_000 })).status).toBe(401);
    // One changed character of the MAC, of the expiry, or of the link ID.
    const value = cookie.slice(LINKS_COOKIE.length + 1);
    const at = value.lastIndexOf(".") + 5;
    const changed = [
      `${value.slice(0, at)}${value[at] === "A" ? "B" : "A"}${value.slice(at + 1)}`,
      value.replace(/\.(\d+)\./, (_m, e: string) => `.${Number(e) + 3600}.`),
      value.replace(/^\d+/, String(other)),
    ];
    for (const v of changed) {
      expect((await open("/locked", { cookie: `${LINKS_COOKIE}=${v}` })).status, v).toBe(401);
      expect((await open("/other", { cookie: `${LINKS_COOKIE}=${v}` })).status, v).toBe(401);
    }
    // Another cookie name does nothing.
    expect((await open("/locked", { cookie: `clck_links=${value}` })).status).toBe(401);
  });

  it("ends with a new password, a removed password, and a new SESSION_SECRET", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const cookie = await unlock("/locked");
    expect((await open("/locked", { cookie })).status).toBe(301);
    const secret = { SESSION_SECRET: "another-session-secret-0123456789abcdef" };
    expect((await open("/locked", { cookie, env: secret })).status).toBe(401);
    // A new password: a new hash with a new salt.
    const setHash = (hash: string | null) =>
      env.DB.prepare("UPDATE links SET password_hash = ? WHERE id = ?").bind(hash, id).run();
    await setHash(await hashPassword(env as AppEnv, PASSWORD));
    expect((await open("/locked", { cookie })).status).toBe(401);
    // A removed password, and a password set again later.
    await setHash(null);
    expect((await open("/locked")).status).toBe(301);
    await setHash(await hashPassword(env as AppEnv, PASSWORD));
    expect((await open("/locked", { cookie })).status).toBe(401);
  });

  it("keeps the grants of other links, newest first, at most 20", async () => {
    const ids: number[] = [];
    for (let i = 0; i <= GRANT_MAX; i++) {
      ids.push(await seedLink(domainId, `l${i}`, `${DEST}/${i}`, { password_hash: HASH }));
    }
    let cookie = await unlock("/l0");
    cookie = await unlock("/l1", cookie);
    expect(grantsOf(cookie).map((g) => Number(g.split(".")[0]))).toEqual([ids[1], ids[0]]);
    expect((await open("/l0", { cookie })).status).toBe(301);
    expect((await open("/l1", { cookie })).status).toBe(301);
    // A link that has a grant again moves to the front, once.
    cookie = await unlock("/l0", cookie, NOW + MINUTE);
    expect(grantsOf(cookie).map((g) => Number(g.split(".")[0]))).toEqual([ids[0], ids[1]]);
    for (let i = 2; i <= GRANT_MAX; i++) cookie = await unlock(`/l${i}`, cookie);
    const grants = grantsOf(cookie);
    expect(grants).toHaveLength(GRANT_MAX);
    // 21 links: the oldest grant (l1) is gone.
    expect(grants.map((g) => Number(g.split(".")[0]))).not.toContain(ids[1]);
    expect((await open("/l1", { cookie })).status).toBe(401);
    expect((await open("/l0", { cookie })).status).toBe(301);
    expect((await open(`/l${GRANT_MAX}`, { cookie })).status).toBe(301);
    expect(cookie.length).toBeLessThan(4096);
  });

  it("drops expired grants when it adds one", async () => {
    const a = await seedLink(domainId, "a", DEST, { password_hash: HASH });
    await seedLink(domainId, "b", DEST, { password_hash: HASH });
    const cookie = await unlock("/a");
    const later = await unlock("/b", cookie, NOW + 25 * 3_600_000);
    expect(grantsOf(later).map((g) => Number(g.split(".")[0]))).not.toContain(a);
    expect(grantsOf(later)).toHaveLength(1);
  });

  it("ignores a cookie of more than 4 KB", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const cookie = await unlock("/locked");
    expect((await open("/locked", { cookie: `${cookie}|${"x".repeat(100)}` })).status).toBe(301);
    expect((await open("/locked", { cookie: `${cookie}|${"x".repeat(5_000)}` })).status).toBe(401);
  });

  it("checks the grant in memory: the redirect still needs one query", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const cookie = await unlock("/locked");
    const meter = readMeter();
    const res = await open("/locked", { cookie, env: { DB: meter.db } });
    expect(res.status).toBe(301);
    const lookups = meter.log.filter((l) => l.sql.startsWith("SELECT d.id AS d_id"));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.rowsRead).toBe(2);
    // The other statements are the click write.
    for (const l of meter.log.slice(1)) expect(l.sql).toMatch(/clicks|salts|write_usage/);
  });
});

describe("password and preview together", () => {
  it("shows the form first, then the preview page", async () => {
    await seedLink(domainId, "both", DEST, { password_hash: HASH, preview: 1 });
    expect((await open("/both")).status).toBe(401);
    const cookie = await unlock("/both");
    const page = await open("/both", { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(DEST);
    // `/slug~` of a link with a password: the form, and after it the preview page.
    await seedLink(domainId, "tilde", DEST, { password_hash: HASH });
    expect((await open("/tilde~")).status).toBe(401);
    const res = await post("/tilde~", { password: PASSWORD });
    expect(hrefOf(await res.text())).toBe("/tilde~");
    const grant = cookieOf(res) as string;
    expect((await open("/tilde~", { cookie: grant })).status).toBe(200);
    expect((await open("/tilde", { cookie: grant })).status).toBe(301);
    // Each page and redirect with a grant recorded a click.
    expect(await storedClicks()).toHaveLength(3);
  });
});

describe("Unlock now (admin API)", () => {
  it("clears the lock for an editor, writes link_lock_cleared, and shows the lock state", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const id = await seedLink(primary, "locked", DEST, { password_hash: HASH });
    const plain = await seedLink(primary, "plain", DEST);
    const until = Date.now() + 10 * MINUTE;
    await env.DB.prepare(
      `UPDATE links SET password_fails = 5, password_locked_until = ?, password_pending = 3,
         password_pending_at = ? WHERE id = ?`,
    )
      .bind(until, Date.now(), id)
      .run();
    const editor = await memberSession("ed@example.com", { [primary]: "editor" });
    const viewer = await memberSession("vi@example.com", { [primary]: "viewer" });

    const read = await api(`/domains/${primary}/links/${id}`, { cookie: viewer.cookie });
    const shown = (await read.json()) as { password_lock: unknown; link: Record<string, unknown> };
    expect(shown.password_lock).toEqual({
      locked_until: new Date(until).toISOString(),
      fails: 5,
      daily_limit: false,
    });
    expect(JSON.stringify(shown)).not.toContain("pbkdf2");

    // Link analytics has the same lock state, for every member.
    const stats = await api(`/domains/${primary}/links/${id}/stats`, { cookie: viewer.cookie });
    const report = (await stats.json()) as { password_lock: unknown };
    expect(report.password_lock).toEqual({
      locked_until: new Date(until).toISOString(),
      fails: 5,
      daily_limit: false,
    });
    expect(JSON.stringify(report)).not.toContain("pbkdf2");
    const hours = await api(`/domains/${primary}/links/${id}/stats?range=24h`, {
      cookie: viewer.cookie,
    });
    expect(((await hours.json()) as { password_lock: unknown }).password_lock).toEqual(
      report.password_lock,
    );

    const denied = await api(`/domains/${primary}/links/${id}/unlock`, {
      cookie: viewer.cookie,
      body: {},
    });
    expect(denied.status).toBe(403);
    expect((await lockOf(id))?.password_fails).toBe(5);

    // The route takes no field (strict, as the Phase 3 routes): nothing is cleared or written.
    const extra = await api(`/domains/${primary}/links/${id}/unlock`, {
      cookie: editor.cookie,
      body: { password_fails: 0 },
    });
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as { error: { code: string } }).error.code).toBe("unknown_field");
    expect((await lockOf(id))?.password_fails).toBe(5);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM auth_events WHERE type = 'link_lock_cleared'",
      ).first<number>("n"),
    ).toBe(0);

    const res = await api(`/domains/${primary}/links/${id}/unlock`, {
      cookie: editor.cookie,
      body: {},
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { password_lock: unknown; link: { has_password: boolean } };
    expect(body.password_lock).toEqual({ locked_until: null, fails: 0, daily_limit: false });
    expect(body.link.has_password).toBe(true);
    expect(JSON.stringify(body)).not.toContain("pbkdf2");
    expect(await lockOf(id)).toEqual({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 0,
      password_pending_at: null,
    });
    const events = await env.DB.prepare(
      "SELECT user_id, type, target FROM auth_events WHERE type = 'link_lock_cleared'",
    ).all();
    expect(events.results).toEqual([
      { user_id: editor.userId, type: "link_lock_cleared", target: "links.example.com/locked" },
    ]);

    // A link without a password, a link of another domain, and a deleted link.
    const none = await api(`/domains/${primary}/links/${plain}/unlock`, {
      cookie: owner.cookie,
      body: {},
    });
    expect(none.status).toBe(409);
    const elsewhere = await seedLink(domainId, "far", DEST, { password_hash: HASH });
    const far = await api(`/domains/${primary}/links/${elsewhere}/unlock`, {
      cookie: owner.cookie,
      body: {},
    });
    expect(far.status).toBe(404);
    const plainRead = (await (
      await api(`/domains/${primary}/links/${plain}`, { cookie: owner.cookie })
    ).json()) as { password_lock: unknown };
    expect(plainRead.password_lock).toBeNull();
    const plainStats = (await (
      await api(`/domains/${primary}/links/${plain}/stats`, { cookie: owner.cookie })
    ).json()) as { password_lock: unknown };
    expect(plainStats.password_lock).toBeNull();
  });
});

describe("the Free plan values in /me (the note of the link form)", () => {
  it("says whether D1_WRITE_BUDGET is not 0, to the owner and to editors, with no var value", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const editor = await memberSession("ed@example.com", { [primary]: "editor" });
    for (const cookie of [owner.cookie, editor.cookie]) {
      const free = (await (await api("/me", { cookie })).json()) as Record<string, unknown>;
      expect(free.freePlanValues).toBe(true);
      const budget = (await (
        await api("/me", { cookie, env: { D1_WRITE_BUDGET: "1234" } })
      ).json()) as Record<string, unknown>;
      expect(budget.freePlanValues).toBe(true);
      expect(JSON.stringify(budget)).not.toContain("1234");
      const paid = (await (
        await api("/me", { cookie, env: { D1_WRITE_BUDGET: "0" } })
      ).json()) as Record<string, unknown>;
      expect(paid.freePlanValues).toBe(false);
    }
  });
});

describe("one lock for a group, the place of a correct password, and the caps of a day (review S1, S2, D2)", () => {
  const CHANNELS = ["bluesky", "mastodon", "threads", "linkedin"];
  const midnight = (dayOf(NOW) + 1) * DAY_MS;

  /** A main link with a password and 4 channel links on `domain`. Returns the slugs and IDs. */
  async function group(domain: number, slug = "post"): Promise<{ slug: string; id: number }[]> {
    await seedChannels(
      domain,
      CHANNELS.map((key, i) => ({ key, source: key, suffix: `c${i}` })),
    );
    const made = await createLinks(
      env.DB,
      (await findDomainById(env.DB, domain)) as DomainRow,
      { destination: DEST, slug, password: PASSWORD, channels: CHANNELS },
      { userId: null, source: "api" },
      { config: readConfig(env as AppEnv), hash: async () => HASH },
    );
    return made.links.map((l) => ({ slug: l.link.slug, id: l.link.id }));
  }

  it("a correct password gives its place back: seven visitors in one minute all get in (D2)", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push((await post("/locked", { password: PASSWORD, at: NOW + i * 1_000 })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200]);
  });

  it("the links of a group share one lock: 4 channels give 5 guesses per lock cycle, not 25 (S2)", async () => {
    const links = await group(domainId);
    expect(links).toHaveLength(5);
    const verify = vi.spyOn(linkPasswordRuntime, "verify").mockResolvedValue(false);
    const statuses: number[] = [];
    for (let m = 0; m < 3; m++) {
      for (const { slug } of links) {
        for (let i = 0; i < 6; i++) {
          statuses.push(
            (await post(`/${slug}`, { password: WRONG, at: NOW + m * MINUTE + i })).status,
          );
        }
      }
    }
    expect(verify).toHaveBeenCalledTimes(5);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    // Every link of the group is locked, until 15 minutes after the fifth wrong password.
    for (const { slug } of links) {
      const res = await post(`/${slug}`, { password: PASSWORD, at: NOW + 3 * MINUTE });
      expect(res.status, slug).toBe(429);
    }
    verify.mockRestore();
    // After the lock, a correct password on a channel link works, and opens the whole group.
    const open15 = await post(`/${links[2]?.slug}`, { password: PASSWORD, at: NOW + 20 * MINUTE });
    expect(open15.status).toBe(200);
  });

  it("shows the lock of the group on each link, and Unlock now on a channel link opens the group (S2)", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const links = await group(primary);
    const host = "https://links.example.com";
    vi.spyOn(linkPasswordRuntime, "verify").mockResolvedValue(false);
    // The admin reads the lock with the real clock, so the posts use it too.
    const start = Date.now();
    for (let i = 0; i < 5; i++) {
      const at = start + i * (MINUTE + 1_000);
      const slug = links[i % links.length]?.slug;
      expect((await post(`/${slug}`, { password: WRONG, at, host })).status).toBe(401);
    }
    vi.restoreAllMocks();
    const channel = links[3] as { slug: string; id: number };
    const read = async (id: number) =>
      (
        (await (await api(`/domains/${primary}/links/${id}`, { cookie: owner.cookie })).json()) as {
          password_lock: { locked_until: string | null; fails: number; daily_limit: boolean };
        }
      ).password_lock;
    // Every link of the group shows the lock: it ends 15 minutes after the fifth wrong password.
    for (const { id } of links) {
      expect(await read(id)).toEqual({
        locked_until: new Date(start + 4 * (MINUTE + 1_000) + 15 * MINUTE).toISOString(),
        fails: 5,
        daily_limit: false,
      });
    }
    const unlocked = await api(`/domains/${primary}/links/${channel.id}/unlock`, {
      cookie: owner.cookie,
      body: {},
    });
    expect(unlocked.status).toBe(200);
    expect(((await unlocked.json()) as { password_lock: unknown }).password_lock).toEqual({
      locked_until: null,
      fails: 0,
      daily_limit: false,
    });
    // The lock row (the main link) is clear, so every link of the group takes a check again.
    expect(await lockOf(links[0]?.id as number)).toEqual({
      password_fails: 0,
      password_locked_until: null,
      password_pending: 0,
      password_pending_at: null,
    });
    const at = start + 6 * MINUTE;
    expect((await post(`/${links[1]?.slug}`, { password: PASSWORD, at, host })).status).toBe(200);
  });

  it("keeps the lock on the oldest live link of the group with the same hash (S2)", async () => {
    const links = await group(domainId);
    const [main, first] = links as { slug: string; id: number }[];
    vi.spyOn(linkPasswordRuntime, "verify").mockResolvedValue(false);
    await post(`/${first?.slug}`, { password: WRONG });
    // The count is on the main link. The channel link's own counters stay at 0.
    expect((await lockOf(main?.id as number))?.password_fails).toBe(1);
    expect((await lockOf(first?.id as number))?.password_fails).toBe(0);
    // A channel link with its own password has its own lock.
    const own = await hashPassword(env as AppEnv, "another long password");
    await env.DB.prepare("UPDATE links SET password_hash = ? WHERE id = ?")
      .bind(own, first?.id)
      .run();
    await post(`/${first?.slug}`, { password: WRONG, at: NOW + 1_000 });
    expect((await lockOf(first?.id as number))?.password_fails).toBe(1);
    expect((await lockOf(main?.id as number))?.password_fails).toBe(1);
  });

  it("a check of a group link reads the group by its index and writes the counted rows (S2)", async () => {
    const links = await group(domainId);
    await seedLink(domainId, "single", DEST, { password_hash: HASH });
    vi.spyOn(linkPasswordRuntime, "verify").mockResolvedValue(false);
    const measure = async (path: string) => {
      const meter = readMeter();
      expect((await post(path, { password: WRONG, env: { DB: meter.db } })).status).toBe(401);
      return { read: meter.rowsRead, written: meter.rowsWritten };
    };
    const single = await measure("/single");
    const channel = await measure(`/${links[4]?.slug}`);
    expect(single.written).toBe(ATTEMPT_ROWS);
    expect(channel.written).toBe(ATTEMPT_ROWS);
    console.log(`rows read for a password check: single ${single.read}, channel ${channel.read}`);
    expect(single.read).toBeLessThanOrEqual(20);
    expect(channel.read).toBeLessThanOrEqual(40);
  });

  it("allows 100 checks of a link a day that are not a correct password, then 429 until 00:00 UTC (S1)", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    const early = Date.UTC(2026, 11, 2, 0, 5, 0);
    vi.spyOn(linkPasswordRuntime, "verify").mockRejectedValue(new Error("Worker exceeded CPU"));
    let reserved = 0;
    let last: Response | null = null;
    for (let m = 0; m < 30; m++) {
      for (let i = 0; i < 6; i++) {
        try {
          last = await post("/locked", { password: WRONG, at: early + m * MINUTE + i });
          expect(last.status).toBe(429);
        } catch {
          reserved += 1;
        }
      }
    }
    expect(reserved).toBe(PASSWORD_DAY_MAX);
    // Past the cap, the answer waits for the next 00:00 UTC.
    const at = early + 29 * MINUTE + 5;
    expect(last?.headers.get("Retry-After")).toBe(String(Math.ceil((midnight - at) / 1000)));
    expect(await lockOf(id)).toMatchObject({ password_fails: 0, password_locked_until: null });
    // The next day, the link gets checks again.
    vi.restoreAllMocks();
    expect((await post("/locked", { password: PASSWORD, at: midnight + MINUTE })).status).toBe(200);
  });

  it("a correct password does not use the 100 checks of the day (S1)", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    await env.DB.prepare("UPDATE links SET password_day = ?, password_day_tries = ? WHERE id = ?")
      .bind(dayOf(NOW), PASSWORD_DAY_MAX - 1, id)
      .run();
    for (let i = 0; i < 3; i++) {
      expect((await post("/locked", { password: PASSWORD, at: NOW + i * MINUTE })).status).toBe(
        200,
      );
    }
    expect((await post("/locked", { password: WRONG, at: NOW + 4 * MINUTE })).status).toBe(401);
    const capped = await post("/locked", { password: PASSWORD, at: NOW + 5 * MINUTE });
    expect(capped.status).toBe(429);
    expect(capped.headers.get("Retry-After")).toBe(
      String(Math.ceil((midnight - NOW - 5 * MINUTE) / 1000)),
    );
  });

  it("attempts stop at their own share of the day, so they never take the rows of clicks (S1)", async () => {
    await seedLink(domainId, "locked", DEST, { password_hash: HASH });
    await seedLink(domainId, "plain", "https://example.com/plain");
    const share = attemptRowsPerDay(readConfig(env as AppEnv));
    expect(share).toBe(2_125);
    const setTried = (rows: number) =>
      env.DB.prepare(
        `INSERT INTO write_usage (day, api_rows, attempt_rows) VALUES (?1, ?2, ?2)
         ON CONFLICT (day) DO UPDATE SET api_rows = excluded.api_rows,
           attempt_rows = excluded.attempt_rows`,
      )
        .bind(dayOf(NOW), rows)
        .run();
    const verify = vi.spyOn(linkPasswordRuntime, "verify");
    await setTried(share - ATTEMPT_ROWS + 1);
    const meter = readMeter();
    const refused = await post("/locked", { password: PASSWORD, env: { DB: meter.db } });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("Password checks are paused for today.");
    expect(meter.rowsWritten).toBe(0);
    expect(verify).not.toHaveBeenCalled();
    // The last attempt that fits the share.
    await setTried(share - ATTEMPT_ROWS);
    expect((await post("/locked", { password: PASSWORD })).status).toBe(200);
    const usage = await env.DB.prepare("SELECT api_rows, attempt_rows FROM write_usage").first();
    expect(usage).toEqual({ api_rows: share, attempt_rows: share });
    // Clicks are not stopped by the attempts of the day.
    const click = await openLink(`${HOST}/plain`, {
      headers: PERSON,
      recorder: isolate(fixedSource({ now: NOW, sample: "always" })),
    });
    expect(click.status).toBe(301);
    expect(await storedClicks()).toHaveLength(1);
    // With the Paid plan values, attempts have no share.
    await setTried(10_000_000);
    const paid = await post("/locked", {
      password: PASSWORD,
      at: NOW + MINUTE,
      env: { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" },
    });
    expect(paid.status).toBe(200);
  });
});
