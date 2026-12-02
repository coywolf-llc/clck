import { describe, expect, it } from "vitest";
import {
  checkTargeting,
  matchRule,
  parseTargeting,
  parseVariant,
  pickTarget,
  pickVariant,
  type SplitVariant,
  TARGETING_BYTES_MAX,
  type Targeting,
  targetDestinations,
  variantInfo,
  variantTexts,
} from "../../shared/targeting";

const rule = (id: string, extra: Record<string, unknown>) => ({
  id,
  destination: `https://example.com/${id}`,
  ...extra,
});

/** The targeting of a value that must pass. */
function ok(input: unknown): Targeting {
  const r = checkTargeting(input);
  if (!r.ok) throw new Error(`${r.field}: ${r.message}`);
  if (!r.targeting) throw new Error("no targeting");
  return r.targeting;
}

/** The place of the problem of a value that must fail. */
function fails(input: unknown): string {
  const r = checkTargeting(input);
  expect(r.ok, JSON.stringify(input).slice(0, 200)).toBe(false);
  if (r.ok) return "";
  expect(r.code).toBe("invalid_targeting");
  expect(r.message.length).toBeGreaterThan(0);
  return r.field;
}

const never = () => {
  throw new Error("read when it is not needed");
};

describe("checkTargeting() (Q108)", () => {
  it("keeps a valid value in a fixed form", () => {
    const r = checkTargeting({
      rules: [
        {
          id: "r1",
          countries: ["de", " AT ", "DE"],
          devices: ["tablet", "mobile"],
          destination: " HTTPS://Example.COM/de ",
        },
      ],
      split: [
        { id: "a", weight: 50, destination: null },
        { id: "b", weight: 50, destination: "https://example.com/b" },
      ],
    });
    expect(r).toEqual({
      ok: true,
      targeting: {
        rules: [
          {
            id: "r1",
            countries: ["DE", "AT"],
            devices: ["mobile", "tablet"],
            destination: "https://example.com/de",
          },
        ],
        split: [
          { id: "a", weight: 50, destination: null },
          { id: "b", weight: 50, destination: "https://example.com/b" },
        ],
      },
      json: expect.any(String),
    });
    if (r.ok) expect(JSON.parse(r.json as string)).toEqual(r.targeting);
  });

  it("null, and a value with no rule and no split, remove the targeting", () => {
    for (const value of [null, undefined, {}, { rules: [], split: [] }, { rules: [] }]) {
      expect(checkTargeting(value)).toEqual({ ok: true, targeting: null, json: null });
    }
  });

  it("refuses each limit, with the place of the problem", () => {
    const rules = (n: number) =>
      Array.from({ length: n }, (_, i) => rule(`r${i}`, { countries: ["DE"] }));
    expect(ok({ rules: rules(10) }).rules).toHaveLength(10);
    expect(fails({ rules: rules(11) })).toBe("targeting.rules");
    const variants = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `v${i}`, weight: 1, destination: null }));
    expect(ok({ split: variants(4) }).split).toHaveLength(4);
    expect(ok({ split: variants(2) }).split).toHaveLength(2);
    expect(fails({ split: variants(5) })).toBe("targeting.split");
    expect(fails({ split: variants(1) })).toBe("targeting.split");
    const countries = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`,
      );
    expect(
      ok({ rules: [rule("r1", { countries: countries(50) })] }).rules[0]?.countries,
    ).toHaveLength(50);
    expect(fails({ rules: [rule("r1", { countries: countries(51) })] })).toBe(
      "targeting.rules.0.countries",
    );
    // A weight from 1 to 100, a whole number.
    for (const weight of [0, 101, 1.5, -1, "50", null]) {
      expect(
        fails({
          split: [
            { id: "a", weight, destination: null },
            { id: "b", weight: 1, destination: null },
          ],
        }),
        String(weight),
      ).toBe("targeting.split.0.weight");
    }
    expect(
      ok({
        split: [
          { id: "a", weight: 100, destination: null },
          { id: "b", weight: 1, destination: null },
        ],
      }).split[0]?.weight,
    ).toBe(100);
  });

  it("refuses a value of more than 16 KB", () => {
    // Ten rules with 50 countries and a long destination each pass 16 KB.
    const long = (i: number) => `https://example.com/${"p".repeat(1900)}${i}`;
    const big = {
      rules: Array.from({ length: 10 }, (_, i) => ({
        id: `r${i}`,
        countries: ["DE"],
        destination: long(i),
      })),
    };
    expect(JSON.stringify(big).length).toBeGreaterThan(TARGETING_BYTES_MAX);
    expect(fails(big)).toBe("targeting");
    const fits = {
      rules: Array.from({ length: 7 }, (_, i) => ({
        id: `r${i}`,
        countries: ["DE"],
        destination: long(i),
      })),
    };
    const r = checkTargeting(fits);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(new TextEncoder().encode(r.json as string).length).toBeLessThanOrEqual(
        TARGETING_BYTES_MAX,
      );
  });

  it("refuses an ID that is used two times, or that is not 1 to 8 of a-z and 0-9", () => {
    expect(
      fails({ rules: [rule("r1", { countries: ["DE"] }), rule("r1", { countries: ["AT"] })] }),
    ).toBe("targeting.rules.1.id");
    // Rules and variants share the IDs of the link.
    expect(
      fails({
        rules: [rule("a", { countries: ["DE"] })],
        split: [
          { id: "a", weight: 1, destination: null },
          { id: "b", weight: 1, destination: null },
        ],
      }),
    ).toBe("targeting.split.0.id");
    for (const id of ["", "R1", "toolong12", "r-1", "r 1", 7, null]) {
      expect(
        fails({ rules: [{ id, countries: ["DE"], destination: "https://example.com/" }] }),
        String(id),
      ).toBe("targeting.rules.0.id");
    }
    expect(ok({ rules: [rule("abcd1234", { countries: ["DE"] })] }).rules[0]?.id).toBe("abcd1234");
  });

  it("refuses a destination that is not a URL, and a rule that names no country and no device", () => {
    for (const destination of [
      "not a url",
      "ftp://example.com/",
      "javascript:alert(1)",
      "",
      42,
      null,
    ]) {
      expect(
        fails({ rules: [{ id: "r1", countries: ["DE"], destination }] }),
        String(destination),
      ).toBe("targeting.rules.0.destination");
    }
    expect(
      fails({
        split: [
          { id: "a", weight: 1, destination: "mailto:a@example.com" },
          { id: "b", weight: 1, destination: null },
        ],
      }),
    ).toBe("targeting.split.0.destination");
    expect(fails({ rules: [rule("r1", {})] })).toBe("targeting.rules.0");
    expect(fails({ rules: [rule("r1", { countries: [], devices: [] })] })).toBe(
      "targeting.rules.0",
    );
  });

  it("refuses countries and devices that are not known, and fields that are not known", () => {
    for (const c of ["DEU", "D", "", "D-", 49, "ÄÖ"]) {
      expect(fails({ rules: [rule("r1", { countries: [c] })] }), String(c)).toBe(
        "targeting.rules.0.countries.0",
      );
    }
    // Cloudflare's codes for Tor and an unknown country have a digit or are XX.
    expect(ok({ rules: [rule("r1", { countries: ["T1", "XX"] })] }).rules[0]?.countries).toEqual([
      "T1",
      "XX",
    ]);
    for (const d of ["phone", "Mobile", "", 1]) {
      expect(fails({ rules: [rule("r1", { devices: [d] })] }), String(d)).toBe(
        "targeting.rules.0.devices.0",
      );
    }
    expect(fails({ rules: [rule("r1", { countries: "DE" })] })).toBe("targeting.rules.0.countries");
    expect(fails({ rules: [rule("r1", { countries: ["DE"], weight: 5 })] })).toBe(
      "targeting.rules.0.weight",
    );
    expect(fails({ rules: [], other: 1 })).toBe("targeting.other");
    expect(fails("rules")).toBe("targeting");
    expect(fails([])).toBe("targeting");
    expect(fails({ rules: {} })).toBe("targeting.rules");
  });

  it("reads a stored value back, and nothing from a broken one", () => {
    const r = checkTargeting({ rules: [rule("r1", { countries: ["DE"] })] });
    expect(r.ok && parseTargeting(r.json)).toEqual(r.ok && r.targeting);
    expect(parseTargeting(null)).toBeNull();
    expect(parseTargeting("{")).toBeNull();
    expect(parseTargeting("[]")).toBeNull();
    expect(parseTargeting('{"rules":[],"split":[]}')).toBeNull();
  });
});

