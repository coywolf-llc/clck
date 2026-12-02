import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Only src/clicks/input.ts may read CF-Connecting-IP, and no file may name another header
 * that can hold an IP address (docs/plan-phase-2.md, section 1), except the one constant
 * write of the webhook sender. The test reads the source.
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
 * The one exception (AGENTS.md): the webhook sender writes the fixed address of Cloudflare's
 * Workers into `X-Real-IP`, so a receiver in the Worker's own zone never gets the address of
 * the person whose request started the send (src/webhooks/deliver.ts). It may name this one
 * header only, one time, only to write the constant, and it may read no header at all. It
 * must not set `CF-Connecting-IP`: Cloudflare can refuse a request with that header (error
 * 1000).
 */
const WEBHOOK_SENDER = join("src", "webhooks", "deliver.ts");

/** The only line of the webhook sender that may name an IP header. */
const SENDER_WRITES = ['"X-Real-IP": WORKERS_CLIENT_IP,'];

/** The only line that may give the constant its value: the address of Cloudflare's Workers. */
const SENDER_CONSTANT = 'export const WORKERS_CLIENT_IP = "2a06:98c0:3600::103";';

/** A source text without its comments. (No string of the sender has `//` or a comment mark.) */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * What is wrong with the source of the webhook sender. Empty when it only writes the constant
 * into `X-Real-IP` and reads no header.
 */
