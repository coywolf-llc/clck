import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base64Url,
  CACHE_MAX_MS,
  canonicalUrlText,
  enforceableThreat,
  expressionHashes,
  MAX_EXPRESSIONS,
  normalizeIpv4,
  readSearchAnswer,
  readSearchResponse,
  sha256,
  THREAT_NAMES,
  toHex,
  urlExpressions,
  urlThreat,
} from "../../shared/safe-browsing";
import {
  bytesField,
  CACHE_300,
  cacheField,
  detail,
  fullHashEntry,
  tag,
  varintField,
} from "../fixtures/safe-browsing";

/**
 * Safe Browsing v5 without a request (shared/safe-browsing.ts, docs/plan-phase-4.md, Task 9):
 * Google's test vectors for the canonical form and the expressions, the hashes of known
 * inputs, and the reader of the answer with made-up answers.
 */

/**
 * Google's canonicalization tests (https://developers.google.com/safe-browsing/v4/urls-hashing,
 * "Canonicalization"; the v5 page has the same rules). One change: Google's C test
 * `http://\x01\x80.com/` has the raw byte 0x80, which a JavaScript string cannot hold as one byte.
 * It is sent escaped here, which the rules unescape to the same two bytes.
 */
const CANONICAL: [string, string][] = [
  ["http://host/%25%32%35", "http://host/%25"],
  ["http://host/%25%32%35%25%32%35", "http://host/%25%25"],
  ["http://host/%2525252525252525", "http://host/%25"],
  ["http://host/asdf%25%32%35asd", "http://host/asdf%25asd"],
  ["http://host/%%%25%32%35asd%%", "http://host/%25%25%25asd%25%25"],
  ["http://www.google.com/", "http://www.google.com/"],
  [
    "http://%31%36%38%2e%31%38%38%2e%39%39%2e%32%36/%2E%73%65%63%75%72%65/%77%77%77%2E%65%62%61%79%2E%63%6F%6D/",
    "http://168.188.99.26/.secure/www.ebay.com/",
  ],
  [
    "http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/",
    "http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/",
  ],
  [
    "http://host%23.com/%257Ea%2521b%2540c%2523d%2524e%25f%255E00%252611%252A22%252833%252944_55%252B",
    "http://host%23.com/~a!b@c%23d$e%25f^00&11*22(33)44_55+",
  ],
  ["http://3279880203/blah", "http://195.127.0.11/blah"],
  ["http://www.google.com/blah/..", "http://www.google.com/"],
  ["www.google.com/", "http://www.google.com/"],
  ["www.google.com", "http://www.google.com/"],
  ["http://www.evil.com/blah#frag", "http://www.evil.com/blah"],
  ["http://www.GOOgle.com/", "http://www.google.com/"],
  ["http://www.google.com.../", "http://www.google.com/"],
  ["http://www.google.com/foo\tbar\rbaz\n2", "http://www.google.com/foobarbaz2"],
  ["http://www.google.com/q?", "http://www.google.com/q?"],
  ["http://www.google.com/q?r?", "http://www.google.com/q?r?"],
  ["http://www.google.com/q?r?s", "http://www.google.com/q?r?s"],
  ["http://evil.com/foo#bar#baz", "http://evil.com/foo"],
  ["http://evil.com/foo;", "http://evil.com/foo;"],
  ["http://evil.com/foo?bar;", "http://evil.com/foo?bar;"],
  ["http://%01%80.com/", "http://%01%80.com/"],
  ["http://notrailingslash.com", "http://notrailingslash.com/"],
  ["http://www.gotaport.com:1234/", "http://www.gotaport.com/"],
  ["  http://www.google.com/  ", "http://www.google.com/"],
  ["http:// leadingspace.com/", "http://%20leadingspace.com/"],
  ["http://%20leadingspace.com/", "http://%20leadingspace.com/"],
  ["%20leadingspace.com/", "http://%20leadingspace.com/"],
  ["https://www.securesite.com/", "https://www.securesite.com/"],
  ["http://host.com/ab%23cd", "http://host.com/ab%23cd"],
  ["http://host.com//twoslashes?more//slashes", "http://host.com/twoslashes?more//slashes"],
];

