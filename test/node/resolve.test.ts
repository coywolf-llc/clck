import { describe, expect, it, vi } from "vitest";
import { FINAL_URL_MAX } from "../../shared/build-url";
import { checkTargeting } from "../../shared/targeting";
import { normalizeUtm } from "../../shared/utm";
import {
  ADMIN_RESERVE_ROWS,
  type ClickLimits,
  clickLimits,
  clicksCanStop,
  clicksStopped,
  clickWeight,
  type DayUsage,
  RULE_CLICK_WEIGHT,
} from "../../src/budget";
import {
  type Outcome,
  type ResolveInput,
  type ResolveLink,
  resolve,
  resolvePost,
  uncacheable,
} from "../../src/links/resolve";
import { PATH_DESTINATION, PATH_REST_CASES } from "../fixtures/path-rest";

/**
 * The rules of the redirect in Node.js (docs/plan-phase-4.md, Tasks 3 to 5): expiry, click
 * limit, the fail-closed rule of a limited link (Q127), path passthrough (Q107), the password
 * form (Q103), the preview page (Q106), and targeting with the A/B split (Q108, Q109). The router tests are in
 * test/worker/redirect.test.ts and test/worker/link-password.test.ts.
 */

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
/** The Free plan values of wrangler.jsonc. */
const FREE = clickLimits({ d1WriteBudget: 90_000, maxClicksPerDay: 7_500 });
/** The Paid plan values: no limit. */
const PAID = clickLimits({ d1WriteBudget: 0, maxClicksPerDay: 0 });

function link(extra: Partial<ResolveLink> = {}): ResolveLink {
  return {
    id: 1,
    destination: PATH_DESTINATION,
    status_code: 301,
    query_mode: "pass",
    deleted_at: null,
    path_passthrough: 0,
    password_hash: null,
    preview: 0,
    expires_at: null,
    max_clicks: null,
    counted_clicks: 0,
    targeting: null,
    safety_status: null,
    safety_checked_at: null,
    safety_threat: null,
    safety_valid_until: null,
    utm: normalizeUtm(null),
    ...extra,
  };
}

function input(extra: Partial<ResolveInput> = {}): ResolveInput {
  return {
    now: NOW,
    method: "GET",
    rest: "",
    search: "",
    limits: FREE,
    usage: null,
    isBot: () => false,
    granted: false,
    tilde: false,
    country: null,
    device: () => null,
    safeBrowsing: false,
    ...extra,
  };
}

const usage = (clickRows: number, usedRows = clickRows): DayUsage => ({
  clickRows,
  usedRows,
  marked: false,
});

describe("resolve: expiry and the click limit (Q125)", () => {
  it("redirects a link without rules, with its status, query, and UTM values", () => {
    const utm = normalizeUtm({ source: "news" });
    expect(resolve(link({ status_code: 302, utm }), input({ search: "?x=1" }))).toEqual({
      kind: "redirect",
      location: `${PATH_DESTINATION}?x=1&utm_source=news`,
      status: 302,
      noStore: false,
      limited: false,
      variant: null,
    });
  });

  it("gives the not-found behavior to a deleted link", () => {
    expect(resolve(link({ deleted_at: NOW - 1 }), input())).toEqual({
      kind: "not_found",
      reason: "deleted",
    });
  });

  it("an expiry at the time of the request or before it is expired; one minute later still redirects", () => {
    for (const at of [NOW, NOW - 1, 0]) {
      expect(resolve(link({ expires_at: at }), input())).toEqual({
        kind: "not_found",
        reason: "expired",
      });
    }
    for (const at of [NOW + 1, NOW + 60_000]) {
      expect(resolve(link({ expires_at: at }), input()).kind).toBe("redirect");
    }
  });

  it("a link at its click limit gets the not-found behavior; under it, the redirect counts it", () => {
    expect(resolve(link({ max_clicks: 3, counted_clicks: 3 }), input())).toEqual({
      kind: "not_found",
      reason: "limit_reached",
    });
    expect(resolve(link({ max_clicks: 3, counted_clicks: 7 }), input()).kind).toBe("not_found");
    expect(resolve(link({ max_clicks: 3, counted_clicks: 2 }), input())).toMatchObject({
      kind: "redirect",
      limited: true,
    });
  });

  it("an expiry comes before the click limit", () => {
    const both = link({ expires_at: NOW, max_clicks: 1, counted_clicks: 1 });
    expect(resolve(both, input())).toEqual({ kind: "not_found", reason: "expired" });
  });
});

