import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { looksLikeFormula } from "../../shared/csv";
import { linkBatches } from "../../shared/importers/batches";
import {
  BITLY_FIELDS,
  BITLY_HEADERS,
  NOT_BITLY_TEXT,
  readShortLink,
} from "../../shared/importers/bitly/columns";
import {
  type BitlySettings,
  bitlyImporter,
  DEFAULT_BITLY_SETTINGS,
  detect,
  dryRun,
  fingerprintSettings,
  runHost,
} from "../../shared/importers/bitly/index";
import { writeLinksImport } from "../../shared/importers/csv/index";
import {
  BITLY_CLICKS_NOTE,
  collisionNote,
  type LinksDryRun,
  LinksFileError,
  linksDryRunCsv,
} from "../../shared/importers/csv/report";
import { CSV_LIMITS, CsvError, decodeUtf8, readCsv } from "../../shared/importers/csv-reader";
import { DayOrderConflict } from "../../shared/importers/dates";
import { fingerprint } from "../../shared/importers/fingerprint";
import { checkImportLink } from "../../shared/importers/link-row";
import {
  type DumpInput,
  type ExistingLink,
  ImportBlockedError,
  type ImportContext,
  type ImportWriter,
  type LinkBatch,
} from "../../shared/importers/types";
import { RESERVED_SEGMENTS } from "../../shared/reserved";

/**
 * The Bitly importer (shared/importers/bitly/, docs/plan-phase-5.md, section 3 and Task 4,
 * Q135 to Q137). The fixtures are made up from the header names of the plan (section 6): no
 * real export was read. The plan of a link-only file is tested with the generic CSV in
 * test/node/importer-csv.test.ts; the batches go to the local D1 in
 * test/worker/import-links-runs.test.ts.
 */

const NOW = Date.UTC(2026, 11, 1);
const HOST = "brand.example";
const FIXTURES = join("test", "fixtures", "bitly");
const file = (name: string) => readFileSync(join(FIXTURES, name));
const CURRENT = file("current.csv");
/** The cells of the `IP` column of current.csv. They are never read. */
const CURRENT_IPS = [
  "192.0.2.10",
  "198.51.100.7",
  "2001:db8::1",
  "203.0.113.5",
  "192.0.2.11",
  "192.0.2.12",
  "2001:db8::ff",
  "198.51.100.99",
  "203.0.113.250",
  "192.0.2.150",
  "2001:db8::150",
  "192.0.2.151",
];

const ctx = (o: Partial<ImportContext> = {}): ImportContext => ({
  caseSensitive: false,
  now: NOW,
  hostname: HOST,
  ...o,
});
const settings = (o: Partial<BitlySettings> = {}): BitlySettings => ({
  ...DEFAULT_BITLY_SETTINGS,
  ...o,
});
/** The pick for the case collision of current.csv. */
const PICK: BitlySettings["choices"] = {
  caseCollisions: { promo: { keep: "Promo", others: "rename" } },
};

function chunks(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}
const fromBytes =
  (bytes: Uint8Array, size = Math.max(1, bytes.length)): DumpInput =>
  () =>
    decodeUtf8(chunks(bytes, size));
const fromText = (text: string): DumpInput => fromBytes(new TextEncoder().encode(text));

const HEAD = "Link,Custom Link,Date Created,Title,Destination URL,Engagements,Status";
function run(lines: string[], s: Partial<BitlySettings> = {}, c: Partial<ImportContext> = {}) {
  return dryRun(fromText([HEAD, ...lines].join("\n")), settings(s), ctx(c));
}

const plan = (dry: LinksDryRun) =>
  dry.rows.map((r) => [r.line, r.part, r.action, r.reason, r.slug] as const);

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof CsvError || e instanceof LinksFileError) {
      return { name: e.name, code: e.code as string, line: e.line, message: e.message };
    }
    if (e instanceof DayOrderConflict) {
      return { name: e.name, code: "day_order", line: e.dayFirstLine, message: e.message };
    }
    throw e;
  }
  throw new Error("no error");
}

function recorder() {
  const batches: LinkBatch[] = [];
  let totals = 0;
  const writer: ImportWriter = {
    writeLinks: async (batch) => {
      batches.push(structuredClone(batch));
      return batch.links.map((l, i) => ({
        slug: l.slug,
        id: batch.start + i + 1,
        status: "created",
      }));
    },
    writeTotals: async () => {
      totals += 1;
    },
  };
  return { writer, batches, totals: () => totals };
}