function senderProblems(source: string): string[] {
  const problems: string[] = [];
  const code = withoutComments(source);
  const lines = code.split("\n").map((l) => l.trim());

  // 1. An IP header is named only in the one constant write, one time.
  const naming = lines.filter((l) => ipHeaderNames(l).length > 0);
  if ([...naming].sort().join("\n") !== [...SENDER_WRITES].sort().join("\n")) {
    problems.push(`IP header lines: ${JSON.stringify(naming)}`);
  }
  if (ipHeaderNames(code).join() !== "x-real-ip") {
    problems.push(`IP header names: ${ipHeaderNames(code).join()}`);
  }

  // 2. The constant is set one time, to the fixed address, and used only in the one write.
  const constant = lines.filter((l) => l.includes("WORKERS_CLIENT_IP"));
  if ([...constant].sort().join("\n") !== [SENDER_CONSTANT, ...SENDER_WRITES].sort().join("\n")) {
    problems.push(`WORKERS_CLIENT_IP lines: ${JSON.stringify(constant)}`);
  }

  // 3. No header is read: no headers object of a request or an answer, no `Request`, and the
  //    local `headers` is only made and passed to `fetch`.
  const reads: [string, RegExp][] = [
    ["a .headers property", /\.\s*headers\b/],
    ["a .header() call", /\.\s*header\s*\(/],
    ["a Headers object", /\bHeaders\b/],
    ["a Request", /\bRequest\b|\.req\b|\.raw\b/],
    ["a read of the local headers", /\bheaders\s*(\.|\[|\?\.)/],
  ];
  for (const [what, pattern] of reads) {
    if (pattern.test(code)) problems.push(`the sender has ${what}`);
  }
  const local = lines.filter((l) => /\bheaders\b/.test(l));
  if (local.join("\n") !== ["const headers = {", "headers,"].join("\n")) {
    problems.push(`lines with headers: ${JSON.stringify(local)}`);
  }

  // 4. No other address is written in the file.
  const addresses = code.match(/\b\d{1,3}(\.\d{1,3}){3}\b|[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,}/gi);
  if ((addresses ?? []).join() !== "2a06:98c0:3600::103") {
    problems.push(`addresses: ${JSON.stringify(addresses)}`);
  }
  return problems;
}

/**
 * The second file that may name `X-Real-IP` (AGENTS.md): src/outbound/fetch.ts, the one sender
 * of the Phase 4 requests to other hosts. It writes the same constant, imported from the webhook
 * sender, into the same header, and reads one header only: `Location` of an answer.
 */
const OUTBOUND_SENDER = join("src", "outbound", "fetch.ts");

/** The lines of the outbound sender that may name the constant: its import and its one write. */
const OUTBOUND_CONSTANT_LINES = [
  'import { WORKERS_CLIENT_IP } from "../webhooks/deliver";',
  '"X-Real-IP": WORKERS_CLIENT_IP,',
];

/** The one header that the outbound sender reads, from the answer of a redirect. */
const OUTBOUND_READ = 'const location = redirect ? res.headers.get("Location") : null;';

/** What is wrong with the source of the outbound sender. Empty when it follows the rules. */
function outboundProblems(source: string): string[] {
  const problems: string[] = [];
  const code = withoutComments(source);
  const lines = code.split("\n").map((l) => l.trim());
  // 1. An IP header is named only in the one write of the constant.
  const naming = lines.filter((l) => ipHeaderNames(l).length > 0);
  if (naming.join("\n") !== '"X-Real-IP": WORKERS_CLIENT_IP,') {
    problems.push(`IP header lines: ${JSON.stringify(naming)}`);
  }
  // 2. The constant comes from the webhook sender and is used only in that write.
  const constant = lines.filter((l) => l.includes("WORKERS_CLIENT_IP"));
  if (constant.join("\n") !== OUTBOUND_CONSTANT_LINES.join("\n")) {
    problems.push(`WORKERS_CLIENT_IP lines: ${JSON.stringify(constant)}`);
  }
  // 3. No header is read but `Location` of the answer, and no request is in the file.
  const reads = lines.filter((l) => /\.\s*headers\b|\bHeaders\b|\.\s*header\s*\(/.test(l));
  if (reads.join("\n") !== OUTBOUND_READ) problems.push(`header reads: ${JSON.stringify(reads)}`);
  if (/\bRequest\b(?!Init)|\.req\b|\.raw\b/.test(code)) problems.push("the sender has a Request");
  const rest = lines.filter((l) => l !== OUTBOUND_READ).join("\n");
  if (/\bheaders\s*(\.|\[|\?\.)/.test(rest)) problems.push("the sender reads its own headers");
  // 4. No address is written in the file.
  if (/\b\d{1,3}(\.\d{1,3}){3}\b|[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,}/i.test(code)) {
    problems.push("an address in the code");
  }
  return problems;
}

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
        // The two senders have their own, stricter tests below.
        else if (file === WEBHOOK_SENDER || file === OUTBOUND_SENDER) continue;
        else if (names.length > 0) problems.push(`${file}: ${names.join(", ")}`);
      }
    }
    expect(problems).toEqual([]);
    expect(readerNames).toEqual(["cf-connecting-ip"]);
  });

  it("only the uniques hash and the A/B bucket call readVisitor(), the one reader of the address (Q109)", () => {
    const callers: string[] = [];
    for (const dir of ["src", "shared", "admin/src"]) {
      for (const file of files(dir)) {
        if (file === READER) continue;
        if (/\breadVisitor\b/.test(withoutComments(readFileSync(file, "utf8")))) callers.push(file);
      }
    }
    expect(callers.sort()).toEqual(
      [join("src", "clicks", "split.ts"), join("src", "clicks", "visitor-hash.ts")].sort(),
    );
    // Both pass the result straight to one HMAC in memory: neither file stores, logs, or sends.
    for (const file of callers) {
      const code = withoutComments(readFileSync(file, "utf8"));
      expect(code, file).not.toMatch(/console\.|fetch\(|\.prepare\(|\.batch\(|env\.DB/);
    }
  });

  it("the webhook sender only writes the fixed address of Cloudflare's Workers into X-Real-IP, and never sets CF-Connecting-IP", () => {
    expect(senderProblems(readFileSync(WEBHOOK_SENDER, "utf8"))).toEqual([]);
  });

  it("the outbound sender only writes the same constant into X-Real-IP, and reads only Location of an answer", () => {
    expect(outboundProblems(readFileSync(OUTBOUND_SENDER, "utf8"))).toEqual([]);
  });

  it("the guard of the outbound sender refuses a read, a second IP header, and another value", () => {
    const source = readFileSync(OUTBOUND_SENDER, "utf8");
    const write = '"X-Real-IP": WORKERS_CLIENT_IP,';
    expect(source).toContain(write);
    expect(source).toContain(OUTBOUND_READ);
    const variants: Record<string, string> = {
      "CF-Connecting-IP in place of X-Real-IP": source.replace(
        write,
        '"CF-Connecting-IP": WORKERS_CLIENT_IP,',
      ),
      "a second IP header": source.replace(
        write,
        `${write}\n  "X-Forwarded-For": WORKERS_CLIENT_IP,`,
      ),
      "another value": source.replace(write, '"X-Real-IP": "203.0.113.7",'),
      "a header that is not written": source.replace(write, ""),
      "another header of the answer": source.replace(
        OUTBOUND_READ,
        `${OUTBOUND_READ} const cookie = res.headers.get("Set-Cookie");`,
      ),
      "a header of a request": source.replace(
        "const status = res.status;",
        'const status = res.status; const ua = incoming.headers.get("User-Agent");',
      ),
      "a Request": source.replace(
        "const status = res.status;",
        "const status = res.status; const r = new Request(request.url);",
      ),
    };
    for (const [name, text] of Object.entries(variants)) {
      expect(text, name).not.toBe(source);
      expect(outboundProblems(text), name).not.toEqual([]);
    }
  });

  it("the guard of the webhook sender refuses a header that is read, a second IP header (also CF-Connecting-IP), and another value", () => {
    const source = readFileSync(WEBHOOK_SENDER, "utf8");
    const write = '"X-Real-IP": WORKERS_CLIENT_IP,';
    expect(source).toContain(write);
    const variants: Record<string, string> = {
      "a read with the constant as the default": source.replace(
        write,
        '"X-Real-IP": h.get("X-Real-IP") ?? WORKERS_CLIENT_IP,',
      ),
      "a read in another line": source.replace(
        write,
        `${write}\n  "X-Trace": request.headers.get("CF-Connecting-IP") ?? "",`,
      ),
      "CF-Connecting-IP set again, with the constant": source.replace(
        write,
        `${write}\n  "CF-Connecting-IP": WORKERS_CLIENT_IP,`,
      ),
      "CF-Connecting-IP set again, in the fetch call": source.replace(
        "const headers = {",
        'const headers = {\n        "cf-connecting-ip": "2a06:98c0:3600::103",',
      ),
      "CF-Connecting-IP in place of X-Real-IP": source.replace(
        write,
        '"CF-Connecting-IP": WORKERS_CLIENT_IP,',
      ),
      "a second IP header": source.replace(
        write,
        `${write}\n  "X-Forwarded-For": WORKERS_CLIENT_IP,`,
      ),
      "a header that is not written": source.replace(write, ""),
      "another value": source.replace(write, '"X-Real-IP": clientAddress,'),
      "another constant": source.replace("2a06:98c0:3600::103", "203.0.113.7"),
      "a second assignment": source.replace(write, `${write}\n  WORKERS_CLIENT_IP: "x",`),
      "a headers object of the answer": source.replace(
        "httpStatus = res.status;",
        'httpStatus = res.status; const via = res.headers.get("via");',
      ),
      "the headers of the request that started the send": source.replace(
        "const headers = {",
        "const headers = { ...incoming.headers,",
      ),
      "the local headers read as a value": source.replace(
        "httpStatus = res.status;",
        'httpStatus = res.status; const seen = headers["X-Real-IP"];',
      ),
      "a Hono header call": source.replace(
        "httpStatus = res.status;",
        'httpStatus = res.status; const ua = c.req.header("User-Agent");',
      ),
      "a name in a comment only is fine, but an address in code is not": source.replace(
        "httpStatus = res.status;",
        'httpStatus = res.status; const where = "198.51.100.4";',
      ),
    };
    for (const [name, text] of Object.entries(variants)) {
      expect(text, name).not.toBe(source);
      expect(senderProblems(text), name).not.toEqual([]);
    }
    // A comment may name the headers.
    expect(
      senderProblems(`${source}\n// X-Real-IP is a constant. CF-Connecting-IP is not set.\n`),
    ).toEqual([]);
  });
});