describe("resolve: a limited link fails closed (Q100, Q127)", () => {
  const limited = link({ max_clicks: 100, counted_clicks: 5 });
  const free = FREE.budget - ADMIN_RESERVE_ROWS;

  it("gets the not-found behavior on a day when clicks are stopped; a link without a limit redirects", () => {
    const stopped: [string, ClickLimits, DayUsage | null][] = [
      ["click_rows at the click limit of the day", FREE, usage(FREE.maxClicks)],
      ["the used rows at the budget minus the reserve", FREE, usage(0, free)],
      [
        "a budget with no room for a click",
        clickLimits({ d1WriteBudget: 5_010, maxClicksPerDay: 7_500 }),
        null,
      ],
    ];
    for (const [name, limits, today] of stopped) {
      expect(resolve(limited, input({ limits, usage: today })), name).toEqual({
        kind: "not_found",
        reason: "clicks_stopped",
      });
      expect(resolve(link(), input({ limits, usage: today })).kind, name).toBe("redirect");
    }
  });

  it("redirects one click and one row under each limit", () => {
    for (const today of [usage(FREE.maxClicks - 1), usage(0, free - 1), null]) {
      expect(resolve(limited, input({ usage: today })).kind).toBe("redirect");
    }
  });

  it("redirects with the Paid plan values, whatever the usage", () => {
    expect(clicksCanStop(PAID)).toBe(false);
    const huge = usage(1e9, 1e9);
    expect(resolve(limited, input({ limits: PAID, usage: huge })).kind).toBe("redirect");
  });

  it("gives the not-found behavior to HEAD and to a bot; other links redirect them", () => {
    expect(resolve(limited, input({ method: "HEAD" }))).toEqual({
      kind: "not_found",
      reason: "head",
    });
    expect(resolve(limited, input({ isBot: () => true }))).toEqual({
      kind: "not_found",
      reason: "bot",
    });
    expect(resolve(link(), input({ method: "HEAD" })).kind).toBe("redirect");
    expect(resolve(link(), input({ isBot: () => true })).kind).toBe("redirect");
  });

  it("runs the bot test for a limited link only", () => {
    const isBot = vi.fn(() => false);
    resolve(link(), input({ isBot }));
    expect(isBot).not.toHaveBeenCalled();
    resolve(limited, input({ isBot }));
    expect(isBot).toHaveBeenCalledTimes(1);
  });
});

describe("resolve: a link with a password (Q103)", () => {
  const locked = link({ password_hash: "pbkdf2-sha256$x" });

  it("gives the form to GET and HEAD without a grant, also to a bot", () => {
    expect(resolve(locked, input())).toEqual({ kind: "password" });
    expect(resolve(locked, input({ method: "HEAD" }))).toEqual({ kind: "password" });
    expect(resolve(locked, input({ isBot: () => true }))).toEqual({ kind: "password" });
  });

  it("redirects with a grant", () => {
    expect(resolve(locked, input({ granted: true }))).toEqual({
      kind: "redirect",
      location: PATH_DESTINATION,
      status: 301,
      // A browser must not keep the redirect of a link with a password (review D4).
      noStore: true,
      limited: false,
      variant: null,
    });
  });

  it("checks expiry and the click limit before the form", () => {
    expect(resolve(link({ ...locked, expires_at: NOW }), input())).toEqual({
      kind: "not_found",
      reason: "expired",
    });
    const limitedLocked = link({ ...locked, max_clicks: 5 });
    expect(resolve(limitedLocked, input({ method: "HEAD" }))).toMatchObject({ reason: "head" });
    expect(resolve(limitedLocked, input())).toEqual({ kind: "password" });
  });

  it("shows the form first, then the preview page", () => {
    const both = link({ ...locked, preview: 1 });
    expect(resolve(both, input())).toEqual({ kind: "password" });
    expect(resolve(both, input({ granted: true }))).toMatchObject({ kind: "preview" });
  });
});

