import { describe, expect, it } from "vitest";
import {
  buildDestination,
  FINAL_URL_MAX,
  finalUrl,
  joinRest,
  restProblem,
} from "../../shared/build-url";
import { normalizeUtm } from "../../shared/utm";
import { PATH_DESTINATION, PATH_REST_CASES } from "../fixtures/path-rest";

const noUtm = normalizeUtm(null);

describe("path passthrough: the rest of the path (Q107)", () => {
  it.each(PATH_REST_CASES)("$name", ({ rest, final }) => {
    expect(finalUrl(PATH_DESTINATION, "pass", noUtm, "", rest)).toBe(final);
    expect(restProblem(rest) === null).toBe(final !== null);
  });

  it("keeps the query of the destination, and adds the incoming query and the UTM values after the path", () => {
    const utm = normalizeUtm({ source: "news" });
    expect(finalUrl("https://example.com/base?ref=a#top", "pass", utm, "?x=1", "p/q")).toBe(
      "https://example.com/base/p/q?ref=a&x=1&utm_source=news#top",
    );
    // `/gh/clck?x=1` with the query mode `pass`.
    expect(finalUrl(PATH_DESTINATION, "pass", noUtm, "?x=1", "clck")).toBe(
      "https://github.com/coywolf/clck?x=1",
    );
    expect(finalUrl(PATH_DESTINATION, "drop", noUtm, "?x=1", "clck")).toBe(
      "https://github.com/coywolf/clck",
    );
  });

  it("joins to a destination whose path ends with a slash without a double slash", () => {
    expect(joinRest("https://example.com/", "a/b")).toBe("https://example.com/a/b");
    expect(joinRest("https://example.com", "a")).toBe("https://example.com/a");
    expect(joinRest("https://example.com/docs/", "x")).toBe("https://example.com/docs/x");
  });

  it("never changes the host, also with characters that the parser treats in a special way", () => {
    for (const rest of ["@evil.example", ":8080/x", "x?y=1#z", "%40evil.example", "x;y", "~user"]) {
      const out = joinRest("https://example.com/a", rest);
      expect(out === null || new URL(out).origin === "https://example.com", rest).toBe(true);
    }
    // `?` and `#` in a rest go into the path, encoded.
    expect(joinRest("https://example.com/a", "x?y#z")).toBe("https://example.com/a/x%3Fy%23z");
  });

  it("refuses a final URL of more than 8,192 characters", () => {
    const base = `${PATH_DESTINATION}/`;
    const fits = "a".repeat(FINAL_URL_MAX - base.length);
    expect(finalUrl(PATH_DESTINATION, "pass", noUtm, "", fits)).toHaveLength(FINAL_URL_MAX);
    expect(finalUrl(PATH_DESTINATION, "pass", noUtm, "", `${fits}a`)).toBeNull();
    // The UTM values count too.
    expect(finalUrl(PATH_DESTINATION, "pass", normalizeUtm({ source: "x" }), "", fits)).toBeNull();
  });

  it("without a rest, the final URL is the one of buildDestination()", () => {
    const utm = normalizeUtm({ campaign: "spring" });
    expect(finalUrl("https://example.com/a?b=1", "pass", utm, "?c=2", "")).toBe(
      buildDestination("https://example.com/a?b=1", "pass", utm, "?c=2"),
    );
  });
});