describe("the header", () => {
  it("reads the names of the current export, with an empty cell and a date range", async () => {
    const found = await detect(fromBytes(CURRENT));
    expect(found).toEqual({
      read: ["link", "custom", "created", "title", "destination", "clicks", "status"],
      ignored: ["IP"],
      rows: 12,
      hosts: [
        { host: HOST, rows: 10 },
        { host: "bit.ly", rows: 2 },
      ],
      clicks: "import",
      dates: "mdy",
    });
  });

  it("reads the older names after lines before the header, and the first click column", async () => {
    const older = file("older.csv");
    const found = await detect(fromBytes(older));
    expect(found).toMatchObject({
      read: ["link", "custom", "created", "title", "destination", "clicks", "status"],
      ignored: ["Clicks for date range"],
      rows: 3,
      hosts: [{ host: "bit.ly", rows: 3 }],
      dates: null,
    });
    const dry = await dryRun(fromBytes(older), settings({ host: "bit.ly" }), ctx());
    expect(plan(dry)).toEqual([
      [5, "link", "create", null, "old1"],
      [6, "link", "create", null, "old2"],
      [6, "custom", "create", null, "oldcustom"],
      [7, "link", "create", null, "old3"],
    ]);
    // "Clicks for all time", not "Clicks for date range". The custom back-half has the count.
    expect(dry.links.map((l) => [l.slug, l.imported_click_offset])).toEqual([
      ["old1", 10],
      ["old2", 0],
      ["oldcustom", 20],
      ["old3", null],
    ]);
  });

  it("names the columns that it expects when the file is not a Bitly export", async () => {
    for (const text of [
      "slug,destination\na,https://example.com/a\n",
      "Link,Title\nhttps://bit.ly/a,x\n",
      "",
      Array.from({ length: 10 }, (_, i) => `preamble ${i}`).join("\n") +
        `\n${HEAD}\nhttps://bit.ly/a,,,,https://example.com/a,,\n`,
    ]) {
      const e = await errorOf(dryRun(fromText(text), settings(), ctx()));
      expect(e).toMatchObject({ code: "not_bitly", line: null });
      expect(e.message).toBe(NOT_BITLY_TEXT);
      await expect(detect(fromText(text))).rejects.toThrow(LinksFileError);
    }
    expect(NOT_BITLY_TEXT).toContain(BITLY_HEADERS.current);
    expect(NOT_BITLY_TEXT).toContain(BITLY_HEADERS.older);
    // The header on line 10 is still found.
    const nine = Array.from({ length: 9 }, (_, i) => `preamble ${i}`).join("\n");
    const late = await dryRun(
      fromText(`${nine}\n${HEAD}\nhttps://bit.ly/a,,,,https://example.com/a,,\n`),
      settings({ host: "bit.ly" }),
      ctx(),
    );
    expect(plan(late)).toEqual([[11, "link", "create", null, "a"]]);
  });

  it("stops at a field two times, and names the expected header in each field", async () => {
    const e = await errorOf(
      dryRun(
        fromText("Link,Bitlink,Destination URL\nhttps://bit.ly/a,https://bit.ly/b,https://e.com\n"),
        settings(),
        ctx(),
      ),
    );
    expect(e).toMatchObject({ code: "duplicate_column", line: 1 });
    expect(e.message).toContain("Columns 1 and 2 of the header are both the Link column.");
    for (const f of Object.values(BITLY_FIELDS)) {
      expect(BITLY_HEADERS.current.toLowerCase()).toContain(f.label.toLowerCase());
    }
  });
});