describe("resolve: the preview page (Q106)", () => {
  it("shows the final URL for a link with preview on, and for the ~ suffix", () => {
    const utm = normalizeUtm({ source: "news" });
    const expected = {
      kind: "preview",
      location: `${PATH_DESTINATION}/a?x=1&utm_source=news`,
      limited: false,
      variant: null,
      threat: null,
    };
    const on = link({ preview: 1, utm, path_passthrough: 1 });
    expect(resolve(on, input({ rest: "a", search: "?x=1" }))).toEqual(expected);
    const off = link({ utm, path_passthrough: 1 });
    expect(resolve(off, input({ rest: "a", search: "?x=1", tilde: true }))).toEqual(expected);
    expect(resolve(off, input({ rest: "a", search: "?x=1" })).kind).toBe("redirect");
  });

  it("keeps the rules of a limited link", () => {
    const limited = link({ preview: 1, max_clicks: 3 });
    expect(resolve(limited, input())).toMatchObject({ kind: "preview", limited: true });
    expect(resolve(limited, input({ method: "HEAD" }))).toMatchObject({ reason: "head" });
    expect(resolve(limited, input({ isBot: () => true }))).toMatchObject({ reason: "bot" });
    expect(resolve(link({ preview: 1, deleted_at: 1 }), input())).toMatchObject({
      reason: "deleted",
    });
  });
});

