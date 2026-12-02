import { describe, expect, it } from "vitest";
import {
  checkDestination,
  checkLink,
  fitText,
  LinkRuleError,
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