describe("the rows of an export", () => {
  it("plans current.csv on the domain's own short domain", async () => {
    const dry = await dryRun(fromBytes(CURRENT), settings({ choices: PICK }), ctx());
    expect(plan(dry)).toEqual([
      [2, "link", "create", null, "3xyzabc"],
      [2, "custom", "create", null, "launch"],
      [3, "link", "create", null, "4abcdef"],
      [4, "link", "skip", "other_host", null],
      // No scheme: read the same way.
      [5, "link", "create", null, "6noscheme"],
      // Two path parts.
      [6, "link", "skip", "bad_link", null],
      // Deleted at Bitly: both back-halves are tombstones.
      [7, "link", "create", null, "7gone00"],
      [7, "custom", "create", null, "old-promo"],
      [8, "link", "create", null, "promo"],
      [9, "link", "rename", "case_collision", "promo-1"],
      // 101 characters.
      [10, "link", "skip", "invalid_slug", null],
      [11, "link", "skip", "reserved", null],
      [12, "link", "skip", "invalid_slug", null],
      // The link is on bit.ly, and its custom back-half on the brand.
      [13, "link", "skip", "other_host", null],
      [13, "custom", "create", null, "moved"],
    ]);
    expect(dry.report.bitly).toEqual({
      hosts: {
        total: 2,
        items: [
          { host: HOST, rows: 10 },
          { host: "bit.ly", rows: 2 },
        ],
      },
      host: HOST,
      statuses: {
        total: 3,
        items: [
          { status: "Active", rows: 10 },
          { status: "Deleted", rows: 1 },
          { status: "Hidden", rows: 1 },
        ],
      },
      deletedRows: 1,
      customRows: 3,
      badLinks: 1,
      otherHost: 2,
    });
    expect(dry.report.counts).toMatchObject({ rows: 12, links: 15, tombstones: 2, send: 9 });
    expect(dry.links[0]).toEqual({
      slug: "3xyzabc",
      destination: "https://example.com/launch",
      title: "Launch",
      utm: { source: "bitly", medium: null, campaign: null, term: null, content: null, extra: {} },
      created_at: Date.UTC(2026, 10, 28, 12),
      imported_click_offset: 0,
    });
  });

  it("makes two links of a row with a custom back-half, with the count on the custom one", async () => {
    const dry = await run([
      "https://brand.example/r4nd0m,https://brand.example/custom,1/2/2026,T,https://example.com/x,42,Active",
      "https://brand.example/bad1,https://brand.example/c2,1/2/2026,T,https://example.com/y,,Active",
      "https://brand.example/same,brand.example/same,1/2/2026,T,https://example.com/z,8,Active",
      "https://brand.example/l4,https://other.example/c4,1/2/2026,T,https://example.com/w,6,Active",
    ]);
    expect(dry.links.map((l) => [l.slug, l.destination, l.imported_click_offset])).toEqual([
      ["r4nd0m", "https://example.com/x", 0],
      ["custom", "https://example.com/x", 42],
      // A bad count: null on the custom one (keep), and 0 is not set on the other either.
      ["bad1", "https://example.com/y", null],
      ["c2", "https://example.com/y", null],
      // The custom cell names the link itself: one link.
      ["same", "https://example.com/z", 8],
      // The custom back-half is on another short domain: the count stays on the link.
      ["l4", "https://example.com/w", 6],
    ]);
    expect(dry.report.noClicks.items).toEqual([{ line: 3, key: "c2", text: "" }]);
  });

  it("gives the count to the other link when the custom back-half is not imported (I3)", async () => {
    const long = "x".repeat(101);
    const existing = new Map<string, ExistingLink>([
      ["taken", { destination: "https://example.com/other", source: "admin", deleted: false }],
    ]);
    const lines = [
      // A reserved path, a slug that is another CLCK link, and a slug over 100 characters.
      "https://brand.example/3abc,https://brand.example/login,1/2/2026,T,https://example.com/a,500,Active",
      "https://brand.example/4abc,https://brand.example/taken,1/2/2026,T,https://example.com/b,40,Active",
      `https://brand.example/5abc,https://brand.example/${long},1/2/2026,T,https://example.com/c,30,Active`,
      // A case collision that the custom back-half loses.
      "https://brand.example/6abc,https://brand.example/Promo,1/2/2026,T,https://example.com/d,20,Active",
      "https://brand.example/promo,,1/2/2026,T,https://example.com/e,7,Active",
      // The custom back-half is imported: the count stays on it, and the other link has 0.
      "https://brand.example/7abc,https://brand.example/fine,1/2/2026,T,https://example.com/f,10,Active",
      // A bad count on a row whose custom back-half is not imported: null (keep), not 0.
      "https://brand.example/8abc,https://brand.example/api,1/2/2026,T,https://example.com/g,many,Active",
    ];
    const dry = await run(
      lines,
      { choices: { caseCollisions: { promo: { keep: "promo", others: "skip" } } } },
      { existing },
    );
    expect(dry.report.blockers).toEqual([]);
    expect(dry.links.map((l) => [l.slug, l.imported_click_offset])).toEqual([
      // Before: 0, and the 500 engagements of the row went to no link.
      ["3abc", 500],
      ["4abc", 40],
      ["5abc", 30],
      ["6abc", 20],
      ["promo", 7],
      ["7abc", 0],
      ["fine", 10],
      ["8abc", null],
    ]);
    // The CSV of the dry run shows the count on the link that gets it.
    const row = (slug: string) => dry.rows.find((r) => r.slug === slug);
    expect(row("3abc")).toMatchObject({ clicksText: "500", offset: 500 });
    expect(row("7abc")).toMatchObject({ clicksText: null, offset: 0 });
    expect(dry.report.noClicks.items).toEqual([{ line: 8, key: "8abc", text: "many" }]);
    expect(dry.report.clicksNotImported).toEqual({ total: 0, items: [] });
    expect(dry.report.counts.clicksNotImported).toBe(0);
  });

  it("lists a row whose click count goes to no link, because neither link is imported (I3)", async () => {
    const dry = await run([
      // Both are reserved paths.
      "https://brand.example/admin,https://brand.example/login,1/2/2026,T,https://example.com/a,500,Active",
      // The same, with no clicks: nothing is lost, so nothing is listed.
      "https://brand.example/api,https://brand.example/Login,1/2/2026,T,https://example.com/b,0,Active",
      // A row with one link that is skipped is listed with its reason only.
      "https://brand.example/robots.txt,,1/2/2026,T,https://example.com/c,9,Active",
      // Deleted at Bitly: a tombstone has no count.
      "https://brand.example/_health,https://brand.example/favicon.ico,1/2/2026,T,https://example.com/d,8,Deleted",
    ]);
    expect(dry.links).toEqual([]);
    expect(dry.report.clicksNotImported).toEqual({
      total: 1,
      items: [{ line: 2, key: "login", text: "500" }],
    });
    expect(dry.report.counts.clicksNotImported).toBe(1);
    const csv = linksDryRunCsv(dry);
    expect(csv).toContain('"click_count_not_imported",2,"login"');
    expect(csv).toContain("No link of this row is imported, so its click count is not imported.");
  });

  it("plans only the picked short domain", async () => {
    const lines = [
      "https://bit.ly/aaa,,1/2/2026,T,https://example.com/1,1,Active",
      "https://brand.example/bbb,,1/2/2026,T,https://example.com/2,2,Active",
      "bit.ly/ccc,,1/2/2026,T,https://example.com/3,3,Active",
    ];
    const bitly = await run(lines, { host: "BIT.LY" });
    expect(bitly.links.map((l) => l.slug)).toEqual(["aaa", "ccc"]);
    expect(bitly.report.bitly?.otherHost).toBe(1);
    const brand = await run(lines);
    expect(brand.links.map((l) => l.slug)).toEqual(["bbb"]);
    expect(runHost(settings(), ctx())).toBe(HOST);
    // A short domain with no link of the file blocks the import.
    const none = await run(lines, {}, { hostname: "links.example.com" });
    expect(none.report.blockers).toEqual(["no_host"]);
    await expect(writeLinksImport(none, recorder().writer)).rejects.toThrow(ImportBlockedError);
    expect((await run([], {}, { hostname: undefined })).report.blockers).toEqual(["no_host"]);
  });

  it("reads a short link with or without a scheme, and nothing else", () => {
    expect(readShortLink("https://bit.ly/3xYzAbC")).toEqual({
      host: "bit.ly",
      backHalf: "3xYzAbC",
    });
    expect(readShortLink(" HTTP://Bit.LY/AbC ")).toEqual({ host: "bit.ly", backHalf: "AbC" });
    expect(readShortLink("bit.ly/abc")).toEqual({ host: "bit.ly", backHalf: "abc" });
    for (const bad of [
      "",
      "abc",
      "/abc",
      "bit.ly/",
      "bit.ly/a/b",
      "bit.ly/abc/",
      "bit.ly/abc?x=1",
      "bit.ly/abc#x",
      "bit.ly:443/abc",
      "ftp://bit.ly/abc",
      "https://user@bit.ly/abc",
      "https:///abc",
      "bit_ly/abc",
    ]) {
      expect(readShortLink(bad), bad).toBeNull();
    }
  });

  it("never sends a reserved path as a slug, in any case (spec section 17)", async () => {
    const lines: string[] = [];
    for (const segment of RESERVED_SEGMENTS) {
      for (const half of [
        segment,
        segment.toUpperCase(),
        `${segment[0]?.toUpperCase()}${segment.slice(1)}`,
        segment.replace(/[a-z]/, (c) => c.toUpperCase()),
      ]) {
        lines.push(
          `https://brand.example/${half},,1/2/2026,T,https://example.com/${half},1,Active`,
        );
        lines.push(
          `https://brand.example/x${half},https://brand.example/${half},1/2/2026,T,https://example.com/c${half},1,Deleted`,
        );
      }
    }
    for (const caseSensitive of [false, true]) {
      for (const reserved of ["skip", "rename"] as const) {
        const dry = await run(lines, { choices: { reserved } }, { caseSensitive });
        const sent = dry.links.map((l) => l.slug.toLowerCase());
        for (const segment of RESERVED_SEGMENTS) expect(sent).not.toContain(segment);
        for (const l of dry.links) {
          expect(checkImportLink(l, caseSensitive).ok, l.slug).toBe(true);
        }
      }
    }
  });
});

