import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { grantCookie } from "../../src/auth/link-password";
import { fromPrimary } from "../../src/db/replica";
import type { AppEnv } from "../../src/env";
import { CHROME_UA, storedClicks } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { type CountedOptions, countedVisit, type ReplicaDb, replicaDb } from "./helpers/replica";
import { type TripMeter, tripMeter } from "./helpers/trips";

/**
 * D1 read replicas on the public reads (src/db/replica.ts, spec section 8). Each request runs
 * through the router with a fake replica (`replicaDb()`) under a call counter (`tripMeter()`):
 * a call of the session starts with `session:`, and every other call went to the primary.
 *
 * A plain link is answered by the replica. A miss, and a link with a rule, are read again on
 * the primary, so a stale copy never decides them. The one accepted window: a plain link that
 * changes can redirect the old way until the replica catches up.
 */

const TWO = "two.example.net";
const HOST = `https://${TWO}`;
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const DEST = "https://example.com/place";
const PERSON = { "User-Agent": CHROME_UA };
const HOUR = 3_600_000;
const OLD_HASH = "pbkdf2-sha256$old-0123456789abcdef";
const NEW_HASH = "pbkdf2-sha256$new-fedcba9876543210";

/** The lookup of the redirect path (`lookupRedirect()` of src/routes/redirect.ts). */
const LOOKUP = "SELECT d.id AS d_id";

let domainId: number;
let replica: ReplicaDb;
let meter: TripMeter;

beforeEach(async () => {
  await resetDb();
  domainId = await seedDomain({ hostname: TWO });
  replica = replicaDb();
  meter = tripMeter(replica.db);
});

async function visit(path: string, o: Partial<CountedOptions> = {}, host = HOST) {
  replica.reset();
  const v = await countedVisit(meter, `${host}${path}`, { headers: PERSON, ...o, now: NOW });
  const sessionCalls = v.calls.filter((c) => c.startsWith("session:"));
  const primaryCalls = v.calls.filter((c) => !c.startsWith("session:"));
  return { ...v, sessionCalls, primaryCalls, sessions: replica.sessions };
}

const lookups = (calls: string[]) => calls.filter((c) => c.startsWith(LOOKUP));

async function update(sql: string, ...values: unknown[]): Promise<void> {
  await env.DB.prepare(sql)
    .bind(...values)
    .run();
}

describe("fromPrimary", () => {
  it("is true only when D1 says that the primary answered", () => {
    expect(fromPrimary({ served_by_primary: true })).toBe(true);
    expect(fromPrimary({ served_by_primary: false })).toBe(false);
    // A missing value fails toward a second read, never toward a stale answer.
    expect(fromPrimary({})).toBe(false);
    expect(fromPrimary(undefined)).toBe(false);
    expect(fromPrimary(null)).toBe(false);
  });
});

describe("the fake replica", () => {
  it("refuses a write and a statement of another reader", async () => {
    const session = replica.db.withSession("first-unconstrained");
    expect(() => session.prepare("UPDATE links SET title = 'x'")).toThrow(/not a SELECT/);
    expect(() => session.prepare("INSERT INTO clicks DEFAULT VALUES")).toThrow(/not a SELECT/);
    await expect(session.batch([env.DB.prepare("SELECT 1")])).rejects.toThrow(/another reader/);
  });
});

describe("the session of a visitor's request", () => {
  it("reads a plain link with one session call and no primary read, and writes the click on the binding", async () => {
    await seedLink(domainId, "plain", DEST);
    const v = await visit("/plain");
    expect(v.res.status).toBe(301);
    expect(v.res.headers.get("Location")).toBe(DEST);
    expect(v.sessions).toBe(1);
    expect(v.calls).toHaveLength(1);
    expect(v.calls[0]?.startsWith(`session:${LOOKUP}`)).toBe(true);
    expect(v.trips).toBe(1);
    // The click: on the binding (the primary), never on the session.
    expect(v.later.length).toBeGreaterThan(0);
    expect(v.later.filter((c) => c.startsWith("session:"))).toEqual([]);
    expect(v.later.some((c) => c.startsWith("batch("))).toBe(true);
    expect(await storedClicks()).toHaveLength(1);
  });

  it("does not read again when the primary answered, also for a miss", async () => {
    replica.servedByPrimary = true;
    const missing = await visit("/nothing-here");
    expect(missing.res.status).toBe(404);
    expect(missing.primaryCalls).toEqual([]);
    expect(lookups(missing.sessionCalls.map((c) => c.slice("session:".length)))).toHaveLength(1);
    // An unknown host, its root, and a path that is never a link: one session call each.
    for (const path of ["/abc", "/", "/bad~~"]) {
      const unknown = await visit(path, {}, "https://unknown.example.org");
      expect(unknown.res.status, path).toBe(404);
      expect(unknown.calls, path).toHaveLength(1);
      expect(unknown.primaryCalls, path).toEqual([]);
    }
  });

  it("never opens a session for a POST, another method, or a path that is not a link", async () => {
    await seedLink(domainId, "open", DEST);
    await seedLink(domainId, "locked", DEST, { password_hash: OLD_HASH });
    const cases: [string, string, number][] = [
      ["POST", "/open", 405],
      ["POST", "/locked", 415],
      ["PUT", "/open", 405],
      ["GET", "/robots.txt", 200],
      ["GET", "/favicon.ico", 404],
      ["GET", "/Admin", 302],
      ["GET", "/admin", 302],
      ["GET", "/api/v1/links", 401],
      ["GET", "/yourls-api.php", 403],
    ];
    for (const [method, path, status] of cases) {
      const v = await visit(path, { method });
      expect(v.res.status, `${method} ${path}`).toBe(status);
      expect(v.sessions, `${method} ${path}`).toBe(0);
    }
  });
});