describe("pickTarget() (Q108)", () => {
  const targeting = ok({
    rules: [
      rule("de", { countries: ["DE", "AT"] }),
      rule("mob", { devices: ["mobile"] }),
      rule("both", { countries: ["FR"], devices: ["tablet"] }),
    ],
  });

  it("the first rule that matches wins", () => {
    // DE and mobile match the first and the second rule: the first wins, and the device is
    // not read.
    expect(pickTarget(targeting, { country: "DE", device: never, bucket: never })).toEqual({
      destination: "https://example.com/de",
      variant: "r:de",
    });
    expect(pickTarget(targeting, { country: "US", device: "mobile", bucket: never })).toEqual({
      destination: "https://example.com/mob",
      variant: "r:mob",
    });
  });

  it("a rule with countries and devices needs both", () => {
    expect(pickTarget(targeting, { country: "FR", device: "tablet", bucket: never })).toMatchObject(
      {
        variant: "r:both",
      },
    );
    expect(pickTarget(targeting, { country: "FR", device: "desktop", bucket: never })).toEqual({
      destination: null,
      variant: null,
    });
    expect(pickTarget(targeting, { country: "US", device: "tablet", bucket: never })).toEqual({
      destination: null,
      variant: null,
    });
  });

  it("a request without a country matches no rule with countries", () => {
    expect(pickTarget(targeting, { country: null, device: "desktop", bucket: never })).toEqual({
      destination: null,
      variant: null,
    });
    expect(matchRule(targeting, null, "tablet")).toBeNull();
    expect(matchRule(targeting, null, "mobile")?.id).toBe("mob");
  });

  it("reads the device only for a rule that names one, and at most one time", () => {
    let reads = 0;
    const device = () => {
      reads += 1;
      return "desktop" as const;
    };
    const countriesOnly = ok({
      rules: [rule("a", { countries: ["DE"] }), rule("b", { countries: ["AT"] })],
    });
    pickTarget(countriesOnly, { country: "US", device, bucket: 0 });
    expect(reads).toBe(0);
    pickTarget(targeting, { country: "US", device, bucket: 0 });
    expect(reads).toBe(1);
  });

  it("no targeting, or no match and no split: the link's own destination", () => {
    expect(pickTarget(null, { country: "DE", device: never, bucket: never })).toEqual({
      destination: null,
      variant: null,
    });
  });

  it("the split picks a variant by bucket at the edges", () => {
    const split = ok({
      rules: [rule("de", { countries: ["DE"] })],
      split: [
        { id: "a", weight: 50, destination: null },
        { id: "b", weight: 50, destination: "https://example.com/b" },
      ],
    });
    const at = (bucket: number) => pickTarget(split, { country: "US", device: never, bucket });
    expect(at(0)).toEqual({ destination: null, variant: "s:a" });
    expect(at(4_999)).toEqual({ destination: null, variant: "s:a" });
    expect(at(5_000)).toEqual({ destination: "https://example.com/b", variant: "s:b" });
    expect(at(9_999)).toEqual({ destination: "https://example.com/b", variant: "s:b" });
    // A rule wins over the split, and the bucket is not read.
    expect(pickTarget(split, { country: "DE", device: never, bucket: never })).toMatchObject({
      variant: "r:de",
    });
    // A bucket out of range is moved into it.
    expect(at(-5).variant).toBe("s:a");
    expect(at(12_000).variant).toBe("s:b");
  });

  it("weights that do not sum to 100 are shares of their sum", () => {
    const v = (id: string, weight: number): SplitVariant => ({ id, weight, destination: null });
    const thirds = [v("a", 1), v("b", 1), v("c", 1)];
    const of = (bucket: number) => pickVariant(thirds, bucket)?.id;
    expect([of(0), of(3_333), of(3_334), of(6_666), of(6_667), of(9_999)]).toEqual([
      "a",
      "a",
      "b",
      "b",
      "c",
      "c",
    ]);
    // 1 to 3: a quarter and three quarters.
    const quarter = [v("a", 1), v("b", 3)];
    expect(pickVariant(quarter, 2_499)?.id).toBe("a");
    expect(pickVariant(quarter, 2_500)?.id).toBe("b");
    // The shares over every bucket match the weights exactly.
    const counts = new Map<string, number>();
    const split = [v("a", 7), v("b", 13), v("c", 80)];
    for (let b = 0; b < 10_000; b++) {
      const id = pickVariant(split, b)?.id ?? "";
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({ a: 700, b: 1_300, c: 8_000 });
    expect(pickVariant([], 5)).toBeNull();
  });
});

describe("the variants of a link (Task 5)", () => {
  const targeting = ok({
    rules: [
      rule("de", { countries: ["DE", "AT"], devices: ["mobile"] }),
      rule("mob", { devices: ["mobile", "tablet"] }),
      rule("us", { countries: ["US"], destination: "https://example.com/b" }),
    ],
    split: [
      { id: "a", weight: 1, destination: null },
      { id: "b", weight: 2, destination: "https://example.com/b" },
    ],
  });

  it("lists every destination of the rules and variants one time, for Safe Browsing", () => {
    expect(targetDestinations(targeting)).toEqual([
      "https://example.com/de",
      "https://example.com/mob",
      "https://example.com/b",
    ]);
    expect(targetDestinations(null)).toEqual([]);
  });

  it("reads a variant text back, and nothing else", () => {
    expect(parseVariant("r:de")).toEqual({ kind: "rule", id: "de" });
    expect(parseVariant("s:a1")).toEqual({ kind: "split", id: "a1" });
    for (const text of ["", "r:", "x:a", "s:ABC", "s:a:b", "r:123456789", null, 3]) {
      expect(parseVariant(text), String(text)).toBeNull();
    }
  });

  it("names the rules and variants of the link as it is now, and nothing for a removed one", () => {
    expect(variantTexts(targeting)).toEqual(["r:de", "r:mob", "r:us", "s:a", "s:b"]);
    expect(variantInfo(targeting, "r:de")).toEqual({
      name: "Rule de: DE, AT; mobile",
      destination: "https://example.com/de",
    });
    expect(variantInfo(targeting, "r:mob")?.name).toBe("Rule mob: mobile, tablet");
    expect(variantInfo(targeting, "s:a")).toEqual({ name: "Variant a: 33%", destination: null });
    expect(variantInfo(targeting, "s:b")).toEqual({
      name: "Variant b: 67%",
      destination: "https://example.com/b",
    });
    // A rule ID is not a variant ID.
    expect(variantInfo(targeting, "s:de")).toBeNull();
    expect(variantInfo(targeting, "r:gone")).toBeNull();
    expect(variantInfo(null, "r:de")).toBeNull();
    expect(variantTexts(null)).toEqual([]);
  });
});