describe("deleted links (Q135)", () => {
  const lines = [
    "https://brand.example/live,,1/2/2026,T,https://example.com/live,5,Active",
    "https://brand.example/gone,https://brand.example/gone-custom,1/2/2026,T,https://example.com/gone,9,Deleted",
    "https://brand.example/gone2,,1/2/2026,T,https://example.com/gone2,3, deleted ",
  ];

  it("are tombstones by default, for both back-halves of the row, with no count", async () => {
    const dry = await run(lines);
    expect(dry.links.map((l) => [l.slug, l.deleted ?? false, l.imported_click_offset])).toEqual([
      ["live", false, 5],
      ["gone", true, 0],
      ["gone-custom", true, 0],
      ["gone2", true, 0],
    ]);
    expect(dry.report.counts.tombstones).toBe(3);
    expect(dry.report.bitly?.deletedRows).toBe(2);
  });

  it('make nothing with "Skip", and their slugs stay out of renames', async () => {
    const dry = await run(lines, { deleted: "skip" });
    expect(dry.links.map((l) => l.slug)).toEqual(["live"]);
    expect(plan(dry).slice(1)).toEqual([
      [3, "link", "skip", "deleted_skipped", null],
      [3, "custom", "skip", "deleted_skipped", null],
      [4, "link", "skip", "deleted_skipped", null],
    ]);
    const renamed = await run(
      [
        "https://brand.example/Admin,,1/2/2026,T,https://example.com/a,1,Active",
        "https://brand.example/admin-1,,1/2/2026,T,https://example.com/b,1,Deleted",
      ],
      { deleted: "skip", choices: { reserved: "rename" } },
    );
    expect(renamed.links.map((l) => l.slug)).toEqual(["admin-2"]);
  });

  it("are never renamed: a deleted link with a reserved back-half is skipped in every run (I4)", async () => {
    const lines = [
      "https://brand.example/admin,,1/2/2026,T,https://example.com/a,5,Deleted",
      "https://brand.example/gone,,1/2/2026,T,https://example.com/b,5,Deleted",
    ];
    const s = { choices: { reserved: "rename" as const } };
    const first = await run(lines, s);
    expect(plan(first)).toEqual([
      [2, "link", "skip", "reserved", null],
      [3, "link", "create", null, "gone"],
    ]);
    expect(first.links.map((l) => l.slug)).toEqual(["gone"]);
    // The second run of the same file: `gone` is matched, and no `admin-1` or `admin-2`.
    const existing = new Map<string, ExistingLink>([
      [
        "gone",
        {
          destination: "https://example.com/b",
          source: "csv-import",
          importKind: "bitly",
          deleted: true,
          offset: 0,
        },
      ],
    ]);
    expect(plan(await run(lines, s, { existing }))).toEqual([
      [2, "link", "skip", "reserved", null],
      [3, "link", "match", null, "gone"],
    ]);
  });

  it("are never a live link: a slug that is a link already is kept as it is", async () => {
    const existing = new Map<string, ExistingLink>([
      [
        "gone",
        { destination: "https://example.com/gone", source: "admin", deleted: false, offset: 0 },
      ],
      [
        "gone2",
        {
          destination: "https://example.com/gone2",
          source: "csv-import",
          importKind: "bitly",
          deleted: true,
          offset: 0,
        },
      ],
    ]);
    const dry = await run(lines, {}, { existing });
    expect(plan(dry)).toEqual([
      [2, "link", "create", null, "live"],
      [3, "link", "keep", "other_link", "gone"],
      [3, "custom", "create", null, "gone-custom"],
      // A second run of the same file: the tombstone is matched, and nothing changes.
      [4, "link", "match", null, "gone2"],
    ]);
    for (const l of dry.links) {
      if (l.slug !== "live") expect(l.deleted).toBe(true);
    }
  });
});