describe("a miss on the replica", () => {
  it("a link that the replica does not have yet redirects, after a read on the primary", async () => {
    await seedLink(domainId, "fresh", DEST);
    replica.miss();
    const v = await visit("/fresh");
    expect(v.res.status).toBe(301);
    expect(v.res.headers.get("Location")).toBe(DEST);
    expect(v.trips).toBe(2);
    expect(v.calls).toHaveLength(2);
    expect(v.calls[0]?.startsWith(`session:${LOOKUP}`)).toBe(true);
    expect(v.calls[1]?.startsWith(LOOKUP)).toBe(true);
  });

  it("a slug that is on neither gets the 404 with one read on the primary", async () => {
    await seedLink(domainId, "nothing-there", DEST);
    const v = await visit("/nothing-here");
    expect(v.res.status).toBe(404);
    expect(lookups(v.primaryCalls)).toHaveLength(1);
    expect(v.primaryCalls).toHaveLength(1);
    // The suggestions come from the session.
    expect(await v.res.text()).toContain("/nothing-there");
    expect(v.sessionCalls.some((c) => c.includes("SELECT slug FROM"))).toBe(true);
  });

  it("a domain that the replica does not know yet: its links, its root, and its not-found behavior work", async () => {
    const NEW = "new.example.org";
    const newId = await seedDomain({
      hostname: NEW,
      root_mode: "redirect",
      root_url: "https://example.com/root",
      root_status: 302,
      not_found_mode: "redirect_root",
    });
    await seedLink(newId, "hello", DEST);
    replica.miss();

    const link = await visit("/hello", {}, `https://${NEW}`);
    expect(link.res.status).toBe(301);
    expect(link.res.headers.get("Location")).toBe(DEST);
    expect(lookups(link.primaryCalls)).toHaveLength(1);

    const root = await visit("/", {}, `https://${NEW}`);
    expect(root.res.status).toBe(302);
    expect(root.res.headers.get("Location")).toBe("https://example.com/root");
    expect(root.calls).toEqual(["session:batch(2)", "batch(2)"]);
    expect(root.trips).toBe(2);

    // A path that is never a link: the not-found behavior of the domain, not the plain 404.
    const bad = await visit("/bad~~", {}, `https://${NEW}`);
    expect(bad.res.status).toBe(302);
    expect(bad.res.headers.get("Location")).toBe("/");
    expect(bad.sessionCalls).toHaveLength(1);
    expect(bad.primaryCalls).toEqual(["SELECT * FROM domains WHERE hostname = ?"]);

    // A host that no database knows: the plain 404 after one read on each.
    const unknown = await visit("/", {}, "https://unknown.example.org");
    expect(unknown.res.status).toBe(404);
    expect(unknown.calls).toEqual(["session:batch(2)", "batch(2)"]);
  });
});