describe("resolve: the Safe Browsing pages (Q116)", () => {
  const HOUR = 60 * 60_000;
  const key = { safeBrowsing: true };

  /** A match whose answer is valid for another 5 minutes. */
  const valid = { safety_valid_until: NOW + 5 * 60_000 };

  it("gives a flagged link the warning page, not the redirect, with its threat", () => {
    const l = link({
      safety_status: "flagged",
      safety_threat: "MALWARE",
      safety_checked_at: 1,
      ...valid,
    });
    expect(resolve(l, input(key))).toEqual({
      kind: "unsafe",
      location: PATH_DESTINATION,
      limited: false,
      variant: null,
      threat: "MALWARE",
    });
    // Before the preview page and the ~ suffix.
    expect(resolve({ ...l, preview: 1 }, input(key)).kind).toBe("unsafe");
    expect(resolve(l, input({ ...key, tilde: true })).kind).toBe("unsafe");
  });

  it("gives the warning for any destination: the flag covers the rules and the variants", () => {
    const checked = checkTargeting({
      rules: [{ id: "de", countries: ["DE"], destination: "https://example.com/de" }],
    });
    const targeting = checked.ok ? checked.json : null;
    const l = link({
      targeting,
      safety_status: "flagged",
      safety_threat: "SOCIAL_ENGINEERING",
      ...valid,
    });
    expect(resolve(l, input({ ...key, country: "DE" }))).toMatchObject({
      kind: "unsafe",
      location: "https://example.com/de",
      variant: "r:de",
    });
    expect(resolve(l, input({ ...key, country: "US" }))).toMatchObject({ kind: "unsafe" });
  });

  it("gives the warning only while Google's answer is valid, then the neutral page (Google's rule)", () => {
    const flagged = { safety_status: "flagged", safety_threat: "MALWARE", safety_checked_at: 1 };
    const neutral = {
      kind: "stale",
      location: PATH_DESTINATION,
      limited: false,
      variant: null,
      threat: null,
    };
    // One millisecond before the end, the warning. At the end and after it, the neutral page
    // with no threat. A flag without a validity never shows the warning.
    const until = NOW + 1;
    expect(resolve(link({ ...flagged, safety_valid_until: until }), input(key)).kind).toBe(
      "unsafe",
    );
    expect(resolve(link({ ...flagged, safety_valid_until: NOW }), input(key))).toEqual(neutral);
    expect(resolve(link({ ...flagged, safety_valid_until: NOW - HOUR }), input(key))).toEqual(
      neutral,
    );
    expect(resolve(link({ ...flagged, safety_valid_until: null }), input(key))).toEqual(neutral);
    // Still never a redirect, also with the preview page and the ~ suffix, and with a key only.
    const stale = link({ ...flagged, safety_valid_until: NOW - 1, preview: 1 });
    expect(resolve(stale, input({ ...key, tilde: true })).kind).toBe("stale");
    expect(resolve(stale, input()).kind).toBe("preview");
    // A validity on a link that is not flagged changes nothing.
    const ok = link({ safety_status: "ok", safety_checked_at: 1, safety_valid_until: NOW + HOUR });
    expect(resolve(ok, input(key)).kind).toBe("redirect");
  });

  it("redirects a pending link of 23 hours and pages one of 25 hours", () => {
    const young = link({ safety_status: "pending", safety_checked_at: NOW - 23 * HOUR });
    expect(resolve(young, input(key)).kind).toBe("redirect");
    const old = link({ safety_status: "pending", safety_checked_at: NOW - 25 * HOUR });
    expect(resolve(old, input(key))).toEqual({
      kind: "unchecked",
      location: PATH_DESTINATION,
      limited: false,
      variant: null,
      threat: null,
    });
    // Exactly 24 hours still redirects. A pending link without a time is paged.
    const edge = link({ safety_status: "pending", safety_checked_at: NOW - 24 * HOUR });
    expect(resolve(edge, input(key)).kind).toBe("redirect");
    const noTime = link({ safety_status: "pending", safety_checked_at: null });
    expect(resolve(noTime, input(key)).kind).toBe("unchecked");
  });

  it("redirects every link without a key, and an imported or ok link with one", () => {
    for (const s of [
      { safety_status: "flagged", safety_threat: "MALWARE", safety_checked_at: 1 },
      { safety_status: "pending", safety_checked_at: NOW - 25 * HOUR },
    ]) {
      expect(resolve(link(s), input()).kind).toBe("redirect");
    }
    expect(resolve(link({ safety_status: null }), input(key)).kind).toBe("redirect");
    expect(resolve(link({ safety_status: "ok", safety_checked_at: 1 }), input(key)).kind).toBe(
      "redirect",
    );
  });

  it("keeps the password form, the expiry, and the limit rules first", () => {
    const flagged = { safety_status: "flagged", safety_threat: "MALWARE" };
    expect(resolve(link({ ...flagged, password_hash: "x" }), input(key)).kind).toBe("password");
    expect(resolve(link({ ...flagged, expires_at: NOW }), input(key)).kind).toBe("not_found");
    expect(
      resolve(link({ ...flagged, max_clicks: 1 }), input({ ...key, method: "HEAD" })).kind,
    ).toBe("not_found");
    // A limited link that is flagged records its click on the warning page.
    expect(resolve(link({ ...flagged, ...valid, max_clicks: 5 }), input(key))).toMatchObject({
      kind: "unsafe",
      limited: true,
    });
  });
});

describe("uncacheable: no browser keeps the redirect of a link with rules (review D4)", () => {
  it("is true for an expiry, a click limit, a password, targeting, and a Safe Browsing state other than ok", () => {
    const rules = checkTargeting({
      split: [
        { id: "a", weight: 1, destination: null },
        { id: "b", weight: 1, destination: null },
      ],
    });
    for (const [name, extra, expected] of [
      ["no rule", {}, false],
      ["path passthrough", { path_passthrough: 1 }, false],
      ["a preview off", { preview: 0 }, false],
      ["Safe Browsing: no match", { safety_status: "ok" }, false],
      ["an expiry", { expires_at: NOW + 60_000 }, true],
      ["a click limit", { max_clicks: 5 }, true],
      ["a password", { password_hash: "pbkdf2-sha256$x" }, true],
      ["targeting", { targeting: rules.ok ? rules.json : null }, true],
      ["Safe Browsing: pending", { safety_status: "pending" }, true],
      ["Safe Browsing: flagged", { safety_status: "flagged" }, true],
    ] as const) {
      expect(uncacheable(link(extra as Partial<ResolveLink>)), name).toBe(expected);
    }
  });
});

