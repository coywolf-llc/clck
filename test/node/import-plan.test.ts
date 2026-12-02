import { describe, expect, it } from "vitest";
import { mapDestination } from "../../shared/importers/map";
import {
  caseCollisionGroups,
  isOwnLink,
  planSlugs,
  type SlugChoices,
  type SlugPlanContext,
  type SlugPlanEntry,
} from "../../shared/importers/plan";
import { kindTarget } from "../../shared/importers/sql";
import type { ExistingLink } from "../../shared/importers/types";
import { numberToKeyword } from "../../shared/importers/yourls/keywords";
import { RESERVED_SEGMENTS } from "../../shared/reserved";

/**
 * The slug plan that every importer shares (shared/importers/plan.ts, docs/plan-phase-5.md,
 * section 3, "What all three kinds share"): one test for each row of the table. The YOURLS
 * importer uses the same plan; test/node/importer-yourls.test.ts keeps its own tests, with
 * no change.
 */

const CSV = kindTarget("csv");
const BITLY = kindTarget("bitly");
const YOURLS = kindTarget("yourls");
if (!CSV || !BITLY || !YOURLS) throw new Error("kinds");

const entry = (key: string, o: Partial<SlugPlanEntry> & { url?: string } = {}): SlugPlanEntry => ({
  key,
  destination: mapDestination(o.url ?? `https://example.com/${encodeURIComponent(key)}`),
  title: null,
  ...o,
});

function plan(
  entries: SlugPlanEntry[],
  o: Partial<SlugPlanContext> & { choices?: SlugChoices } = {},
) {
  return planSlugs(entries, o.choices ?? {}, {
    caseSensitive: false,
    own: CSV as NonNullable<typeof CSV>,
    ...o,
  });
}

const actions = (p: ReturnType<typeof plan>) =>
  p.items.map((i) => [i.action, i.reason, i.slug] as const);

