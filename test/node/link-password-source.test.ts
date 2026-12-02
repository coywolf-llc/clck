import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Rules of the link password code that a test reads in the source (docs/plan-phase-4.md,
 * Task 4, Q104): the MAC of a grant is compared in constant time, no file but the two of the
 * check reads the cookie or the password field, and the password path reads no IP header.
 */

const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");
const SOURCE = read("src", "auth", "link-password.ts");
const PAGES = read("src", "routes", "link-pages.ts");

/** The source without comments, so a word in a comment does not count. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("link password source", () => {
  it("compares the MAC of a grant with timingSafeEqual(), never with === or !==", () => {
    const body = code(SOURCE);
    expect(body).toMatch(/timingSafeEqual\(fromB64url\(grant\.mac\), expected\)/);
    for (const line of body.split("\n")) {
      if (/\bmac\b|expected/i.test(line)) {
        expect(line, line).not.toMatch(/===|!==|==|!=/);
      }
    }
  });

  it("does not log, and reads no IP header", () => {
    for (const text of [SOURCE, PAGES]) {
      const body = code(text);
      expect(body).not.toMatch(/console\./);
      expect(body.toLowerCase()).not.toMatch(/connecting-ip|forwarded|real-ip|client-ip/);
    }
  });

  it("builds the Continue URL from parts, never from the request path", () => {
    const body = code(PAGES);
    expect(body).not.toMatch(/url\.pathname|request\.url/);
    expect(body).toMatch(/`\/\$\{encodeURIComponent\(path\.slug\)\}/);
  });
});