describe("resolvePost: the password form", () => {
  const post = (l: ResolveLink, extra: Partial<ResolveInput> = {}) =>
    resolvePost(l, { now: NOW, rest: "", limits: FREE, usage: null, ...extra });
  const locked = link({ password_hash: "pbkdf2-sha256$x" });

  it("checks a link with a password", () => {
    expect(post(locked)).toEqual({ kind: "check" });
  });

  it("gives 405 to a link without a password", () => {
    expect(post(link())).toEqual({ kind: "no_password" });
  });

  it("gives the not-found behavior to a link that does not redirect, before the check", () => {
    expect(post(link({ ...locked, deleted_at: 1 }))).toMatchObject({ reason: "deleted" });
    expect(post(link({ ...locked, expires_at: NOW }))).toMatchObject({ reason: "expired" });
    expect(post(link({ ...locked, max_clicks: 2, counted_clicks: 2 }))).toMatchObject({
      reason: "limit_reached",
    });
    const stopped = usage(FREE.maxClicks);
    expect(post(link({ ...locked, max_clicks: 2 }), { usage: stopped })).toMatchObject({
      reason: "clicks_stopped",
    });
    // An expired link without a password is not found, not 405.
    expect(post(link({ expires_at: NOW }))).toMatchObject({ reason: "expired" });
    // A rest of the path that the GET refuses.
    expect(post(link({ ...locked, path_passthrough: 1 }), { rest: "a%2fb" })).toMatchObject({
      reason: "path",
    });
  });

  it("tells nothing of the destination before the check: no length and no query names (review S4)", () => {
    // The final URL of these requests is longer than 8,192 characters, or not: the POST answer
    // is the same. Only the GET after "Continue" builds the final URL.
    const withUtm = link({ ...locked, utm: normalizeUtm({ campaign: "spring" }) });
    for (const search of [
      `?z=${"b".repeat(FINAL_URL_MAX)}`,
      `?utm_campaign=${"a".repeat(FINAL_URL_MAX)}`,
      "?x=1",
    ]) {
      expect(post(withUtm, { search }), search.slice(0, 20)).toEqual({ kind: "check" });
    }
    const passthrough = link({ ...locked, path_passthrough: 1 });
    expect(post(passthrough, { rest: "a".repeat(FINAL_URL_MAX) })).toEqual({ kind: "check" });
    // A rest that restProblem() refuses is still refused: it says nothing of the destination.
    expect(post(passthrough, { rest: "..;/admin" })).toMatchObject({ reason: "path" });
    // With path passthrough off, the rest is ignored.
    expect(post(locked, { rest: "a%2fb" })).toEqual({ kind: "check" });
  });
});

describe("resolve: path passthrough (Q107)", () => {
  const on = link({ path_passthrough: 1 });
  const off = link();

  it.each(PATH_REST_CASES)("$name", ({ rest, final }) => {
    const result = resolve(on, input({ rest }));
    if (final === null) {
      expect(result).toEqual({ kind: "not_found", reason: "path" });
    } else {
      expect(result).toMatchObject({ kind: "redirect", location: final });
    }
    // With path passthrough off, every rest is ignored.
    expect(resolve(off, input({ rest }))).toMatchObject({
      kind: "redirect",
      location: PATH_DESTINATION,
    });
  });

  it("refuses dot segments and backslashes that only a direct call can send (the URL parser removes them)", () => {
    for (const rest of ["../x", "./x", "a/../b", "a/./b", "..", ".", "a\\b", "\\evil.example"]) {
      expect(resolve(on, input({ rest })), rest).toEqual({ kind: "not_found", reason: "path" });
    }
  });

  it("never sends a request path to another host (review finding 14)", () => {
    // `/gh//evil.example/x`: the rest starts with an empty segment.
    expect(resolve(on, input({ rest: "/evil.example/x" }))).toEqual({
      kind: "not_found",
      reason: "path",
    });
    const tries = [
      "@evil.example",
      "%40evil.example",
      ":443@evil.example/x",
      "evil.example",
      "x?@evil.example",
      "x#@evil.example",
      "%3A%2F%2Fevil.example",
      "https:%2F%2Fevil.example",
      ...PATH_REST_CASES.map((c) => c.rest),
    ];
    for (const rest of tries) {
      const result = resolve(on, input({ rest }));
      if (result.kind === "redirect") {
        expect(new URL(result.location).host, rest).toBe("github.com");
        expect(result.location.startsWith(`${PATH_DESTINATION}/`) || rest === "", rest).toBe(true);
      }
    }
  });

  it("refuses a final URL of more than 8,192 characters", () => {
    const fits = "a".repeat(FINAL_URL_MAX - PATH_DESTINATION.length - 1);
    const over = `${fits}b`;
    const ok = resolve(on, input({ rest: fits }));
    expect(ok.kind === "redirect" && ok.location.length).toBe(FINAL_URL_MAX);
    expect(resolve(on, input({ rest: over }))).toEqual({ kind: "not_found", reason: "path" });
    // The query of the request counts too, also without path passthrough.
    expect(resolve(off, input({ search: `?q=${"x".repeat(FINAL_URL_MAX)}` }))).toEqual({
      kind: "not_found",
      reason: "path",
    });
  });
});

