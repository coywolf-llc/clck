import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Only src/clicks/input.ts may name CF-Connecting-IP, and no file may name another header
 * that can hold an IP address (docs/plan-phase-2.md, section 1). The test reads the source.
 */

/** Header names that can hold the visitor's IP address. */
const IP_HEADERS = [
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-pseudo-ipv4",
  "x-forwarded-for",
  "x-real-ip",
  "true-client-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "fastly-client-ip",
];

/** The only file that may read CF-Connecting-IP. */
const READER = join("src", "clicks", "input.ts");

/**
 * The webhook sender sets `X-Real-IP` to a fixed address of Cloudflare's Workers, so a
 * receiver in the Worker's own zone never gets the address of the person whose request
 * started the send (src/webhooks/deliver.ts). It may name that header only, and only to
 * write the constant.
 */
const WEBHOOK_SENDER = join("src", "webhooks", "deliver.ts");

/** The IP header names in a source text. `Forwarded` counts only as a quoted header name. */
function ipHeaderNames(source: string): string[] {
  const found = new Set<string>();
  const lower = source.toLowerCase();
  for (const name of IP_HEADERS) {
    // The whole name only, so cf-connecting-ip does not also count inside cf-connecting-ipv6.
    if (new RegExp(`(^|[^a-z0-9-])${name}($|[^a-z0-9-])`).test(lower)) found.add(name);
  }
  if (/["'`]forwarded["'`]/i.test(source)) found.add("forwarded");
  return [...found].sort();
}

/** Every source file under a folder. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx|js|mjs|cjs|jsx)$/.test(name) ? [path] : [];
  });
}

describe("IP headers in the source", () => {
  it("finds every form of a header name", () => {
    expect(ipHeaderNames('headers.get("CF-Connecting-IP")')).toEqual(["cf-connecting-ip"]);
    expect(ipHeaderNames("h.get('x-forwarded-for')")).toEqual(["x-forwarded-for"]);
    expect(ipHeaderNames("`X-Real-IP` and True-Client-IP")).toEqual([
      "true-client-ip",
      "x-real-ip",
    ]);
    expect(ipHeaderNames('get("CF-Connecting-IPv6")')).toEqual(["cf-connecting-ipv6"]);
    expect(ipHeaderNames('get("Forwarded")')).toEqual(["forwarded"]);
    expect(ipHeaderNames("the request was forwarded to the Worker")).toEqual([]);
    expect(ipHeaderNames("const zip = 1; // recipient")).toEqual([]);
  });

  it("only src/clicks/input.ts names CF-Connecting-IP, and no file names another IP header", () => {
    const problems: string[] = [];
    let readerNames: string[] = [];
    for (const dir of ["src", "shared", "admin/src"]) {
      for (const file of files(dir)) {
        const names = ipHeaderNames(readFileSync(file, "utf8"));
        if (file === READER) readerNames = names;
        else if (file === WEBHOOK_SENDER && names.join() === "x-real-ip") continue;
        else if (names.length > 0) problems.push(`${file}: ${names.join(", ")}`);
      }
    }
    expect(problems).toEqual([]);
    expect(readerNames).toEqual(["cf-connecting-ip"]);
  });

  it("the webhook sender only writes a fixed X-Real-IP, the address of Cloudflare's Workers", () => {
    const source = readFileSync(WEBHOOK_SENDER, "utf8");
    // The header is written once, with the constant, and never read.
    expect(source.match(/x-real-ip/gi)?.length).toBeGreaterThan(0);
    expect(source).toContain('"X-Real-IP": WORKERS_CLIENT_IP,');
    expect(source).toContain('export const WORKERS_CLIENT_IP = "2a06:98c0:3600::103";');
    // The sender never reads a header: not of the request that started it, not of the answer.
    expect(source).not.toMatch(/\.headers\.get\(|request\.headers|\.headers\.entries\(/);
  });
});