describe("case collisions (Q137)", () => {
  const lines = [
    "https://brand.example/Sale,,1/2/2026,T,https://example.com/upper,1,Active",
    "https://brand.example/sale,,1/2/2026,T,https://example.com/lower,2,Active",
    "https://brand.example/SALE,,1/2/2026,T,https://example.com/upper,3,Active",
    "https://brand.example/Old,,1/2/2026,T,https://example.com/old,3,Deleted",
    "https://brand.example/old,,1/2/2026,T,https://example.com/new,3,Active",
  ];

  it("are found on a domain that is not case-sensitive, and offered the Phase 2 choices", async () => {
    const open = await run(lines);
    expect(open.report.blockers).toEqual(["case_collisions"]);
    expect(open.report.collisions.items.map((c) => [c.slug, c.keywords])).toEqual([
      ["sale", ["Sale", "sale", "SALE"]],
      ["old", ["Old", "old"]],
    ]);
    expect(collisionNote("bitly")).toContain("not case-sensitive");

    const picked = await run(lines, {
      choices: {
        caseCollisions: {
          sale: { keep: "Sale", others: "skip" },
          old: { keep: "old", others: "rename" },
        },
      },
    });
    expect(picked.report.blockers).toEqual([]);
    expect(plan(picked)).toEqual([
      [2, "link", "create", null, "sale"],
      [3, "link", "skip", "case_collision", null],
      [4, "link", "skip", "case_collision", null],
      // `Old` is deleted at Bitly: a tombstone is never renamed (Phase 5 review, I4), so the
      // choice "rename" skips it.
      [5, "link", "skip", "case_collision", null],
      [6, "link", "create", null, "old"],
    ]);
    // `sale` now goes to the destination of `Sale`. `SALE` had the same one. `Old` was deleted
    // at Bitly, and its address now answers.
    expect(picked.report.otherAddresses).toEqual({
      total: 2,
      items: [
        {
          line: 3,
          key: "sale",
          slug: null,
          from: "https://example.com/lower",
          to: "https://example.com/upper",
        },
        { line: 5, key: "Old", slug: null, from: null, to: "https://example.com/new" },
      ],
    });
    expect(picked.report.counts.otherAddresses).toBe(2);
    expect(linksDryRunCsv(picked)).toContain('"old_address",3,"sale"');
  });

  it("are none on a domain that is case-sensitive", async () => {
    const dry = await run(lines, {}, { caseSensitive: true });
    expect(dry.report.collisions.total).toBe(0);
    expect(dry.report.otherAddresses.total).toBe(0);
    expect(dry.links.map((l) => l.slug)).toEqual(["Sale", "sale", "SALE", "Old", "old"]);
  });

  it("skips a back-half over 100 characters, and cannot rename it", async () => {
    const long = `A${"b".repeat(100)}`;
    const ok = `A${"b".repeat(99)}`;
    for (const invalid of ["skip", "rename"] as const) {
      const dry = await run(
        [
          `https://brand.example/${long},,1/2/2026,T,https://example.com/long,1,Active`,
          `https://brand.example/${ok},,1/2/2026,T,https://example.com/ok,1,Active`,
        ],
        { choices: { invalid } },
        { caseSensitive: true },
      );
      expect(plan(dry)).toEqual([
        [2, "link", "skip", invalid === "skip" ? "invalid_slug" : "cannot_rename", null],
        [3, "link", "create", null, ok],
      ]);
    }
  });
});

