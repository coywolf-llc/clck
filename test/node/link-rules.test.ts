import { describe, expect, it } from "vitest";
import {
  checkDestination,
  checkExpiresAt,
  checkLink,
  checkLinkPassword,
  checkMaxClicks,
  fitText,
  LinkRuleError,
  MAX_CLICKS_LIMIT,
  PASSWORD_MAX,
  PASSWORD_MIN,
  passwordProblem,
  TITLE_MAX,
} from "../../shared/link-rules";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { DESTINATION_MAX, NOTE_MAX, TITLE_MAX as SCHEMA_TITLE_MAX } from "../../shared/schemas";
import { LINK_RULE_CASES } from "../fixtures/link-rules";

describe("shared/link-rules.ts", () => {
  it.each(LINK_RULE_CASES)("$name", ({ input, caseSensitive, expect: wanted }) => {
    const result = checkLink(input, caseSensitive ?? false);
    if (wanted.ok) {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.link).toMatchObject(wanted.link);
    } else {
      expect(result).toMatchObject({ ok: false, code: wanted.code, field: wanted.field });
      if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
    }
  });

  it("refuses every reserved path as a slug, in any case (spec section 17)", () => {
    for (const segment of RESERVED_SEGMENTS) {
      for (const slug of [
        segment,
        segment.toUpperCase(),
        segment[0]?.toUpperCase() + segment.slice(1),
      ]) {
        for (const caseSensitive of [false, true]) {
          const result = checkLink({ slug, destination: "https://example.com/" }, caseSensitive);
          expect(result, slug).toMatchObject({ ok: false, code: "slug_reserved" });
        }
      }
    }
  });

  it("keeps the same messages as the links service had", () => {
    const message = (destination: string) => {
      try {
        checkDestination(destination);
        return null;
      } catch (e) {
        return e instanceof LinkRuleError ? `${e.code}: ${e.message}` : String(e);
      }
    };
    expect(message("nope")).toBe("invalid_destination: The destination is not a valid URL.");
    expect(message("ftp://example.com")).toBe(
      "invalid_destination: The destination must start with http:// or https://.",
    );
    expect(checkDestination("https://example.com")).toBe("https://example.com/");
  });

  it("refuses a destination with a user name or a password (review K2)", () => {
    for (const destination of [
      "https://user@example.com/",
      "https://user:pass@example.com/",
      "https://:pass@example.com/",
      "https://a%2F@malware.example/landing",
      "https://bank.example@evil.example/",
    ]) {
      expect(() => checkDestination(destination)).toThrow(/user name or a password/);
    }
    // An @ in the path or the query is no user name.
    expect(checkDestination("https://example.com/@user?mail=a@b.example")).toBe(
      "https://example.com/@user?mail=a@b.example",
    );
  });

  it("is the one source of the lengths in the request schemas", () => {
    expect(SCHEMA_TITLE_MAX).toBe(TITLE_MAX);
    expect(DESTINATION_MAX).toBe(2048);
    expect(NOTE_MAX).toBe(1000);
  });

  it("cuts a text without breaking a pair of UTF-16 units", () => {
    expect(fitText("abc", 5)).toBe("abc");
    expect(fitText("abcdef", 3)).toBe("abc");
    expect(fitText("ab😀", 3)).toBe("ab");
  });
});

/** The code of the rule that a call breaks, or null when it passes. */
function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof LinkRuleError) return `${e.code}:${e.field}`;
    throw e;
  }
}

describe("the redirect rules of a link (Phase 4)", () => {
  const now = Date.parse("2026-12-02T10:00:00Z");

  it("takes an expiry with a time zone, at least 1 minute ahead", () => {
    expect(checkExpiresAt("2026-12-02T10:01:00Z", now)).toBe(now + 60_000);
    expect(checkExpiresAt("2026-12-02T12:01:00+02:00", now)).toBe(now + 60_000);
    expect(checkExpiresAt(" 2027-01-31T23:59:59.500Z ", now)).toBe(
      Date.parse("2027-01-31T23:59:59.500Z"),
    );
    expect(checkExpiresAt(null, now)).toBeNull();
    expect(checkExpiresAt(undefined, now)).toBeNull();
    for (const value of [
      "2026-12-02T10:00:59Z", // less than 1 minute ahead
      "2026-12-01T10:00:00Z", // in the past
    ]) {
      expect(
        codeOf(() => checkExpiresAt(value, now)),
        value,
      ).toBe("invalid_expiry:expires_at");
    }
    for (const value of [
      "2027-01-31", // no time
      "2027-01-31T10:00", // no time zone
      "2027-02-30T10:00Z", // no such day
      "2027-01-31T24:00Z",
      "2027-13-01T10:00Z",
      "tomorrow",
      "1798848000000",
      "",
    ]) {
      expect(
        codeOf(() => checkExpiresAt(value, now)),
        value,
      ).toBe("invalid_expiry:expires_at");
    }
  });

  it("takes a click limit from 1 to 1,000,000,000", () => {
    expect(checkMaxClicks(1)).toBe(1);
    expect(checkMaxClicks(MAX_CLICKS_LIMIT)).toBe(1_000_000_000);
    expect(checkMaxClicks(null)).toBeNull();
    for (const value of [0, -1, 1.5, MAX_CLICKS_LIMIT + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        codeOf(() => checkMaxClicks(value)),
        String(value),
      ).toBe("invalid_max_clicks:max_clicks");
    }
  });

  it("takes a link password of 12 to 256 characters, and never puts it in a message", () => {
    expect(PASSWORD_MIN).toBe(12);
    expect(PASSWORD_MAX).toBe(256);
    expect(checkLinkPassword("twelve chars")).toBe("twelve chars");
    expect(checkLinkPassword(null)).toBeNull();
    expect(passwordProblem("p".repeat(256))).toBeNull();
    for (const value of ["short-secret", "p".repeat(257)].map((v, i) =>
      i === 0 ? v.slice(0, 11) : v,
    )) {
      let message = "";
      try {
        checkLinkPassword(value);
      } catch (e) {
        expect(e).toBeInstanceOf(LinkRuleError);
        expect((e as LinkRuleError).code).toBe("invalid_password");
        message = (e as LinkRuleError).message;
      }
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain(value);
    }
  });
});