describe("the slug plan", () => {
  it("uses the first row of a key, and lists the others as duplicate", () => {
    const p = plan(
      [entry("a"), entry("a", { url: "https://other.example/" }), entry("A"), entry("a")],
      { choices: { caseCollisions: { a: { keep: "a", others: "skip" } } } },
    );
    expect(actions(p)).toEqual([
      ["create", null, "a"],
      ["skip", "duplicate", null],
      // On a domain that is not case-sensitive, `A` is a case collision, not a duplicate.
      ["skip", "case_collision", null],
      ["skip", "duplicate", null],
    ]);
    expect(p.unresolvedCollisions).toBe(false);
  });

  it("skips a destination that is not http or https, has no host, or is too long", () => {
    const p = plan([
      entry("a", { url: "ftp://example.com/" }),
      entry("b", { url: "javascript:alert(1)" }),
      entry("c", { url: "" }),
      entry("d", { url: "not a url" }),
      entry("e", { url: `https://example.com/${"x".repeat(2100)}` }),
      entry("f", { url: "  https://example.com/ok  " }),
    ]);
    expect(actions(p)).toEqual([
      ["skip", "invalid_destination", null],
      ["skip", "invalid_destination", null],
      ["skip", "invalid_destination", null],
      ["skip", "invalid_destination", null],
      ["skip", "invalid_destination", null],
      ["create", null, "f"],
    ]);
  });

  it("skips a reserved path in any case by default, or renames it with -1 (spec section 17)", () => {
    for (const segment of RESERVED_SEGMENTS) {
      const keys = [
        segment,
        segment.toUpperCase(),
        `${segment.slice(0, 1).toUpperCase()}${segment.slice(1)}`,
      ];
      for (const key of keys) {
        expect(actions(plan([entry(key)], { caseSensitive: true })), key).toEqual([
          ["skip", "reserved", null],
        ]);
        const renamed = plan([entry(key)], {
          caseSensitive: true,
          choices: { reserved: "rename" },
        }).items[0];
        if (renamed?.action === "rename") {
          expect(renamed.slug, key).toBe(`${key}-1`);
          expect(renamed.reason).toBe("reserved");
        } else {
          // A reserved path whose -1 form is not a valid slug (for example `robots.txt-1` is
          // valid, `_health-1` too; this branch is for any that is not).
          expect(renamed, key).toMatchObject({ action: "skip", reason: "cannot_rename" });
        }
      }
    }
  });

  it("skips a slug that CLCK does not allow, or renames it; over 100 characters cannot be renamed", () => {
    const long = "x".repeat(101);
    expect(
      actions(plan([entry("a b"), entry("."), entry(".."), entry("a~"), entry(long)])),
    ).toEqual([
      ["skip", "invalid_slug", null],
      ["skip", "invalid_slug", null],
      ["skip", "invalid_slug", null],
      ["skip", "invalid_slug", null],
      ["skip", "invalid_slug", null],
    ]);
    const renamed = plan([entry("."), entry("a b"), entry(long)], {
      choices: { invalid: "rename" },
    });
    expect(actions(renamed)).toEqual([
      ["rename", "invalid_slug", ".-1"],
      ["skip", "cannot_rename", null],
      ["skip", "cannot_rename", null],
    ]);
    expect(actions(plan([entry("x".repeat(100))]))).toEqual([["create", null, "x".repeat(100)]]);
  });

  it("needs a pick for keys that differ only in case, on a domain that is not case-sensitive", () => {
    const entries = [entry("AbC"), entry("abc"), entry("ABC"), entry("other")];
    const open = plan(entries);
    expect(open.unresolvedCollisions).toBe(true);
    expect(open.collisions).toEqual([
      { slug: "abc", keywords: ["AbC", "abc", "ABC"], keep: null, others: null },
    ]);
    const skip = plan(entries, {
      choices: { caseCollisions: { abc: { keep: "abc", others: "skip" } } },
    });
    expect(skip.unresolvedCollisions).toBe(false);
    expect(actions(skip)).toEqual([
      ["skip", "case_collision", null],
      ["create", null, "abc"],
      ["skip", "case_collision", null],
      ["create", null, "other"],
    ]);
    const rename = plan(entries, {
      choices: { caseCollisions: { abc: { keep: "ABC", others: "rename" } } },
    });
    expect(actions(rename)).toEqual([
      ["rename", "case_collision", "abc-1"],
      ["rename", "case_collision", "abc-2"],
      ["create", null, "abc"],
      ["create", null, "other"],
    ]);
    // A pick that is not a key of the group is no pick.
    expect(
      plan(entries, { choices: { caseCollisions: { abc: { keep: "aBc", others: "skip" } } } })
        .unresolvedCollisions,
    ).toBe(true);
    // A case-sensitive domain has no collisions: three slugs.
    const cs = plan(entries, { caseSensitive: true });
    expect(cs.collisions).toEqual([]);
    expect(actions(cs).map((a) => a[2])).toEqual(["AbC", "abc", "ABC", "other"]);
    expect(
      caseCollisionGroups(
        [
          { key: "a", skip: false },
          { key: "A", skip: true },
        ],
        false,
      ),
    ).toEqual([]);
  });

  it("matches a link of its own kind with the same destination; keeps every other link", () => {
    const dest = (k: string) => `https://example.com/${k}`;
    const existing = new Map<string, ExistingLink>([
      [
        "own",
        { destination: dest("own"), source: "csv-import", importKind: "csv", deleted: false },
      ],
      [
        "moved",
        {
          destination: "https://elsewhere.example/",
          source: "csv-import",
          importKind: "csv",
          deleted: false,
        },
      ],
      [
        "bitly",
        { destination: dest("bitly"), source: "csv-import", importKind: "bitly", deleted: false },
      ],
      ["yourls", { destination: dest("yourls"), source: "yourls-import", deleted: false }],
      ["adm", { destination: dest("adm"), source: "admin", deleted: false }],
      [
        "gone",
        { destination: dest("gone"), source: "csv-import", importKind: "csv", deleted: true },
      ],
      // An older reader without the import kind: never matched by a link-only run.
      ["unknown", { destination: dest("unknown"), source: "csv-import", deleted: false }],
    ]);
    const keys = ["own", "moved", "bitly", "yourls", "adm", "gone", "unknown"];
    expect(
      actions(
        plan(
          keys.map((k) => entry(k)),
          { existing },
        ),
      ),
    ).toEqual([
      ["match", null, "own"],
      ["keep", "other_link", "moved"],
      ["keep", "other_link", "bitly"],
      ["keep", "other_link", "yourls"],
      ["keep", "other_link", "adm"],
      ["keep", "deleted", "gone"],
      ["keep", "other_link", "unknown"],
    ]);
    // The other way round: a Bitly run matches only the Bitly link, YOURLS only YOURLS.
    expect(
      actions(
        plan(
          keys.map((k) => entry(k)),
          { existing, own: BITLY as NonNullable<typeof BITLY> },
        ),
      ).map((a) => a[0]),
    ).toEqual(["keep", "keep", "match", "keep", "keep", "keep", "keep"]);
    expect(
      actions(
        plan(
          keys.map((k) => entry(k)),
          { existing, own: YOURLS as NonNullable<typeof YOURLS> },
        ),
      ).map((a) => a[0]),
    ).toEqual(["keep", "keep", "keep", "match", "keep", "keep", "keep"]);
    expect(
      isOwnLink(
        { destination: "", source: "yourls-import", deleted: false },
        YOURLS as NonNullable<typeof YOURLS>,
      ),
    ).toBe(true);
  });

  it("renames around taken slugs, and matches the renamed link of an earlier run", () => {
    const existing = new Map<string, ExistingLink>([
      ["admin-1", { destination: "https://x.example/", source: "admin", deleted: false }],
      [
        "admin-2",
        {
          destination: "https://example.com/admin",
          source: "csv-import",
          importKind: "csv",
          deleted: false,
        },
      ],
    ]);
    const p = plan([entry("admin"), entry("admin-3")], {
      existing,
      choices: { reserved: "rename" },
    });
    // admin-1 is another link; admin-2 is this run's own earlier rename: it is matched.
    expect(actions(p)).toEqual([
      ["match", "reserved", "admin-2"],
      ["create", null, "admin-3"],
    ]);
  });

  it("never renames a tombstone, so a run after a run makes no admin-1, admin-2, … (I4)", () => {
    // A Bitly link that is deleted at Bitly, with a key that CLCK cannot have as a slug, or
    // that loses a case collision. A tombstone on another slug protects no old address.
    const choices: SlugChoices = {
      reserved: "rename",
      invalid: "rename",
      caseCollisions: { promo: { keep: "promo", others: "rename" } },
    };
    const entries = [
      entry("admin", { deleted: true }),
      entry("bad~", { deleted: true }),
      entry("promo"),
      entry("Promo", { deleted: true }),
      // A live row with the same choices is renamed, as before.
      entry("login"),
    ];
    const first = plan(entries, { choices, own: BITLY as NonNullable<typeof BITLY> });
    expect(actions(first)).toEqual([
      ["skip", "reserved", null],
      ["skip", "invalid_slug", null],
      ["create", null, "promo"],
      ["skip", "case_collision", null],
      ["rename", "reserved", "login-1"],
    ]);
    // A tombstone that an older release made as admin-1 is not found again, and no admin-2
    // is made: the row is skipped in every run.
    const existing = new Map<string, ExistingLink>([
      [
        "admin-1",
        {
          destination: "https://example.com/admin",
          source: "csv-import",
          importKind: "bitly",
          deleted: true,
        },
      ],
    ]);
    const second = plan(entries, { choices, existing, own: BITLY as NonNullable<typeof BITLY> });
    expect(actions(second)[0]).toEqual(["skip", "reserved", null]);
  });

  it("keeps a renamed link that the owner deleted, and makes it on no other slug (I4)", () => {
    // The renamed slug as the domain stores it: lowercase.
    const deleted = (key: string): [string, ExistingLink] => [
      `${key.toLowerCase()}-1`,
      {
        destination: `https://example.com/${key}`,
        source: "csv-import",
        importKind: "csv",
        deleted: true,
      },
    ];
    const choices: SlugChoices = {
      reserved: "rename",
      caseCollisions: { abc: { keep: "abc", others: "rename" } },
    };
    const p = plan([entry("login"), entry("abc"), entry("ABC")], {
      choices,
      existing: new Map([deleted("login"), deleted("ABC")]),
    });
    expect(actions(p)).toEqual([
      // Before: `login-2`, a live link in the place of the one that the owner deleted.
      ["keep", "deleted", "login-1"],
      ["create", null, "abc"],
      ["keep", "deleted", "abc-1"],
    ]);
    // A deleted link of another kind, or with another destination, is only a taken slug.
    for (const other of [
      { destination: "https://example.com/login", source: "admin", deleted: true },
      {
        destination: "https://other.example/",
        source: "csv-import",
        importKind: "csv",
        deleted: true,
      },
    ]) {
      expect(
        actions(plan([entry("login")], { choices, existing: new Map([["login-1", other]]) })),
      ).toEqual([["rename", "reserved", "login-2"]]);
    }
  });

  it("matches a link with another destination only for its count, and only with anyDestination (I6)", () => {
    const existing = new Map<string, ExistingLink>([
      [
        "a",
        {
          destination: "https://edited.example/",
          source: "csv-import",
          importKind: "csv",
          deleted: false,
        },
      ],
      ["b", { destination: "https://edited.example/", source: "admin", deleted: false }],
      [
        "c",
        {
          destination: "https://edited.example/",
          source: "csv-import",
          importKind: "bitly",
          deleted: false,
        },
      ],
      [
        "d",
        {
          destination: "https://edited.example/",
          source: "csv-import",
          importKind: "csv",
          deleted: true,
        },
      ],
    ]);
    const entries = [entry("a"), entry("b"), entry("c"), entry("d")];
    expect(actions(plan(entries, { existing }))).toEqual([
      ["keep", "other_link", "a"],
      ["keep", "other_link", "b"],
      ["keep", "other_link", "c"],
      ["keep", "deleted", "d"],
    ]);
    // `reset`: the link of the run's own kind is matched. A link made another way, a link of
    // another import kind, and a deleted link are kept, as before.
    expect(actions(plan(entries, { existing, anyDestination: true }))).toEqual([
      ["match", "other_destination", "a"],
      ["keep", "other_link", "b"],
      ["keep", "other_link", "c"],
      ["keep", "deleted", "d"],
    ]);
  });

  it("skips a slug that YOURLS gave out and that is not a link (Q54)", () => {
    const reservation = { nextId: 1000n, convert: 36 as const };
    const used = numberToKeyword(46n, 36); // "1a"
    const existing = new Map<string, ExistingLink>([
      [
        "1b",
        {
          destination: "https://example.com/1b",
          source: "csv-import",
          importKind: "csv",
          deleted: false,
        },
      ],
    ]);
    const p = plan([entry(used), entry("1b"), entry("zzz"), entry("a-1")], {
      existing,
      reservation,
    });
    expect(actions(p)).toEqual([
      ["skip", "yourls_reserved", null],
      ["match", null, "1b"],
      // 35·36² + 35·36 + 35 is past next_id.
      ["create", null, "zzz"],
      ["create", null, "a-1"],
    ]);
    // Not case-sensitive: `1A` is stored as `1a`, which YOURLS gave out.
    expect(actions(plan([entry("1A")], { reservation }))).toEqual([
      ["skip", "yourls_reserved", null],
    ]);
    // On a case-sensitive domain with 36, `1A` is not a keyword YOURLS gave out.
    expect(actions(plan([entry("1A")], { reservation, caseSensitive: true }))).toEqual([
      ["create", null, "1A"],
    ]);
    // Without the numbers, nothing is reserved.
    expect(actions(plan([entry(used)]))).toEqual([["create", null, "1a"]]);
  });

  it("skips a row that the importer skips, keeps its key taken, and leaves it out of collisions", () => {
    const p = plan(
      [
        entry("admin"),
        entry("admin-1", { skip: true }),
        entry("Promo"),
        entry("promo", { skip: true }),
      ],
      { choices: { reserved: "rename" } },
    );
    expect(actions(p)).toEqual([
      ["rename", "reserved", "admin-2"],
      ["skip", null, null],
      ["create", null, "promo"],
      ["skip", null, null],
    ]);
    expect(p.collisions).toEqual([]);
    expect(p.unresolvedCollisions).toBe(false);
  });

  it("skips a link that breaks another rule of every link", () => {
    expect(actions(plan([entry("t", { title: "x".repeat(201) })]))).toEqual([
      ["skip", "rule", null],
    ]);
    expect(actions(plan([entry("n", { note: "x".repeat(1001) })]))).toEqual([
      ["skip", "rule", null],
    ]);
  });

  it("moves utm_* values of the destination to the UTM fields", () => {
    const d = mapDestination("https://example.com/p?x=1&utm_source=news&utm_medium=email");
    expect(d).toEqual({
      ok: true,
      destination: "https://example.com/p?x=1",
      utm: {
        source: "news",
        medium: "email",
        campaign: null,
        term: null,
        content: null,
        extra: {},
      },
    });
    // A value that CLCK would write another way stays in the destination.
    expect(mapDestination("https://example.com/?utm_source=News")).toMatchObject({
      ok: true,
      destination: "https://example.com/?utm_source=News",
      utm: { source: null },
    });
  });

  it("makes a tombstone only on a free slug, and never makes one live", () => {
    const dest = (k: string) => `https://example.com/${k}`;
    const existing = new Map<string, ExistingLink>([
      [
        "live",
        { destination: dest("live"), source: "csv-import", importKind: "bitly", deleted: false },
      ],
      [
        "tomb",
        { destination: dest("tomb"), source: "csv-import", importKind: "bitly", deleted: true },
      ],
      ["other", { destination: dest("other"), source: "admin", deleted: true }],
      ["adm", { destination: dest("adm"), source: "admin", deleted: false }],
    ]);
    const own = BITLY as NonNullable<typeof BITLY>;
    const deleted = (k: string) => entry(k, { deleted: true });
    expect(
      actions(plan(["free", "live", "tomb", "other", "adm"].map(deleted), { existing, own })),
    ).toEqual([
      ["create", null, "free"],
      ["keep", "other_link", "live"],
      ["match", null, "tomb"],
      ["keep", "deleted", "other"],
      ["keep", "other_link", "adm"],
    ]);
    // A live row on a tombstone of its own kind: kept, the tombstone stays.
    expect(actions(plan([entry("tomb")], { existing, own }))).toEqual([
      ["keep", "deleted", "tomb"],
    ]);
  });
});