describe("dates (Q135)", () => {
  it("reads month first when the file shows it, at 12:00 UTC", async () => {
    const dry = await dryRun(fromBytes(CURRENT), settings({ choices: PICK, dates: "dmy" }), ctx());
    expect(dry.report.dates).toMatchObject({ order: "mdy", decidedBy: "file" });
    expect(dry.links[0]?.created_at).toBe(Date.UTC(2026, 10, 28, 12));
  });

  it("reads day first when the file shows it", async () => {
    const dry = await dryRun(fromBytes(file("dmy.csv")), settings({ dates: "mdy" }), ctx());
    expect(dry.report.dates).toMatchObject({ order: "dmy", decidedBy: "file" });
    expect(dry.links.map((l) => l.created_at)).toEqual([
      Date.UTC(2026, 10, 28, 12),
      Date.UTC(2026, 3, 3, 12),
    ]);
  });

  it("uses the setting when no value decides, and shows samples", async () => {
    const older = file("older.csv");
    const mdy = await dryRun(fromBytes(older), settings({ host: "bit.ly" }), ctx());
    expect(mdy.report.dates).toEqual({
      order: "mdy",
      decidedBy: "setting",
      samples: [
        { line: 5, text: "3/4/2026", utc: "2026-03-04T12:00:00.000Z" },
        { line: 6, text: "3/5/2026", utc: "2026-03-05T12:00:00.000Z" },
        { line: 7, text: "2026-03-06", utc: "2026-03-06T12:00:00.000Z" },
      ],
    });
    const dmy = await dryRun(fromBytes(older), settings({ host: "bit.ly", dates: "dmy" }), ctx());
    expect(dmy.links.map((l) => l.created_at)).toEqual([
      Date.UTC(2026, 3, 3, 12),
      Date.UTC(2026, 4, 3, 12),
      Date.UTC(2026, 4, 3, 12),
      Date.UTC(2026, 2, 6, 12),
    ]);
    // Another order is another fingerprint.
    expect(
      await fingerprint([older], fingerprintSettings(settings({ host: "bit.ly" }), ctx())),
    ).not.toBe(
      await fingerprint(
        [older],
        fingerprintSettings(settings({ host: "bit.ly", dates: "dmy" }), ctx()),
      ),
    );
  });

  it("stops a file with both forms, and names a line of each", async () => {
    const mixed = file("mixed-dates.csv");
    const e = await errorOf(dryRun(fromBytes(mixed), settings(), ctx()));
    expect(e).toMatchObject({ name: "DayOrderConflict", line: 3 });
    expect(e.message).toContain("line 3 has the day first, and line 4 has the month first");
    await expect(detect(fromBytes(mixed))).rejects.toThrow(DayOrderConflict);
  });

  it("gives null for a day that is not readable, does not exist, or is later than tomorrow", async () => {
    const dry = await run([
      "https://brand.example/a,,,T,https://example.com/a,1,Active",
      "https://brand.example/b,,2/30/2026,T,https://example.com/b,1,Active",
      "https://brand.example/c,,12/24/2026,T,https://example.com/c,1,Active",
      "https://brand.example/d,,Nov 28 2026,T,https://example.com/d,1,Active",
      "https://brand.example/e,,2026-11-28 10:00,T,https://example.com/e,1,Active",
    ]);
    expect(dry.links.map((l) => l.created_at)).toEqual([null, null, null, null, null]);
    expect(dry.report.noDate.items.map((d) => [d.line, d.text])).toEqual([
      [2, ""],
      [3, "2/30/2026"],
      [4, "12/24/2026"],
      [5, "Nov 28 2026"],
      [6, "2026-11-28 10:00"],
    ]);
  });
});

