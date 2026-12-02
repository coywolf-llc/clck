import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { checkTargeting } from "../../shared/targeting";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import {
  blobBytes,
  CHROME_UA,
  fixedSource,
  hex,
  isolate,
  openLink,
  storedClicks,
  storedSalts,
} from "./helpers/clicks";
import { orphanRows, resetDb, seedDomain, seedLink } from "./helpers/db";

/**
 * Spec section 17: "A click record has no IP value in any column." The request carries
 * every header that can hold an address, with known IPv4 and IPv6 values. After the click
 * write, every value of every table is checked: text as it is, numbers as IPv4 numbers, and
 * BLOB values as text, as hex, and against the packed bytes of each address.
 */

const TWO = "https://two.example.net";
const VISITOR_V4 = "203.0.113.195";
const VISITOR_V6 = "2001:db8:85a3::8a2e:370:7334";
const OTHER_HEADERS = {
  "X-Forwarded-For": "198.51.100.23, 192.0.2.150",
  "X-Real-IP": "192.0.2.44",
  "True-Client-IP": "2001:db8::beef:1",
};
const ALL_ADDRESSES = [
  VISITOR_V4,
  VISITOR_V6,
  "198.51.100.23",
  "192.0.2.150",
  "192.0.2.44",
  "2001:db8::beef:1",
];
const IP_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "true-client-ip"];

/** The 16 bytes of an IPv6 address in text form (with `::`). */
function packV6(text: string): Uint8Array {
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const out = new Uint8Array(16);
  groups.forEach((g, i) => {
    const n = Number.parseInt(g, 16);
    out[i * 2] = n >> 8;
    out[i * 2 + 1] = n & 0xff;
  });
  return out;
}

interface AddressForms {
  /** Text forms, lowercase. */
  texts: string[];
  packed: Uint8Array;
  /** The IPv4 address as one number, or null. */
  number: number | null;
}

function formsOf(address: string): AddressForms {
  if (address.includes(":")) {
    const packed = packV6(address);
    const full = [];
    for (let i = 0; i < 16; i += 2) full.push(hex(packed.slice(i, i + 2)));
    return { texts: [address.toLowerCase(), full.join(":")], packed, number: null };
  }
  const parts = address.split(".").map(Number);
  const packed = Uint8Array.from(parts);
  const number = parts.reduce((n, p) => n * 256 + p, 0);
  return { texts: [address], packed, number };
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((b, j) => haystack[i + j] === b)) return true;
  }
  return false;
}

/** Every value in every table that holds one of the addresses, in any form. */
async function addressesInDatabase(addresses: string[]): Promise<string[]> {
  const forms = addresses.map(formsOf);
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  expect(tables.results.map((t) => t.name)).toContain("clicks");
  const found: string[] = [];
  let values = 0;
  for (const { name } of tables.results) {
    const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all<Record<string, unknown>>();
    for (const row of rows.results) {
      for (const [column, value] of Object.entries(row)) {
        values += 1;
        const where = `${name}.${column}`;
        const bytes = blobBytes(value);
        for (const f of forms) {
          const packedHex = hex(f.packed);
          if (typeof value === "string") {
            const lower = value.toLowerCase();
            if (f.texts.some((t) => lower.includes(t)) || lower.includes(packedHex)) {
              found.push(`${where}: text`);
            }
          } else if (typeof value === "number") {
            if (f.number !== null && value === f.number) found.push(`${where}: number`);
          } else if (bytes) {
            const latin1 = String.fromCharCode(...bytes).toLowerCase();
            const utf8 = new TextDecoder().decode(bytes).toLowerCase();
            if (f.texts.some((t) => latin1.includes(t) || utf8.includes(t))) {
              found.push(`${where}: BLOB as text`);
            }
            if (hex(bytes).includes(packedHex)) found.push(`${where}: BLOB as hex`);
            if (containsBytes(bytes, f.packed)) found.push(`${where}: BLOB packed bytes`);
          }
        }
      }
    }
  }
  expect(values).toBeGreaterThan(0);
  return found;
}