describe("the stop test and the click weight (src/budget.ts)", () => {
  it("clicksStopped(): each limit, with 0 as no limit", () => {
    const free = FREE.budget - FREE.reserve;
    expect(clicksStopped(FREE, null)).toBe(false);
    expect(clicksStopped(FREE, usage(FREE.maxClicks - 1, free - 1))).toBe(false);
    expect(clicksStopped(FREE, usage(FREE.maxClicks, 0))).toBe(true);
    expect(clicksStopped(FREE, usage(0, free))).toBe(true);
    const noDailyLimit = clickLimits({ d1WriteBudget: 90_000, maxClicksPerDay: 0 });
    // The budget still caps the clicks of a day (maxClicksInBudget).
    expect(noDailyLimit.maxClicks).toBeGreaterThan(0);
    const noBudget = clickLimits({ d1WriteBudget: 0, maxClicksPerDay: 100 });
    expect(clicksStopped(noBudget, usage(99, 1e9))).toBe(false);
    expect(clicksStopped(noBudget, usage(100, 0))).toBe(true);
    expect(clicksStopped(PAID, usage(1e9, 1e9))).toBe(false);
    const off = clickLimits({ d1WriteBudget: 5_010, maxClicksPerDay: 7_500 });
    expect(off.off).toBe(true);
    expect(clicksStopped(off, null)).toBe(true);
    expect(clicksCanStop(off)).toBe(true);
    expect(clicksCanStop(noBudget)).toBe(true);
  });

  it("a click on a limited link, or with a variant, weighs 2 (Q110)", () => {
    expect(RULE_CLICK_WEIGHT).toBe(2);
    expect(clickWeight({ limited: false })).toBe(1);
    expect(clickWeight({ limited: false, variant: null })).toBe(1);
    expect(clickWeight({ limited: true })).toBe(2);
    expect(clickWeight({ limited: false, variant: "s:a" })).toBe(2);
    expect(clickWeight({ limited: true, variant: "r:r1" })).toBe(2);
  });
});