describe("click counts", () => {
  it("covers only Bitly's history, as the dry run says, and follows the setting", async () => {
    expect(BITLY_CLICKS_NOTE).toContain("30 days to 2 years");
    const existing = new Map<string, ExistingLink>([
      [
        "custom",
        {
          destination: "https://example.com/x",
          source: "csv-import",
          importKind: "bitly",
          deleted: false,
          offset: 30,
        },
      ],
    ]);
    const lines = [
      "https://brand.example/r4nd0m,https://brand.example/custom,1/2/2026,T,https://example.com/x,42,Active",
    ];
    const offsets = async (clicks: BitlySettings["clicks"]) =>
      (await run(lines, { clicks }, { existing })).links.map((l) => l.imported_click_offset);
    expect(await offsets("import")).toEqual([0, 42]);
    expect(await offsets("keep")).toEqual([null, null]);
    expect(await offsets("reset")).toEqual([0, 0]);
    const dry = await run(lines, { clicks: "import" }, { existing });
    expect(dry.report.offsets.items).toEqual([
      { line: 2, key: "custom", slug: "custom", old: 30, new: 42 },
    ]);
  });

  it("rejects settings that are not in the lists", async () => {
    for (const bad of [
      { clicks: "all" },
      { dates: "ymd" },
      { deleted: "live" },
    ] as unknown as Partial<BitlySettings>[]) {
      await expect(run([], bad)).rejects.toThrow(RangeError);
    }
  });
});

describe("what a Bitly file never gives", () => {
  it("has no tags and no totals, and reads no cell of another column", async () => {
    const dry = await dryRun(fromBytes(CURRENT), settings({ choices: PICK }), ctx());
    const { writer, batches, totals } = recorder();
    const summary = await writeLinksImport(dry, writer);
    expect(totals()).toBe(0);
    expect(summary.totalsBatches).toBe(0);
    expect(batches.flatMap((b) => b.links).every((l) => l.tags === undefined)).toBe(true);
    expect(dry.report.counts.tags).toBe(0);
    const everything = [
      JSON.stringify(dry),
      JSON.stringify(batches),
      linksDryRunCsv(dry),
      JSON.stringify(await detect(fromBytes(CURRENT))),
    ].join("\n");
    for (const ip of CURRENT_IPS) expect(everything).not.toContain(ip);
  });

  it("writes a report CSV whose cells never start a formula", async () => {
    const dry = await dryRun(fromBytes(CURRENT), settings({ choices: PICK }), ctx());
    const csv = linksDryRunCsv(dry);
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
    expect(csv).toContain(`"'=cmd"`);
    const records: string[][] = [];
    for await (const r of readCsv([csv])) records.push(r.cells);
    expect(records.filter((r) => r[0] === "row")).toHaveLength(dry.rows.length);
    expect(records.filter((r) => r[0] === "short_domain").map((r) => r[2])).toEqual([
      HOST,
      "bit.ly",
    ]);
    for (const record of records) {
      for (const cell of record) expect(looksLikeFormula(cell), cell).toBe(false);
    }
  });
});