describe("the canonical form (Google's test vectors)", () => {
  for (const [input, expected] of CANONICAL) {
    it(`${JSON.stringify(input)}`, () => {
      expect(canonicalUrlText(input)).toBe(expected);
    });
  }

  it("normalizes IPv6 hosts and turns IPv4-mapped and NAT64 addresses into IPv4 (the v5 page)", () => {
    expect(canonicalUrlText("http://[2001:0db8:0000::1]/")).toBe("http://[2001:db8::1]/");
    expect(canonicalUrlText("http://[::ffff:1.2.3.4]/")).toBe("http://1.2.3.4/");
    expect(canonicalUrlText("http://[64:ff9b::1.2.3.4]/")).toBe("http://1.2.3.4/");
    // The form of `URL.href`, which stored destinations have.
    expect(canonicalUrlText(new URL("http://[::ffff:1.2.3.4]/").href)).toBe("http://1.2.3.4/");
    expect(canonicalUrlText("http://[2001:DB8:0:0:1:0:0:1]/x")).toBe(
      "http://[2001:db8::1:0:0:1]/x",
    );
  });

  it("reads IPv4 addresses in every legal form, and nothing else as one", () => {
    expect(normalizeIpv4("0x7f.1")).toBe("127.0.0.1");
    expect(normalizeIpv4("0177.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIpv4("127.1")).toBe("127.0.0.1");
    expect(normalizeIpv4("4294967295")).toBe("255.255.255.255");
    expect(normalizeIpv4("4294967296")).toBeNull();
    expect(normalizeIpv4("256.1.1.1")).toBeNull();
    expect(normalizeIpv4("1.2.3.4.5")).toBeNull();
    expect(normalizeIpv4("123.com")).toBeNull();
    expect(normalizeIpv4("08.1.1.1")).toBeNull();
  });

  it("drops the user name, the password, and the port", () => {
    expect(canonicalUrlText("https://user:pass@Example.COM:8443/a/./b/../c")).toBe(
      "https://example.com/a/c",
    );
  });

  it("never takes an escaped / or ? of the user name as the end of the host (review K2)", () => {
    // Before the fix, the unescape step came first, and the host of both was `a`.
    expect(canonicalUrlText("https://a%2F@malware.example/landing")).toBe(
      "https://malware.example/landing",
    );
    expect(canonicalUrlText("https://a%3F@malware.example/landing")).toBe(
      "https://malware.example/landing",
    );
    expect(canonicalUrlText("https://a%2Fb:c%3Fd%23@malware.example:8443/landing?q=1")).toBe(
      "https://malware.example/landing?q=1",
    );
    expect(urlExpressions("https://a%2F@malware.example/landing")).toEqual(
      urlExpressions("https://malware.example/landing"),
    );
    // A text that the URL parser refuses, and one without a scheme, lose the same parts.
    expect(canonicalUrlText("http://a%2F@bad host.example/x")).toBe("http://bad%20host.example/x");
    expect(canonicalUrlText("a%2F@malware.example:81/landing")).toBe(
      "http://malware.example/landing",
    );
    // An escaped @ in the path is no user name.
    expect(canonicalUrlText("https://good.example/a%40malware.example/")).toBe(
      "https://good.example/a@malware.example/",
    );
  });

  it("turns an internationalized host into Punycode", () => {
    expect(canonicalUrlText("https://bücher.example/x")).toBe("https://xn--bcher-kva.example/x");
  });

  it("unescapes a long chain of escapes in linear time", () => {
    const url = `http://host/%25${"25".repeat(5_000)}x`;
    const start = performance.now();
    expect(canonicalUrlText(url)).toBe("http://host/%25x");
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("has no host for a URL without one", () => {
    expect(canonicalUrlText("http:///path")).toBeNull();
    expect(urlExpressions("http:///path")).toEqual([]);
  });
});

describe("host and path expressions (Google's examples)", () => {
  it("http://a.b.com/1/2.html?param=1", () => {
    expect(new Set(urlExpressions("http://a.b.com/1/2.html?param=1"))).toEqual(
      new Set([
        "a.b.com/1/2.html?param=1",
        "a.b.com/1/2.html",
        "a.b.com/",
        "a.b.com/1/",
        "b.com/1/2.html?param=1",
        "b.com/1/2.html",
        "b.com/",
        "b.com/1/",
      ]),
    );
  });

  it("http://a.b.c.d.e.f.com/1.html: only the last five labels, and the full host", () => {
    const list = urlExpressions("http://a.b.c.d.e.f.com/1.html");
    expect(new Set(list)).toEqual(
      new Set([
        "a.b.c.d.e.f.com/1.html",
        "a.b.c.d.e.f.com/",
        "c.d.e.f.com/1.html",
        "c.d.e.f.com/",
        "d.e.f.com/1.html",
        "d.e.f.com/",
        "e.f.com/1.html",
        "e.f.com/",
        "f.com/1.html",
        "f.com/",
      ]),
    );
    expect(list.some((e) => e.startsWith("b.c.d.e.f.com/"))).toBe(false);
  });

  it("http://1.2.3.4/1/: no other host for an IP address", () => {
    expect(new Set(urlExpressions("http://1.2.3.4/1/"))).toEqual(
      new Set(["1.2.3.4/1/", "1.2.3.4/"]),
    );
  });

  it("http://example.co.uk/1: Google's two, and co.uk without a Public Suffix List", () => {
    const list = urlExpressions("http://example.co.uk/1");
    expect(list).toEqual(expect.arrayContaining(["example.co.uk/1", "example.co.uk/"]));
    expect(new Set(list)).toEqual(
      new Set(["example.co.uk/1", "example.co.uk/", "co.uk/1", "co.uk/"]),
    );
  });

  it("makes at most 30 expressions: 5 hosts and 6 paths", () => {
    const list = urlExpressions("https://a.b.c.d.e.f.g.example/1/2/3/4/5/6.html?q=1");
    expect(list).toHaveLength(MAX_EXPRESSIONS);
    expect(new Set(list).size).toBe(MAX_EXPRESSIONS);
    expect(list).toContain("a.b.c.d.e.f.g.example/1/2/3/4/5/6.html?q=1");
    expect(list).toContain("d.e.f.g.example/1/2/3/");
    expect(list).not.toContain("a.b.c.d.e.f.g.example/1/2/3/4/");
  });

  it("does not add an empty query", () => {
    expect(urlExpressions("http://x.example/q?")).toEqual(["x.example/q", "x.example/"]);
  });
});

describe("hashes", () => {
  it("SHA-256 of FIPS-180-2 example B1 has the prefix ba7816bf", async () => {
    const hash = await sha256("abc");
    expect(toHex(hash.subarray(0, 4))).toBe("ba7816bf");
    expect(toHex(hash)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("FIPS-180-2 example B2 has the 48-bit prefix 248d6a61d206", async () => {
    const hash = await sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
    expect(toHex(hash.subarray(0, 6))).toBe("248d6a61d206");
  });

  it("encodes a 4-byte prefix as 6 characters of URL-safe base64", () => {
    for (const bytes of [
      [0xba, 0x78, 0x16, 0xbf],
      [0xff, 0xfe, 0xfd, 0xfc],
      [0, 0, 0, 0],
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    ]) {
      const b = Uint8Array.from(bytes);
      expect(base64Url(b)).toBe(Buffer.from(b).toString("base64url"));
    }
    expect(base64Url(Uint8Array.from([0xba, 0x78, 0x16, 0xbf]))).toBe("ungWvw");
  });

  it("hashes each expression of a known URL, and sends only distinct 4-byte prefixes", async () => {
    const url = "http://testsafebrowsing.appspot.com/s/malware.html";
    const expressions = urlExpressions(url);
    expect(new Set(expressions)).toEqual(
      new Set([
        "testsafebrowsing.appspot.com/s/malware.html",
        "testsafebrowsing.appspot.com/",
        "testsafebrowsing.appspot.com/s/",
        "appspot.com/s/malware.html",
        "appspot.com/",
        "appspot.com/s/",
      ]),
    );
    const hashes = await expressionHashes(expressions);
    const expected = expressions.map((e) => createHash("sha256").update(e).digest());
    expect(hashes.full).toEqual(expected.map((h) => h.toString("hex")));
    expect(hashes.prefixes).toEqual(expected.map((h) => h.subarray(0, 4).toString("base64url")));
    for (const p of hashes.prefixes) expect(p).toMatch(/^[A-Za-z0-9_-]{6}$/);
  });
});

const field = tag;
const fullHash = fullHashEntry;
const CACHE = CACHE_300;

async function hashOf(expression: string): Promise<Uint8Array> {
  return sha256(expression);
}

describe("the reader of the answer (protobuf, field numbers of safebrowsing.proto v5)", () => {
  it("reads no match: an empty body, and a body with only the cache time", async () => {
    expect(readSearchAnswer(new Uint8Array())).toEqual(new Map());
    expect(readSearchAnswer(Uint8Array.from(CACHE))).toEqual(new Map());
  });

  it("reads a match and finds the URL with it", async () => {
    const url = "http://evil.example/landing?id=1";
    const { full } = await expressionHashes(urlExpressions(url));
    const hit = await hashOf("evil.example/");
    const answer = readSearchAnswer(Uint8Array.from([...fullHash(hit, [detail(1)]), ...CACHE]));
    expect(answer).not.toBeNull();
    expect(urlThreat(full, answer as Map<string, never>)).toBe("MALWARE");
    // Another URL with the same prefix but not the same full hash does not match.
    const other = await expressionHashes(urlExpressions("http://good.example/"));
    expect(urlThreat(other.full, answer as Map<string, never>)).toBeNull();
  });

  it("ignores an unknown threat type, CANARY, FRAME_ONLY, and an unknown attribute", async () => {
    const hit = await hashOf("evil.example/");
    const { full } = await expressionHashes(urlExpressions("http://evil.example/"));
    for (const d of [
      detail(0),
      detail(9),
      detail(1, [1]),
      detail(1, [2]),
      detail(1, [1], false),
      detail(2, [7]),
      detail(2, [0]),
    ]) {
      const answer = readSearchAnswer(Uint8Array.from(fullHash(hit, [d])));
      expect(answer).not.toBeNull();
      expect(urlThreat(full, answer as Map<string, never>)).toBeNull();
    }
    // A canary detail next to one that counts: the one that counts wins.
    const both = readSearchAnswer(Uint8Array.from(fullHash(hit, [detail(1, [1]), detail(2)])));
    expect(urlThreat(full, both as Map<string, never>)).toBe("SOCIAL_ENGINEERING");
  });

  it("names the first threat type of the list when a URL has more than one", async () => {
    const a = await hashOf("evil.example/");
    const b = await hashOf("evil.example/x");
    const { full } = await expressionHashes(urlExpressions("http://evil.example/x"));
    const answer = readSearchAnswer(
      Uint8Array.from([...fullHash(a, [detail(3)]), ...fullHash(b, [detail(2), detail(1)])]),
    );
    expect(urlThreat(full, answer as Map<string, never>)).toBe(THREAT_NAMES[0]);
    expect(THREAT_NAMES[0]).toBe("MALWARE");
  });

  it("skips fields of a later version and ignores a full hash that is not 32 bytes", async () => {
    const hit = await hashOf("evil.example/");
    const { full } = await expressionHashes(urlExpressions("http://evil.example/"));
    const extra = [
      ...varintField(9, 5),
      ...[...field(10, 5), 1, 2, 3, 4],
      ...[...field(11, 1), 1, 2, 3, 4, 5, 6, 7, 8],
      ...bytesField(12, [1, 2, 3]),
    ];
    const short = bytesField(1, [
      ...bytesField(1, [...hit.subarray(0, 31)]),
      ...bytesField(2, detail(1)),
    ]);
    const answer = readSearchAnswer(
      Uint8Array.from([
        ...extra,
        ...short,
        ...fullHash(hit, [[...detail(1), ...varintField(7, 1)]]),
      ]),
    );
    expect(answer?.size).toBe(1);
    expect(urlThreat(full, answer as Map<string, never>)).toBe("MALWARE");
  });

  it("gives null, never a crash, for a cut-off or broken answer", async () => {
    const hit = await hashOf("evil.example/");
    const whole = Uint8Array.from([...fullHash(hit, [detail(1)]), ...CACHE]);
    for (let cut = 1; cut < whole.length; cut++) {
      const part = whole.subarray(0, cut);
      const read = readSearchAnswer(part);
      // A cut at a field boundary is a shorter valid message; any other cut is null.
      if (read !== null) expect(read.size).toBeLessThanOrEqual(1);
    }
    expect(readSearchAnswer(whole.subarray(0, 10))).toBeNull();
    expect(readSearchAnswer(Uint8Array.from([0x0a, 0xff]))).toBeNull();
    expect(readSearchAnswer(Uint8Array.from(new Array(11).fill(0xff)))).toBeNull();
    // A group (wire type 3) is not a field of this message.
    expect(readSearchAnswer(Uint8Array.from([0x0b, 0x0c]))).toBeNull();
  });

  it("reads the cache duration: how long a match may be shown (Google's rule for warnings)", async () => {
    const hit = await hashOf("evil.example/");
    const match = fullHash(hit, [detail(1)]);
    const read = (bytes: number[]) => readSearchResponse(Uint8Array.from(bytes));
    expect(read([...match, ...CACHE])).toMatchObject({ cacheMs: 300_000 });
    expect(read([...match, ...CACHE])?.answer.size).toBe(1);
    expect(read([...match, ...cacheField(1, 500_000_000)])?.cacheMs).toBe(1_500);
    // No cache duration: a match of the answer is never shown as a warning.
    expect(read(match)?.cacheMs).toBe(0);
    expect(read([])).toEqual({ answer: new Map(), cacheMs: 0 });
    // A duration over a day is cut to a day. A negative one (a 10-byte varint) and a nanos
    // value that is not valid count as none.
    expect(read([...match, ...cacheField(10 * 86_400)])?.cacheMs).toBe(CACHE_MAX_MS);
    expect(CACHE_MAX_MS).toBe(86_400_000);
    const minusOne = [...tag(1, 0), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
    expect(read([...match, ...bytesField(2, minusOne)])?.cacheMs).toBe(0);
    expect(read([...match, ...cacheField(300, 1_000_000_000)])?.cacheMs).toBe(0);
    // A cut duration makes the answer unreadable, as any cut answer.
    expect(read([...match, ...CACHE.slice(0, -1)])).toBeNull();
    // The JSON form: seconds with up to 9 decimals and "s".
    const json = (cacheDuration: unknown) =>
      readSearchResponse(new TextEncoder().encode(JSON.stringify({ cacheDuration })))?.cacheMs;
    expect(json("300s")).toBe(300_000);
    expect(json("1.5s")).toBe(1_500);
    expect(json("0.000000001s")).toBe(0);
    expect(json("-5s")).toBe(0);
    expect(json("300")).toBe(0);
    expect(json(300)).toBe(0);
    expect(json(undefined)).toBe(0);
    expect(json("999999s")).toBe(CACHE_MAX_MS);
  });

  it("reads the JSON form too, in case the service answers JSON", async () => {
    const hit = await hashOf("evil.example/");
    const { full } = await expressionHashes(urlExpressions("http://evil.example/"));
    const body = JSON.stringify({
      fullHashes: [
        {
          fullHash: Buffer.from(hit).toString("base64"),
          fullHashDetails: [{ threatType: "SOCIAL_ENGINEERING" }],
        },
      ],
      cacheDuration: "300s",
    });
    const answer = readSearchAnswer(new TextEncoder().encode(` ${body}`));
    expect(urlThreat(full, answer as Map<string, never>)).toBe("SOCIAL_ENGINEERING");
    expect(readSearchAnswer(new TextEncoder().encode("{}"))).toEqual(new Map());
    expect(readSearchAnswer(new TextEncoder().encode("{not json"))).toBeNull();
    const canary = JSON.stringify({
      fullHashes: [
        {
          fullHash: Buffer.from(hit).toString("base64url"),
          fullHashDetails: [{ threatType: "MALWARE", attributes: ["CANARY"] }],
        },
      ],
    });
    const read = readSearchAnswer(new TextEncoder().encode(canary));
    expect(read?.size).toBe(1);
    expect(urlThreat(full, read as Map<string, never>)).toBeNull();
  });

  it("enforces only a known threat type without attributes", () => {
    expect(enforceableThreat({ threatType: 4, attributes: [] })).toBe(
      "POTENTIALLY_HARMFUL_APPLICATION",
    );
    expect(enforceableThreat({ threatType: 5, attributes: [] })).toBeNull();
    expect(enforceableThreat({ threatType: 1, attributes: [2] })).toBeNull();
  });
});