/**
 * A link with an A/B split (Phase 4, Q109): with UNIQUE_VISITORS on, its bucket is an HMAC of
 * the address in memory, and the click stores only the ID of the variant.
 */
const SPLIT = checkTargeting({
  split: [
    { id: "a", weight: 1, destination: null },
    { id: "b", weight: 1, destination: "https://example.com/b" },
  ],
});

describe("a click record has no IP value in any column (spec section 17)", () => {
  const ids = new Map<string, number>();

  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const domainId = await seedDomain({ hostname: "two.example.net" });
    ids.set("a", await seedLink(domainId, "a", "https://example.com/a"));
    const targeting = SPLIT.ok ? SPLIT.json : null;
    ids.set("ab", await seedLink(domainId, "ab", "https://example.com/a", { targeting }));
  });

  for (const [slug, kind] of [
    ["a", "a link"],
    ["ab", "a link with an A/B split"],
  ] as const) {
    for (const unique of ["on", "off"]) {
      for (const visitor of [VISITOR_V4, VISITOR_V6]) {
        it(`${kind}, UNIQUE_VISITORS=${unique}, CF-Connecting-IP ${visitor}`, async () => {
          // Every 16th click adds to write_usage: "always" makes that row too.
          const recorder = isolate(fixedSource({ now: Date.now(), sample: "always" }));
          const res = await openLink(`${TWO}/${slug}`, {
            headers: {
              "User-Agent": CHROME_UA,
              Referer: "https://news.example/item",
              "CF-Connecting-IP": visitor,
              ...OTHER_HEADERS,
            },
            cf: { country: "DE" },
            env: { UNIQUE_VISITORS: unique },
            recorder,
          });
          expect(res.status).toBe(301);

          // The check is not empty: the click, and with "on" its hash and salt, are there.
          const clicks = await storedClicks();
          expect(clicks).toHaveLength(1);
          expect(clicks[0]?.link_id).toBe(ids.get(slug));
          expect(clicks[0]?.visitor_hash === null).toBe(unique === "off");
          expect((await storedSalts()).length).toBe(unique === "on" ? 1 : 0);
          // A click on the split link has the ID of its variant, and nothing else of the bucket.
          expect(clicks[0]?.variant).toEqual(
            slug === "ab" ? expect.stringMatching(/^s:[ab]$/) : null,
          );

          expect(await addressesInDatabase(ALL_ADDRESSES)).toEqual([]);
          expect(await orphanRows()).toEqual([]);
        });
      }
    }
  }
});

describe("the IP headers that the click path reads", () => {
  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const domainId = await seedDomain({ hostname: "two.example.net" });
    await seedLink(domainId, "a", "https://example.com/a");
  });

  /** Opens the link and returns the header names that the code read, in lowercase. */
  async function headersRead(userAgent: string, unique: string): Promise<string[]> {
    const request = new Request(`${TWO}/a`, {
      headers: { "User-Agent": userAgent, "CF-Connecting-IP": VISITOR_V4, ...OTHER_HEADERS },
    });
    const read: string[] = [];
    const get = request.headers.get.bind(request.headers);
    request.headers.get = (name: string) => {
      read.push(name.toLowerCase());
      return get(name);
    };
    const ctx = createExecutionContext();
    const recorder = isolate(fixedSource({ now: Date.now() }));
    const res = await handleRequest(
      request,
      { ...env, UNIQUE_VISITORS: unique } as AppEnv,
      ctx,
      recorder,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(301);
    expect(await storedClicks()).toHaveLength(1);
    return read.filter((n) => IP_HEADERS.includes(n));
  }

  it("with UNIQUE_VISITORS off, the whole click path never reads an IP header", async () => {
    expect(await headersRead(CHROME_UA, "off")).toEqual([]);
  });

  it("for a bot click, the click path never reads an IP header", async () => {
    expect(await headersRead("curl/8.7.1", "on")).toEqual([]);
  });

  it("with UNIQUE_VISITORS on, a person's click reads CF-Connecting-IP once and no other", async () => {
    expect(await headersRead(CHROME_UA, "on")).toEqual(["cf-connecting-ip"]);
  });
});