// 200,000 rows take more than a second here, and can take more than 5 on a slow CI runner.
describe("hostile files", { timeout: 30_000 }, () => {
  it("stops at a broken quote, and takes a BOM and CRLF", async () => {
    const broken = `${HEAD}\nhttps://brand.example/a,,1/2/2026,"T "x"",https://example.com/a,1,Active\n`;
    expect(await errorOf(dryRun(fromText(broken), settings(), ctx()))).toMatchObject({
      code: "text_after_quote",
      line: 2,
    });
    const crlf = `﻿${HEAD}\r\nhttps://brand.example/a,,1/2/2026,T,https://example.com/a,1,Active\r\n`;
    expect(plan(await dryRun(fromText(crlf), settings(), ctx()))).toEqual([
      [2, "link", "create", null, "a"],
    ]);
  });

  it("skips a row with another number of cells, and reads none of its cells", async () => {
    const dry = await run([
      "https://brand.example/a,,1/2/2026,T,https://example.com/a,1,Active,192.0.2.1",
      "https://brand.example/b,,1/2/2026,T,https://example.com/b,1,Active",
    ]);
    expect(plan(dry)).toEqual([
      [2, null, "skip", "columns", null],
      [3, "link", "create", null, "b"],
    ]);
    expect(JSON.stringify(dry)).not.toContain("192.0.2.1");
  });

  it("takes a cell at the size limit, and stops past it", async () => {
    const big = "t".repeat(CSV_LIMITS.cellChars);
    const dry = await run([
      `https://brand.example/a,,1/2/2026,${big},https://example.com/a,1,Active`,
    ]);
    expect(dry.links[0]?.title).toHaveLength(200);
    expect(
      await errorOf(
        run([`https://brand.example/a,,1/2/2026,${big}t,https://example.com/a,1,Active`]),
      ),
    ).toMatchObject({ code: "cell_too_long", line: 2 });
  });

  it("takes 200,000 data rows after lines before the header, and stops one row past it", async () => {
    const rows = (n: number) => {
      const parts = ["Links export", HEAD];
      for (let i = 0; i < n; i++) {
        parts.push(`bit.ly/r${i},,1/2/2026,,https://example.com/${i},${i},Active`);
      }
      return `${parts.join("\n")}\n`;
    };
    const at = await dryRun(
      fromText(rows(CSV_LIMITS.dataRows)),
      settings({ host: "bit.ly" }),
      ctx({
        caseSensitive: true,
      }),
    );
    expect(at.links).toHaveLength(CSV_LIMITS.dataRows);
    expect(
      await errorOf(
        dryRun(fromText(rows(CSV_LIMITS.dataRows + 1)), settings({ host: "bit.ly" }), ctx()),
      ),
    ).toMatchObject({ code: "too_many_rows" });
  }, 60_000);
});

describe("import and sync", () => {
  it("send the batches of 100 links in the order of the file, and the same for every chunk size", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 120; i++) {
      lines.push(
        `https://brand.example/r${i},https://brand.example/c${i},1/2/2026,"T, ${i}",https://example.com/${i},${i},${i % 10 === 0 ? "Deleted" : "Active"}`,
      );
    }
    const bytes = new TextEncoder().encode(`﻿${[HEAD, ...lines].join("\r\n")}\r\n`);
    for (const step of [bitlyImporter.import, bitlyImporter.sync]) {
      const { writer, batches } = recorder();
      const summary = await step(fromBytes(bytes), settings(), ctx(), writer);
      expect(batches.map((b) => b.links.length)).toEqual([100, 100, 40]);
      expect(batches[0]?.links.slice(0, 2).map((l) => l.slug)).toEqual(["r0", "c0"]);
      expect(summary.links.created).toBe(240);
    }
    const s = settings();
    const fp = fingerprintSettings(s, ctx());
    const want = JSON.stringify(linkBatches((await dryRun(fromBytes(bytes), s, ctx())).links));
    const print = await fingerprint([bytes], fp);
    for (const size of [1024 * 1024, 4096, 7]) {
      const dry = await dryRun(fromBytes(bytes, size), s, ctx());
      expect(JSON.stringify(linkBatches(dry.links)), String(size)).toBe(want);
      expect(await fingerprint(chunks(bytes, size), fp)).toBe(print);
    }
    // The short domain of the fingerprint is the one that the run uses.
    expect(fingerprintSettings(settings({ host: null }), ctx())).toEqual(
      fingerprintSettings(settings({ host: "Brand.Example" }), ctx()),
    );
  });
});