describe("a link with a rule is decided from the primary", () => {
  /** A request that fills the copy of the replica, then the copy freezes. */
  async function warmThenFreeze(path: string, o: Partial<CountedOptions> = {}) {
    const warm = await visit(path, o);
    replica.freeze();
    return warm;
  }

  /** The replica answered from its stale copy, and the primary was read again. */
  function decidedOnPrimary(v: Awaited<ReturnType<typeof visit>>) {
    expect(replica.replayed.filter((sql) => sql.startsWith(LOOKUP))).toHaveLength(1);
    expect(lookups(v.primaryCalls)).toHaveLength(1);
  }

  it("an old password hash with an old grant cookie gets the password form", async () => {
    const id = await seedLink(domainId, "locked", DEST, { password_hash: OLD_HASH });
    const set = await grantCookie(env as AppEnv, new Request(HOST), domainId, id, OLD_HASH, NOW);
    const cookie = set.split(";")[0] as string;
    const headers = { ...PERSON, Cookie: cookie };
    const warm = await warmThenFreeze("/locked", { headers });
    expect(warm.res.status).toBe(301);
    // A new password ends every grant of the link.
    await update("UPDATE links SET password_hash = ? WHERE id = ?", NEW_HASH, id);
    const v = await visit("/locked", { headers });
    expect(v.res.status).toBe(401);
    decidedOnPrimary(v);
  });

  it("a click limit that the replica has not reached yet, but the primary has, gets not found", async () => {
    const id = await seedLink(domainId, "limited", DEST, { max_clicks: 10, counted_clicks: 3 });
    expect((await warmThenFreeze("/limited")).res.status).toBe(301);
    await update("UPDATE links SET counted_clicks = max_clicks WHERE id = ?", id);
    const v = await visit("/limited");
    expect(v.res.status).toBe(404);
    decidedOnPrimary(v);
  });

  it("a stale usage row of the day while clicks are stopped gets not found", async () => {
    const limitEnv = { env: { MAX_CLICKS_PER_DAY: "100" } };
    await seedLink(domainId, "capped", DEST, { max_clicks: 50 });
    expect((await warmThenFreeze("/capped", limitEnv)).res.status).toBe(301);
    await update(
      `INSERT INTO write_usage (day, click_rows) VALUES (?1, 100)
       ON CONFLICT (day) DO UPDATE SET click_rows = 100`,
      dayOf(NOW),
    );
    const v = await visit("/capped", limitEnv);
    expect(v.res.status).toBe(404);
    decidedOnPrimary(v);
  });

  it("a stale Safe Browsing state gets the page of the primary", async () => {
    const keyEnv = { env: { SAFE_BROWSING_API_KEY: "test-key" } };
    // Flagged on the copy, checked again since: the primary says ok, so the redirect.
    const cleared = await seedLink(domainId, "cleared", DEST);
    await update(
      `UPDATE links SET safety_status = 'flagged', safety_threat = 'MALWARE',
         safety_checked_at = ?2, safety_valid_until = ?3 WHERE id = ?1`,
      cleared,
      NOW - HOUR,
      NOW + HOUR,
    );
    const warm = await warmThenFreeze("/cleared", keyEnv);
    expect(warm.res.status).toBe(200);
    expect(await warm.res.text()).toContain("This link may be unsafe");
    await update(
      `UPDATE links SET safety_status = 'ok', safety_threat = NULL, safety_checked_at = ?2,
         safety_valid_until = NULL WHERE id = ?1`,
      cleared,
      NOW - 1000,
    );
    const v = await visit("/cleared", keyEnv);
    expect(v.res.status).toBe(301);
    expect(v.res.headers.get("Location")).toBe(DEST);
    decidedOnPrimary(v);

    // An answer of Google that ended on the copy, and a new one on the primary: the warning.
    replica.live();
    const renewed = await seedLink(domainId, "renewed", DEST);
    await update(
      `UPDATE links SET safety_status = 'flagged', safety_threat = 'MALWARE',
         safety_checked_at = ?2, safety_valid_until = ?3 WHERE id = ?1`,
      renewed,
      NOW - 3 * HOUR,
      NOW - 2 * HOUR,
    );
    const old = await warmThenFreeze("/renewed", keyEnv);
    expect(await old.res.text()).toContain("This link was not checked recently.");
    await update(
      "UPDATE links SET safety_checked_at = ?2, safety_valid_until = ?3 WHERE id = ?1",
      renewed,
      NOW - 1000,
      NOW + HOUR,
    );
    const now = await visit("/renewed", keyEnv);
    expect(now.res.status).toBe(200);
    expect(await now.res.text()).toContain("This link may be unsafe");
    decidedOnPrimary(now);
  });

  it("an expiry that was removed, or added to a link with a rule", async () => {
    // Removed: the copy says expired, the primary has no expiry.
    const expired = await seedLink(domainId, "expired", DEST, { expires_at: NOW - 1000 });
    expect((await warmThenFreeze("/expired")).res.status).toBe(404);
    await update("UPDATE links SET expires_at = NULL WHERE id = ?", expired);
    const back = await visit("/expired");
    expect(back.res.status).toBe(301);
    decidedOnPrimary(back);

    // Added to a link with a click limit: the copy has no expiry, the primary is expired.
    replica.live();
    const ruled = await seedLink(domainId, "ruled", DEST, { max_clicks: 100 });
    expect((await warmThenFreeze("/ruled")).res.status).toBe(301);
    await update("UPDATE links SET expires_at = ? WHERE id = ?", NOW - 1000, ruled);
    const gone = await visit("/ruled");
    expect(gone.res.status).toBe(404);
    decidedOnPrimary(gone);
  });
});

describe("the accepted window of a replica", () => {
  it("a plain link that gets a password after the copy still redirects from the replica until it catches up", async () => {
    const id = await seedLink(domainId, "open", DEST);
    replica.freeze();
    expect((await visit("/open")).res.status).toBe(301);
    await update("UPDATE links SET password_hash = ? WHERE id = ?", NEW_HASH, id);

    // The copy has the plain link: it redirects, and the primary is not read.
    const stale = await visit("/open");
    expect(stale.res.status).toBe(301);
    expect(stale.res.headers.get("Location")).toBe(DEST);
    expect(replica.replayed.filter((sql) => sql.startsWith(LOOKUP))).toHaveLength(1);
    expect(stale.primaryCalls).toEqual([]);

    // The replica catches up: the password form.
    replica.live();
    const caught = await visit("/open");
    expect(caught.res.status).toBe(401);
  });
});