describe("resolve: targeting and the A/B split (Q108, Q109)", () => {
  const json = (value: unknown): string => {
    const r = checkTargeting(value);
    if (!r.ok || r.json === null) throw new Error("bad targeting");
    return r.json;
  };
  const rules = json({
    rules: [
      { id: "de", countries: ["DE"], destination: "https://example.com/de" },
      { id: "mob", devices: ["mobile"], destination: "https://example.com/m" },
    ],
  });
  const split = json({
    rules: [{ id: "de", countries: ["DE"], destination: "https://example.com/de" }],
    split: [
      { id: "a", weight: 1, destination: null },
      { id: "b", weight: 1, destination: "https://example.com/b" },
    ],
  });
  const never = () => {
    throw new Error("read when it is not needed");
  };
  /** The outcome of a split for a bucket. */
  const pick = (l: ResolveLink, i: ResolveInput, bucket: number): Outcome => {
    const r = resolve(l, i);
    if (r.kind !== "split") throw new Error(`no split: ${r.kind}`);
    return r.pick(bucket);
  };

  it("a rule gives its destination, with the rest of the path, the query, and the UTM values", () => {
    const utm = normalizeUtm({ source: "news" });
    const l = link({ targeting: rules, path_passthrough: 1, utm });
    expect(resolve(l, input({ country: "DE", rest: "a", search: "?x=1", device: never }))).toEqual({
      kind: "redirect",
      location: "https://example.com/de/a?x=1&utm_source=news",
      status: 301,
      noStore: true,
      limited: false,
      variant: "r:de",
    });
    expect(resolve(l, input({ country: "US", device: () => "mobile" }))).toMatchObject({
      location: "https://example.com/m?utm_source=news",
      variant: "r:mob",
    });
    // No rule matches: the link's own destination, and no variant.
    expect(resolve(l, input({ country: "US", device: () => "desktop" }))).toMatchObject({
      location: `${PATH_DESTINATION}?utm_source=news`,
      variant: null,
    });
    // A rest that path passthrough refuses: not found, for a rule too.
    expect(resolve(l, input({ country: "DE", rest: "a%2fb" }))).toEqual({
      kind: "not_found",
      reason: "path",
    });
  });

  it("the split decides when no rule matches: the caller gives the bucket", () => {
    const l = link({ targeting: split });
    expect(resolve(l, input({ country: "DE" }))).toMatchObject({ variant: "r:de" });
    expect(resolve(l, input({ country: "US" })).kind).toBe("split");
    expect(pick(l, input(), 0)).toEqual({
      kind: "redirect",
      location: PATH_DESTINATION,
      status: 301,
      noStore: true,
      limited: false,
      variant: "s:a",
    });
    expect(pick(l, input(), 9_999)).toMatchObject({
      location: "https://example.com/b",
      variant: "s:b",
    });
    // The preview page and the ~ suffix show the destination of the variant.
    expect(pick(l, input({ tilde: true }), 9_999)).toEqual({
      kind: "preview",
      location: "https://example.com/b",
      limited: false,
      variant: "s:b",
      threat: null,
    });
    expect(pick(link({ targeting: split, preview: 1 }), input(), 0)).toMatchObject({
      kind: "preview",
      variant: "s:a",
    });
    // A limited link keeps its rules.
    expect(pick(link({ targeting: split, max_clicks: 5 }), input(), 0)).toMatchObject({
      limited: true,
      variant: "s:a",
    });
  });

  it("no bucket is asked for a link that does not redirect, the password form, or a rule", () => {
    const cases: [ResolveLink, Partial<ResolveInput>][] = [
      [link({ targeting: split, deleted_at: 1 }), {}],
      [link({ targeting: split, expires_at: NOW }), {}],
      [link({ targeting: split, max_clicks: 1, counted_clicks: 1 }), {}],
      [link({ targeting: split, max_clicks: 5 }), { method: "HEAD" }],
      [link({ targeting: split, max_clicks: 5 }), { isBot: () => true }],
      [link({ targeting: split, password_hash: "x" }), {}],
      [link({ targeting: split }), { country: "DE" }],
    ];
    for (const [l, extra] of cases) {
      expect(resolve(l, input(extra)).kind).not.toBe("split");
    }
    // With a grant, the password form gives way to the split.
    expect(
      resolve(link({ targeting: split, password_hash: "x" }), input({ granted: true })).kind,
    ).toBe("split");
  });

  it("reads the device only for a rule that names one", () => {
    let reads = 0;
    const device = () => {
      reads += 1;
      return "mobile" as const;
    };
    resolve(link({ targeting: split }), input({ country: "US", device }));
    expect(reads).toBe(0);
    resolve(link({ targeting: rules }), input({ country: "DE", device }));
    expect(reads).toBe(0);
    resolve(link({ targeting: rules }), input({ country: "US", device }));
    expect(reads).toBe(1);
  });

  it("targeting JSON that cannot be read is no targeting", () => {
    expect(resolve(link({ targeting: "{" }), input({ country: "DE" }))).toMatchObject({
      kind: "redirect",
      location: PATH_DESTINATION,
      variant: null,
    });
  });

  it("a POST checks the rest with the link's own destination, and chooses no target", () => {
    const l = link({ targeting: split, password_hash: "x" });
    expect(resolvePost(l, input())).toEqual({ kind: "check" });
  });
});
