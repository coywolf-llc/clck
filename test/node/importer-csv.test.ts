import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { looksLikeFormula } from "../../shared/csv";
import { linkBatches } from "../../shared/importers/batches";
import {
  CSV_EXPECTED,
  type CsvSettings,
  csvImporter,
  DEFAULT_CSV_SETTINGS,
  detect,
  dryRun,
  fingerprintSettings,
  readCount,
  writeLinksImport,
} from "../../shared/importers/csv/index";
import {
  LINKS_RUN_REPORT_COUNTS,
  type LinksDryRun,
  LinksFileError,
  linksDryRunCsv,
  linksRunReport,
  SAFETY_HASHES_PER_RUN_FREE,
  SAFETY_HASHES_PER_RUN_PAID,
  safetyHashesPerRun,
  safetyRuns,
} from "../../shared/importers/csv/report";
import { CSV_LIMITS, CsvError, decodeUtf8, readCsv } from "../../shared/importers/csv-reader";
import { fingerprint } from "../../shared/importers/fingerprint";
import { ROWS } from "../../shared/importers/sql";
import {
  type DumpInput,
  type ExistingLink,
  ImportBlockedError,
  type ImportContext,
  type ImportWriter,
  type LinkBatch,
} from "../../shared/importers/types";
import { numberToKeyword } from "../../shared/importers/yourls/keywords";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { urlExpressions } from "../../shared/safe-browsing";
import {
  CHECKS_SAFETY_HASHES_FREE,
  CHECKS_SAFETY_HASHES_PAID,
  checksLimits,
} from "../../src/budget";

/**
 * The generic CSV importer (shared/importers/csv/, docs/plan-phase-5.md, section 3 and Task 3,
 * Q133, Q137, Q149). It runs on the strict reader of Task 2 and the slug plan of Task 1. The
 * batches that it gives are written by src/importers/write.ts; test/worker/import-links-runs.test.ts
 * sends them to the local D1 and measures their rows.
 */

const NOW = Date.UTC(2026, 11, 1);
const FIXTURES = join("test", "fixtures", "csv");
const GENERIC = readFileSync(join(FIXTURES, "generic.csv"));
/** The cells of the `ip` column of generic.csv. They are never read. */
const GENERIC_IPS = [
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
  "192.0.2.151",
  "2001:db8::150",
];

const ctx = (o: Partial<ImportContext> = {}): ImportContext => ({
  caseSensitive: false,
  now: NOW,
  ...o,
});
const settings = (o: Partial<CsvSettings> = {}): CsvSettings => ({ ...DEFAULT_CSV_SETTINGS, ...o });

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

function run(text: string, s: Partial<CsvSettings> = {}, c: Partial<ImportContext> = {}) {
  return dryRun(fromText(text), settings(s), ctx(c));
}

const actions = (dry: LinksDryRun) =>
  dry.rows.map((r) => [r.line, r.action, r.reason, r.slug] as const);

/** The error of a call: its class name, code, and line. */
async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof CsvError || e instanceof LinksFileError) {
      return { name: e.name, code: e.code, line: e.line, message: e.message };
    }
    throw e;
  }
  throw new Error("no error");
}

/** A writer that keeps the batches and answers `created` for every link. */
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

const own = (destination: string, o: Partial<ExistingLink> = {}): ExistingLink => ({
  destination,
  source: "csv-import",
  importKind: "csv",
  deleted: false,
  offset: 0,
  ...o,
});

describe("the header", () => {
  it("reads a file with only slug and destination", async () => {
    const bytes = readFileSync(join(FIXTURES, "minimal.csv"));
    const dry = await dryRun(fromBytes(bytes), settings(), ctx());
    expect(actions(dry)).toEqual([
      [2, "create", null, "abc"],
      [3, "create", null, "def"],
    ]);
    expect(dry.links).toEqual([
      {
        slug: "abc",
        destination: "https://example.com/abc",
        title: null,
        utm: expect.any(Object),
        created_at: null,
        imported_click_offset: null,
      },
      expect.objectContaining({ slug: "def", created_at: null, imported_click_offset: null }),
    ]);
    expect(dry.report.columns).toEqual({ read: ["slug", "destination"], ignored: [] });
    expect(dry.report.counts.noClicks).toBe(0);
    expect(dry.report.counts.noDate).toBe(0);
    expect(await detect(fromBytes(bytes))).toEqual({
      read: ["slug", "destination"],
      ignored: [],
      clicks: "keep",
      hasDates: false,
      hasTags: false,
    });
  });

  it("reads every column in another case and order, and lists the others by name", async () => {
    const dry = await dryRun(fromBytes(GENERIC), settings(), ctx());
    expect(dry.report.columns).toEqual({
      read: ["slug", "destination", "title", "tags", "created_at", "clicks", "note"],
      ignored: ["IP"],
    });
    expect(await detect(fromBytes(GENERIC))).toEqual({
      // In the order of the file. The byte order mark is not part of the first name.
      read: ["note", "clicks", "destination", "slug", "title", "tags", "created_at"],
      ignored: ["IP"],
      clicks: "import",
      hasDates: true,
      hasTags: true,
    });
    const swapped = await run("DESTINATION ,  Slug\nhttps://example.com/x,x\n");
    expect(swapped.links.map((l) => [l.slug, l.destination])).toEqual([
      ["x", "https://example.com/x"],
    ]);
  });

  it("stops at a column name two times, of any column", async () => {
    for (const text of [
      "slug,destination, SLUG \na,https://example.com/a,b\n",
      "slug,destination,x,X\na,https://example.com/a,1,2\n",
    ]) {
      const e = await errorOf(run(text));
      expect(e).toMatchObject({ name: "LinksFileError", code: "duplicate_column", line: 1 });
      expect(e.message).toMatch(/^Columns (1 and 3|3 and 4) of the header have the same name/);
      await expect(detect(fromText(text))).rejects.toThrow(LinksFileError);
    }
    // Two columns with no name are not the same name.
    expect((await run("slug,destination,,\na,https://example.com/a,1,2\n")).links).toHaveLength(1);
  });

  it("stops when a needed column is missing, and says what the file needs", async () => {
    const cases: [string, string][] = [
      ["slug,title\na,b\n", "The header has no destination column."],
      ["destination\nhttps://example.com/\n", "The header has no slug column."],
      ["abc,https://example.com/abc\n", "The header has no slug column and no destination column."],
    ];
    for (const [text, start] of cases) {
      const e = await errorOf(run(text));
      expect(e).toMatchObject({ code: "missing_columns", line: 1 });
      expect(e.message).toBe(`${start} ${CSV_EXPECTED}`);
    }
    for (const text of ["", "﻿", "\r\n\r\n"]) {
      expect(await errorOf(run(text))).toMatchObject({ code: "no_header", line: null });
      await expect(detect(fromText(text))).rejects.toThrow(LinksFileError);
    }
  });
});

describe("the rows of a file", () => {
  it("plans every row of generic.csv, with its line and the reason", async () => {
    const dry = await dryRun(
      fromBytes(GENERIC),
      settings({
        timeZone: "America/Chicago",
        choices: { caseCollisions: { mixed: { keep: "Mixed", others: "rename" } } },
      }),
      ctx(),
    );
    expect(actions(dry)).toEqual([
      [2, "create", null, "launch"],
      // The slug, the URL, and the date are trimmed by the mapping.
      [3, "create", null, "spaced"],
      [4, "create", null, "nodate"],
      [5, "skip", "reserved", null],
      [6, "skip", "no_slug", null],
      [7, "skip", "invalid_destination", null],
      // Too few cells: no cell of the row is read, not even its slug.
      [8, "skip", "columns", null],
      [9, "skip", "duplicate", null],
      [10, "skip", "tags", null],
      [11, "create", null, "mixed"],
      [12, "rename", "case_collision", "mixed-1"],
      [13, "create", null, "timed"],
    ]);
    expect(dry.rows[6]?.key).toBe("");
    expect(dry.report.rows.items.map((r) => [r.line, r.reason])).toEqual([
      [5, "reserved"],
      [6, "no_slug"],
      [7, "invalid_destination"],
      [8, "columns"],
      [9, "duplicate"],
      [10, "tags"],
      [12, "case_collision"],
    ]);
    expect(dry.report.counts).toMatchObject({
      rows: 12,
      links: 12,
      create: 5,
      rename: 1,
      skip: 6,
      send: 6,
      tags: 3,
    });

    const launch = dry.links[0];
    expect(launch).toEqual({
      slug: "launch",
      // utm_* values move to the UTM fields.
      destination: "https://example.com/a",
      title: "Launch day",
      utm: {
        source: "news",
        medium: "email",
        campaign: null,
        term: null,
        content: null,
        extra: {},
      },
      // 2026-11-28 00:00 in Chicago.
      created_at: Date.UTC(2026, 10, 28, 6),
      imported_click_offset: 12,
      note: "first note",
      tags: ["news", "launch", "day-one"],
    });
    const spaced = dry.links[1];
    expect(spaced).toMatchObject({
      slug: "spaced",
      destination: "https://example.com/b",
      title: '=HYPERLINK("https://evil.example")',
      created_at: Date.UTC(2026, 10, 28, 9),
      imported_click_offset: null,
    });
    expect(dry.links[5]).toMatchObject({
      slug: "timed",
      // "  42  ": the number is trimmed. "  2026-11-28 10:00:00  ": read in Chicago.
      imported_click_offset: 42,
      created_at: Date.UTC(2026, 10, 28, 16),
    });
  });

  it("never reads a cell of a column that it does not map, such as an IP column", async () => {
    const dry = await dryRun(fromBytes(GENERIC), settings(), ctx());
    const { writer, batches } = recorder();
    // The collision blocks the import; decide it so that the batches are made too.
    const decided = await dryRun(
      fromBytes(GENERIC),
      settings({ choices: { caseCollisions: { mixed: { keep: "mixed", others: "skip" } } } }),
      ctx(),
    );
    await writeLinksImport(decided, writer);
    const everything = [
      JSON.stringify(dry),
      JSON.stringify(decided),
      JSON.stringify(batches),
      linksDryRunCsv(dry),
      JSON.stringify(await detect(fromBytes(GENERIC))),
    ].join("\n");
    for (const ip of GENERIC_IPS) expect(everything).not.toContain(ip);
    // The column name is listed, never its cells.
    expect(dry.report.columns.ignored).toEqual(["IP"]);
  });

  it("splits tags at commas and semicolons, and skips a row with tags that break the rules", async () => {
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`).join(";");
    const dry = await run(
      [
        "slug,destination,tags",
        'a,https://example.com/a,"One, two;THREE ; ;two,"',
        `b,https://example.com/b,"${tags(20)}"`,
        `c,https://example.com/c,"${tags(21)}"`,
        `d,https://example.com/d,${"x".repeat(41)}`,
        `e,https://example.com/e,"ok, not!ok"`,
        `f,https://example.com/f,${"y".repeat(40)}`,
        "g,https://example.com/g,",
      ].join("\n"),
    );
    expect(actions(dry).map((a) => a[2])).toEqual([null, null, "tags", "tags", "tags", null, null]);
    expect(dry.links.map((l) => [l.slug, l.tags])).toEqual([
      ["a", ["one", "two", "three"]],
      ["b", Array.from({ length: 20 }, (_, i) => `t${i}`)],
      ["f", ["y".repeat(40)]],
      ["g", undefined],
    ]);
    // A skipped row keeps its slug taken: a rename does not land on it.
    const kept = await run(
      `slug,destination,tags\nADMIN,https://example.com/r,\nadmin-1,https://example.com/x,"${tags(21)}"\n`,
      { choices: { reserved: "rename" } },
    );
    expect(actions(kept)).toEqual([
      [2, "rename", "reserved", "admin-2"],
      [3, "skip", "tags", null],
    ]);
  });

  it("gives each reason of the slug plan", async () => {
    const reservation = { nextId: 1000n, convert: 36 as const };
    const existing = new Map<string, ExistingLink>([
      ["match", own("https://example.com/match")],
      ["other", own("https://example.com/other-destination")],
      [
        "yourls",
        { ...own("https://example.com/yourls"), source: "yourls-import", importKind: null },
      ],
      ["bitly", own("https://example.com/bitly", { importKind: "bitly" })],
      [
        "admin-made",
        { ...own("https://example.com/admin-made"), source: "admin", importKind: null },
      ],
      ["gone", own("https://example.com/gone", { deleted: true })],
    ]);
    const file = [
      "slug,destination",
      "match,https://example.com/match",
      "other,https://example.com/other",
      "yourls,https://example.com/yourls",
      "bitly,https://example.com/bitly",
      "admin-made,https://example.com/admin-made",
      "gone,https://example.com/gone",
      `${numberToKeyword(46n, 36)},https://example.com/used`,
      "a b,https://example.com/space",
      ".,https://example.com/dot",
      `${"x".repeat(101)},https://example.com/long`,
      "Api,https://example.com/api",
      "ok,javascript:alert(1)",
      "ok,https://example.com/ok",
    ].join("\n");
    const dry = await run(file, {}, { existing, reservation });
    expect(actions(dry)).toEqual([
      [2, "match", null, "match"],
      [3, "keep", "other_link", "other"],
      // A link of YOURLS, of the other link-only kind, or of a person is never matched.
      [4, "keep", "other_link", "yourls"],
      [5, "keep", "other_link", "bitly"],
      [6, "keep", "other_link", "admin-made"],
      [7, "keep", "deleted", "gone"],
      [8, "skip", "yourls_reserved", null],
      [9, "skip", "invalid_slug", null],
      [10, "skip", "invalid_slug", null],
      [11, "skip", "invalid_slug", null],
      [12, "skip", "reserved", null],
      [13, "skip", "invalid_destination", null],
      [14, "skip", "duplicate", null],
    ]);
    const renamed = await run(
      file,
      { choices: { reserved: "rename", invalid: "rename" } },
      {
        existing,
        reservation,
      },
    );
    expect(actions(renamed).slice(7, 12)).toEqual([
      [9, "skip", "cannot_rename", null],
      [10, "rename", "invalid_slug", ".-1"],
      // A rename cannot fix more than 100 characters.
      [11, "skip", "cannot_rename", null],
      [12, "rename", "reserved", "api-1"],
      [13, "skip", "invalid_destination", null],
    ]);
    // Kept rows never go to the writer.
    expect(dry.links.map((l) => l.slug)).toEqual(["match"]);
  });

  it("never sends a reserved path as a slug, in any case (spec section 17)", async () => {
    const lines = ["slug,destination"];
    for (const segment of RESERVED_SEGMENTS) {
      for (const slug of [
        segment,
        segment.toUpperCase(),
        `${segment[0]?.toUpperCase()}${segment.slice(1)}`,
        segment.replace(/[a-z]/, (c) => c.toUpperCase()),
        ` ${segment} `,
      ]) {
        lines.push(`"${slug}",https://example.com/${encodeURIComponent(slug.trim())}`);
      }
    }
    const reserved = new Set<string>(RESERVED_SEGMENTS);
    for (const caseSensitive of [false, true]) {
      for (const choice of ["skip", "rename"] as const) {
        const collisions: CsvSettings["choices"] = { reserved: choice };
        const dry = await run(lines.join("\n"), { choices: collisions }, { caseSensitive });
        const { writer, batches } = recorder();
        if (dry.report.blockers.length === 0) await writeLinksImport(dry, writer);
        const sent = batches.flatMap((b) => b.links.map((l) => l.slug));
        for (const slug of [...sent, ...dry.links.map((l) => l.slug)]) {
          expect(reserved.has(slug.toLowerCase()), slug).toBe(false);
        }
        expect(dry.rows.every((r) => r.reason === "reserved" || r.reason === "duplicate")).toBe(
          true,
        );
        if (choice === "skip") expect(dry.links).toEqual([]);
        else expect(dry.links.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("click counts", () => {
  const existing = new Map<string, ExistingLink>([
    ["a", own("https://example.com/a", { offset: 5 })],
    ["b", own("https://example.com/b", { offset: 4 })],
    ["c", own("https://example.com/c", { offset: 7 })],
    ["z", own("https://example.com/z", { offset: 0 })],
  ]);
  const file = [
    "slug,destination,clicks",
    "a,https://example.com/a,10",
    "b,https://example.com/b,",
    "c,https://example.com/c,7",
    "z,https://example.com/z,0",
    "d,https://example.com/d,3",
    "e,https://example.com/e,abc",
    "f,https://example.com/f,-1",
    "g,https://example.com/g,1.5",
    "h,https://example.com/h,1000000000001",
    "i,https://example.com/i,1000000000000",
  ].join("\n");
  const offsets = (dry: LinksDryRun) => dry.links.map((l) => [l.slug, l.imported_click_offset]);

  it("reads a whole number from 0 to 10^12, and nothing else", () => {
    expect(["0", " 12 ", "1000000000000", "007"].map(readCount)).toEqual([0, 12, 1e12, 7]);
    for (const bad of ["", " ", "abc", "-1", "1.5", "1,000", "1e3", "1000000000001", "+3"]) {
      expect(readCount(bad), bad).toBeNull();
    }
  });

  it("import: the number of the file; an empty or bad cell is null (keep), never 0", async () => {
    const dry = await run(file, { clicks: "import" }, { existing });
    expect(offsets(dry)).toEqual([
      ["a", 10],
      ["b", null],
      ["c", 7],
      ["z", 0],
      ["d", 3],
      ["e", null],
      ["f", null],
      ["g", null],
      ["h", null],
      ["i", 1e12],
    ]);
    expect(dry.report.offsets.items).toEqual([{ line: 2, key: "a", slug: "a", old: 5, new: 10 }]);
    expect(dry.report.noClicks.items.map((c) => [c.line, c.text])).toEqual([
      [3, ""],
      [7, "abc"],
      [8, "-1"],
      [9, "1.5"],
      [10, "1000000000001"],
    ]);
    expect(dry.report.counts).toMatchObject({ noClicks: 5, offsetChanges: 1, match: 4 });
  });

  it("keep: no offset changes", async () => {
    const dry = await run(file, { clicks: "keep" }, { existing });
    expect(offsets(dry).every(([, o]) => o === null)).toBe(true);
    expect(dry.report.offsets).toEqual({ total: 0, items: [] });
  });

  it("reset: every link of the file goes to 0, and each one that changes is listed", async () => {
    const dry = await run(file, { clicks: "reset" }, { existing });
    expect(offsets(dry).every(([, o]) => o === 0)).toBe(true);
    expect(dry.report.offsets.items).toEqual([
      { line: 2, key: "a", slug: "a", old: 5, new: 0 },
      { line: 3, key: "b", slug: "b", old: 4, new: 0 },
      { line: 4, key: "c", slug: "c", old: 7, new: 0 },
    ]);
    // Rows: 6 new links, 3 changed offsets, the dates of the 4 matched links are not in the
    // file, 1 call, and finish.
    expect(dry.report.writes.rows).toBe(
      6 * ROWS.newLink + 3 * ROWS.changedOffset + ROWS.call + ROWS.event + ROWS.call + 1,
    );
  });

  it("reset: a link whose destination was changed in CLCK goes to 0 too, and nothing else of it (I6)", async () => {
    const at = Date.UTC(2026, 0, 2);
    const edited = new Map<string, ExistingLink>([
      // The owner changed the destination of `a` in CLCK after the import.
      ["a", own("https://edited.example/", { offset: 5, createdAt: at, tags: ["old"] })],
      ["b", own("https://example.com/b", { offset: 4, createdAt: at, tags: ["old"] })],
      // Another kind of link with another destination is kept, also with `reset`.
      ["c", { destination: "https://edited.example/", source: "admin", deleted: false, offset: 7 }],
    ]);
    const text = [
      "slug,destination,clicks,created_at,tags",
      "a,https://example.com/a,10,2026-02-01,new",
      "b,https://example.com/b,10,2026-02-01,new",
      "c,https://example.com/c,10,2026-02-01,new",
    ].join("\n");
    // Without `reset` the link is kept, and the import cannot change its count.
    const imported = await run(text, { clicks: "import", addTags: true }, { existing: edited });
    expect(actions(imported)).toEqual([
      [2, "keep", "other_link", "a"],
      [3, "match", null, "b"],
      [4, "keep", "other_link", "c"],
    ]);
    const dry = await run(text, { clicks: "reset", addTags: true }, { existing: edited });
    expect(actions(dry)).toEqual([
      [2, "match", "other_destination", "a"],
      [3, "match", null, "b"],
      [4, "keep", "other_link", "c"],
    ]);
    // The list of the reset dialog has both links of the run's own kind.
    expect(dry.report.offsets.items).toEqual([
      { line: 2, key: "a", slug: "a", old: 5, new: 0 },
      { line: 3, key: "b", slug: "b", old: 4, new: 0 },
    ]);
    // `a`: its offset only. `b`: its offset, its date, and one tag. Then the call and finish.
    expect(dry.report.writes.rows).toBe(
      2 * ROWS.changedOffset +
        ROWS.changedCreated +
        ROWS.tag +
        ROWS.call +
        ROWS.event +
        ROWS.call +
        1,
    );
    expect(dry.report.counts.tags).toBe(1);
    expect(dry.report.rows.items.find((r) => r.slug === "a")).toMatchObject({
      action: "match",
      reason: "other_destination",
    });
    expect(linksDryRunCsv(dry)).toContain(
      "The link has another destination in CLCK. Only its click count goes to 0.",
    );
  });

  it("rejects a click-count setting that is not one of the three", async () => {
    await expect(run(file, { clicks: "all" as unknown as CsvSettings["clicks"] })).rejects.toThrow(
      RangeError,
    );
  });
});

describe("dates", () => {
  it("reads ISO 8601, and gives null for an empty, bad, or later date", async () => {
    const dry = await run(
      [
        "slug,destination,created_at",
        "a,https://example.com/a,2026-11-28",
        "b,https://example.com/b,2026-11-28T10:00:00Z",
        "c,https://example.com/c,2026-11-28T10:00:00+01:00",
        "d,https://example.com/d, 2026-11-28 10:00:00 ",
        "e,https://example.com/e,",
        "f,https://example.com/f,28.11.2026",
        "g,https://example.com/g,11/28/2026",
        "h,https://example.com/h,2026-02-30",
        "i,https://example.com/i,2026-12-05",
        "j,https://example.com/j,1712345678",
      ].join("\n"),
      { timeZone: "Europe/Berlin" },
    );
    expect(dry.links.map((l) => [l.slug, l.created_at])).toEqual([
      ["a", Date.UTC(2026, 10, 27, 23)],
      ["b", Date.UTC(2026, 10, 28, 10)],
      ["c", Date.UTC(2026, 10, 28, 9)],
      ["d", Date.UTC(2026, 10, 28, 9)],
      ["e", null],
      ["f", null],
      ["g", null],
      ["h", null],
      // After tomorrow: not a date that CLCK stores.
      ["i", null],
      ["j", null],
    ]);
    expect(dry.report.noDate.items.map((d) => [d.line, d.text])).toEqual([
      [6, ""],
      [7, "28.11.2026"],
      [8, "11/28/2026"],
      [9, "2026-02-30"],
      [10, "2026-12-05"],
      [11, "1712345678"],
    ]);
    expect(dry.report.dates.samples.map((s) => [s.line, s.text, s.utc])).toEqual([
      [2, "2026-11-28", "2026-11-27T23:00:00.000Z"],
      [3, "2026-11-28T10:00:00Z", "2026-11-28T10:00:00.000Z"],
      [4, "2026-11-28T10:00:00+01:00", "2026-11-28T09:00:00.000Z"],
      [5, "2026-11-28 10:00:00", "2026-11-28T09:00:00.000Z"],
      [7, "28.11.2026", null],
    ]);
  });

  it("holds no time of the dry run's clock: two dry runs at two times give the same plan", async () => {
    const text = readFileSync(join(FIXTURES, "generic.csv"));
    const s = settings({
      choices: { caseCollisions: { mixed: { keep: "mixed", others: "skip" } } },
    });
    const at = (now: number) => dryRun(fromBytes(text), s, ctx({ now }));
    const one = await at(NOW);
    const two = await at(NOW + 3 * 86_400_000 + 12_345);
    expect(two.links).toEqual(one.links);
    expect(two.rows).toEqual(one.rows);
    const json = JSON.stringify(one.links);
    expect(json).not.toContain(String(NOW));
    expect(await fingerprint([text], fingerprintSettings(s, ctx({ now: NOW })))).toBe(
      await fingerprint([text], fingerprintSettings(s, ctx({ now: NOW + 99_999 }))),
    );
  });

  it("blocks the import when the time zone is not a time zone", async () => {
    const dry = await run("slug,destination\na,https://example.com/a\n", { timeZone: "CST" });
    expect(dry.report.blockers).toEqual(["time_zone"]);
    await expect(writeLinksImport(dry, recorder().writer)).rejects.toThrow(ImportBlockedError);
  });
});

describe("old addresses and case collisions (Q137)", () => {
  const file = [
    "slug,destination",
    "Promo,https://example.com/upper",
    "promo,https://example.com/lower",
    "PROMO,https://example.com/upper",
    "Sale,https://example.com/sale",
  ].join("\n");

  it("blocks until each group has a pick, and lists the old addresses that go elsewhere", async () => {
    const open = await run(file);
    expect(open.report.blockers).toEqual(["case_collisions"]);
    expect(open.report.collisions.items).toEqual([
      { slug: "promo", keywords: ["Promo", "promo", "PROMO"], keep: null, others: null },
    ]);

    const picked = await run(file, {
      choices: { caseCollisions: { promo: { keep: "Promo", others: "skip" } } },
    });
    expect(picked.report.blockers).toEqual([]);
    expect(actions(picked)).toEqual([
      [2, "create", null, "promo"],
      [3, "skip", "case_collision", null],
      [4, "skip", "case_collision", null],
      [5, "create", null, "sale"],
    ]);
    // `PROMO` had the same destination: its old address goes to the same page.
    expect(picked.report.otherAddresses.items).toEqual([
      {
        line: 3,
        key: "promo",
        slug: null,
        from: "https://example.com/lower",
        to: "https://example.com/upper",
      },
    ]);
    expect(picked.report.counts.otherAddresses).toBe(1);

    const renamed = await run(file, {
      choices: { caseCollisions: { promo: { keep: "promo", others: "rename" } } },
    });
    expect(renamed.report.otherAddresses.items.map((a) => [a.key, a.slug, a.from, a.to])).toEqual([
      ["Promo", "promo-1", "https://example.com/upper", "https://example.com/lower"],
      ["PROMO", "promo-2", "https://example.com/upper", "https://example.com/lower"],
    ]);
    const csv = linksDryRunCsv(renamed);
    expect(csv).toContain('"old_address",2,"Promo",,"promo-1"');
  });

  it("has no collisions on a case-sensitive domain", async () => {
    const dry = await run(file, {}, { caseSensitive: true });
    expect(dry.report.collisions.total).toBe(0);
    expect(dry.report.blockers).toEqual([]);
    expect(dry.links.map((l) => l.slug)).toEqual(["Promo", "promo", "PROMO", "Sale"]);
    expect(dry.report.otherAddresses.total).toBe(0);
  });

  it("lists a kept row whose address goes to another link of the domain", async () => {
    const existing = new Map([
      ["sale", { ...own("https://example.com/old-sale"), source: "admin" }],
    ]);
    const dry = await run(
      file,
      {
        choices: { caseCollisions: { promo: { keep: "Promo", others: "skip" } } },
      },
      { existing },
    );
    expect(dry.report.otherAddresses.items.at(-1)).toEqual({
      line: 5,
      key: "Sale",
      slug: null,
      from: "https://example.com/sale",
      to: "https://example.com/old-sale",
    });
  });
});

describe("the write estimate and Safe Browsing (Q149)", () => {
  it("counts the rows of new links, tags, changed offsets and dates, calls, and finish", async () => {
    const existing = new Map<string, ExistingLink>([
      [
        "m1",
        own("https://example.com/m1", {
          offset: 1,
          createdAt: Date.UTC(2026, 0, 1),
          tags: ["old"],
        }),
      ],
      ["m2", own("https://example.com/m2", { offset: 1, createdAt: Date.UTC(2026, 0, 2) })],
      [
        "m3",
        own("https://example.com/m3", {
          tags: Array.from({ length: 19 }, (_, i) => `x${i}`),
        }),
      ],
    ]);
    const file = [
      "slug,destination,tags,clicks,created_at",
      "n1,https://example.com/n1,a;b,,",
      "m1,https://example.com/m1,old;new,2,2026-01-01",
      "m2,https://example.com/m2,t,1,2026-03-01",
      "m3,https://example.com/m3,y;z,,",
    ].join("\n");
    const off = await run(file, {}, { existing });
    // n1: a new link with 2 tags. m1: offset. m2: date. Matched links get no tags.
    expect(off.report.writes.rows).toBe(
      ROWS.newLink +
        2 * ROWS.tag +
        ROWS.changedOffset +
        ROWS.changedCreated +
        2 * ROWS.call +
        ROWS.event +
        1,
    );
    expect(off.report.counts.tags).toBe(2);
    const on = await run(file, { addTags: true }, { existing });
    // m1 gets `new` (it has `old`), m2 its tag (its tags are not known: counted), m3 would go
    // over 20 and gets none.
    expect(on.report.counts.tags).toBe(2 + 1 + 1);
    expect(on.report.tagsOverLimit.items).toEqual([{ line: 5, key: "m3", slug: "m3", tags: 21 }]);
    expect(on.report.writes.daysOnFreePlan).toBe(1);
  });

  it("estimates the days of the daily checks run for the new links", async () => {
    expect(SAFETY_HASHES_PER_RUN_FREE).toBe(CHECKS_SAFETY_HASHES_FREE);
    const lines = ["slug,destination"];
    for (let i = 0; i < 30; i++) lines.push(`s${i},https://a${i}.example.com/p/q?x=${i}`);
    // A URL that two links share is checked one time.
    lines.push("dup,https://a0.example.com/p/q?x=0");
    const dry = await run(lines.join("\n"));
    const each = urlExpressions("https://a0.example.com/p/q?x=0").length;
    expect(dry.report.safety).toEqual({
      links: 31,
      hashes: 30 * each,
      hashesPerRun: SAFETY_HASHES_PER_RUN_FREE,
      days: Math.ceil(30 / Math.floor(SAFETY_HASHES_PER_RUN_FREE / each)),
    });
    const paid = await dryRun(fromText(lines.join("\n")), settings(), ctx(), {
      safetyHashesPerRun: 0,
    });
    expect(paid.report.safety.days).toBe(1);
    expect(safetyRuns([], 40)).toEqual({ links: 0, hashes: 0, runs: 0 });
  });

  it("uses the share of a checks run for the plan values of the install (I5)", async () => {
    expect(SAFETY_HASHES_PER_RUN_PAID).toBe(CHECKS_SAFETY_HASHES_PAID);
    // The same rule as the checks run: an install with a write budget has the Free values.
    for (const budget of [0, 1, 90_000]) {
      expect(safetyHashesPerRun(budget !== 0)).toBe(
        checksLimits({ d1WriteBudget: budget }).safety.full,
      );
    }
    // 12,000 new links, 8 hashes each: more than a thousand daily runs with the Free values,
    // one with the Paid values. Before, a Paid install showed the days of the Free values.
    const lines = ["slug,destination"];
    for (let i = 0; i < 12_000; i++) lines.push(`s${i},https://a${i}.example.com/p/q?x=${i}`);
    const input = fromText(lines.join("\n"));
    const free = await dryRun(input, settings(), ctx(), {
      safetyHashesPerRun: safetyHashesPerRun(true),
    });
    expect(free.report.safety).toMatchObject({ links: 12_000, hashes: 96_000, hashesPerRun: 40 });
    expect(free.report.safety.days).toBe(2_400);
    const paid = await dryRun(input, settings(), ctx(), {
      safetyHashesPerRun: safetyHashesPerRun(false),
    });
    expect(paid.report.safety).toEqual({
      links: 12_000,
      hashes: 96_000,
      hashesPerRun: 100_000,
      days: 1,
    });
    // The Paid share is a ceiling: a file with more hashes than one run takes needs two.
    const more = lines.concat(
      Array.from({ length: 1_000 }, (_, i) => `t${i},https://b${i}.example.com/p/q?x=${i}`),
    );
    const large = await dryRun(fromText(more.join("\n")), settings(), ctx(), {
      safetyHashesPerRun: safetyHashesPerRun(false),
    });
    expect(large.report.safety).toMatchObject({ hashes: 104_000, days: 2 });
  });
});

/** A made-up file of `rows` links, larger than one chunk of the browser for 12,000 rows. */
function bigFile(rows: number): Uint8Array {
  const lines = ["slug,destination,title,tags,created_at,clicks,note"];
  for (let i = 0; i < rows; i++) {
    lines.push(
      `s${i},https://example.com/p/${i}?utm_source=feed,"Title ${i}, ""quoted"" ${"é".repeat(20)}",a;b,2026-0${1 + (i % 9)}-1${i % 10},${i},"line one\r\nline two ${"✓".repeat(i % 7)}"`,
    );
  }
  return new TextEncoder().encode(`﻿${lines.join("\r\n")}\r\n`);
}

// A file of 12,000 rows, read several times, can take more than 5 seconds on a slow CI runner.
describe("the same file and settings give the same batches and fingerprint", {
  timeout: 30_000,
}, () => {
  it("with the chunks of the browser (1 MiB), of Node.js, and of any size", async () => {
    const bytes = bigFile(12_000);
    expect(bytes.length).toBeGreaterThan(1024 * 1024);
    const s = settings({ timeZone: "America/New_York" });
    const fp = fingerprintSettings(s, ctx());
    const results: string[] = [];
    const prints: string[] = [];
    for (const size of [bytes.length, 1024 * 1024, 65_536, 4_093]) {
      const dry = await dryRun(fromBytes(bytes, size), s, ctx());
      results.push(JSON.stringify(linkBatches(dry.links)));
      prints.push(await fingerprint(chunks(bytes, size), fp));
    }
    // Node.js: the chunks of a file stream, as the CLI reads the file.
    const path = join(FIXTURES, "generic.csv");
    const stream = () => createReadStream(path, { highWaterMark: 5 }) as AsyncIterable<Uint8Array>;
    const fromStream = await dryRun(() => decodeUtf8(stream()), settings(), ctx());
    const fromWhole = await dryRun(fromBytes(GENERIC), settings(), ctx());
    expect(JSON.stringify(fromStream.links)).toBe(JSON.stringify(fromWhole.links));
    expect(await fingerprint(stream(), fp)).toBe(await fingerprint([GENERIC], fp));

    expect(new Set(results).size).toBe(1);
    expect(new Set(prints).size).toBe(1);
    const dry = await dryRun(fromBytes(bytes), s, ctx());
    expect(dry.links).toHaveLength(12_000);
    expect(dry.links[11_999]).toMatchObject({ slug: "s11999", imported_click_offset: 11_999 });
    expect(linkBatches(dry.links).map((b) => b.length)).toEqual(Array(120).fill(100));
    // Another setting is another fingerprint.
    expect(
      await fingerprint([bytes], fingerprintSettings({ ...s, clicks: "keep" }, ctx())),
    ).not.toBe(prints[0]);
  });

  it("small chunks of every size give the same rows", async () => {
    const whole = await dryRun(fromBytes(GENERIC), settings(), ctx());
    for (const size of [1, 2, 3, 7, 64]) {
      const dry = await dryRun(fromBytes(GENERIC, size), settings(), ctx());
      expect(dry.rows, String(size)).toEqual(whole.rows);
    }
  });
});

describe("a second import of the same file", () => {
  it("plans only `match`, with no change", async () => {
    const file = [
      "slug,destination,tags,clicks,created_at",
      "a,https://example.com/a?utm_campaign=x,one;two,3,2026-11-01",
      "b,https://example.com/b,,,",
      "Admin,https://example.com/admin,,,",
    ].join("\n");
    const first = await run(file, { choices: { reserved: "rename" } });
    // The links of the first run, as the domain then has them.
    const existing = new Map<string, ExistingLink>(
      first.links.map((l) => [
        l.slug,
        own(l.destination, {
          offset: l.imported_click_offset ?? 0,
          createdAt: l.created_at ?? Date.UTC(2026, 11, 1),
          tags: l.tags ?? [],
        }),
      ]),
    );
    const second = await run(
      file,
      { choices: { reserved: "rename" }, addTags: true },
      { existing },
    );
    expect(second.rows.map((r) => r.action)).toEqual(["match", "match", "match"]);
    expect(second.report.offsets.total).toBe(0);
    expect(second.report.counts.tags).toBe(0);
    // Each call, and finish: no link, tag, offset, or date row.
    expect(second.report.writes.rows).toBe(ROWS.call + ROWS.event + ROWS.call + 1);
  });
});

// A file at the row limit takes about a second here, and can take more than 5 on a slow CI
// runner.
describe("hostile files", { timeout: 30_000 }, () => {
  it("stops at a broken quote and names the line", async () => {
    const bytes = readFileSync(join(FIXTURES, "broken-quote.csv"));
    expect(await errorOf(dryRun(fromBytes(bytes), settings(), ctx()))).toMatchObject({
      name: "CsvError",
      code: "text_after_quote",
      line: 3,
    });
    expect(await errorOf(run('slug,destination\na, "https://example.com/a"\n'))).toMatchObject({
      code: "space_before_quote",
      line: 2,
    });
    expect(await errorOf(run('slug,destination\na,"https://example.com/a\n'))).toMatchObject({
      code: "unclosed_quote",
      line: 2,
    });
  });

  it("reads a cell at the size limit, cuts a long title and note, and stops past it", async () => {
    const big = "x".repeat(CSV_LIMITS.cellChars);
    const dry = await run(`slug,destination,title,note\na,https://example.com/a,${big},${big}\n`);
    expect(dry.links[0]?.title).toHaveLength(200);
    expect(dry.links[0]?.note).toHaveLength(1000);
    expect(dry.report.counts).toMatchObject({ titlesShortened: 1, notesShortened: 1 });
    expect(
      await errorOf(run(`slug,destination,title\na,https://example.com/a,${big}x\n`)),
    ).toMatchObject({ code: "cell_too_long", line: 2 });
    // A huge slug is a cell like any other: it is not a slug.
    const long = await run(`slug,destination\n${big},https://example.com/a\n`);
    expect(actions(long)).toEqual([[2, "skip", "invalid_slug", null]]);
    expect(long.report.rows.items[0]?.key).toHaveLength(300);
  });

  it("removes a byte order mark, and reads CRLF, LF, and CR", async () => {
    const lines = ["slug,destination", "a,https://example.com/a", "b,https://example.com/b"];
    const want = [
      [2, "create", null, "a"],
      [3, "create", null, "b"],
    ];
    for (const eol of ["\r\n", "\n", "\r"]) {
      expect(actions(await run(`﻿${lines.join(eol)}${eol}`))).toEqual(want);
    }
  });

  it("refuses another separator, UTF-16, and bytes that are not UTF-8", async () => {
    const semicolon = readFileSync(join(FIXTURES, "semicolon.csv"));
    expect(await errorOf(dryRun(fromBytes(semicolon), settings(), ctx()))).toMatchObject({
      code: "separator",
    });
    const utf16 = Uint8Array.from([0xff, 0xfe, 0x73, 0x00]);
    expect(await errorOf(dryRun(fromBytes(utf16), settings(), ctx()))).toMatchObject({
      code: "utf16",
    });
    const latin1 = Uint8Array.from([...new TextEncoder().encode("slug,destination\nr"), 0xe9]);
    expect(await errorOf(dryRun(fromBytes(latin1), settings(), ctx()))).toMatchObject({
      code: "not_utf8",
      line: 2,
    });
  });

  it("reads mixed date forms as dates or null, never as a guess", async () => {
    const dry = await run(
      "slug,destination,created_at\na,https://example.com/a,2026-01-13\nb,https://example.com/b,13/01/2026\nc,https://example.com/c,01/13/2026\n",
    );
    expect(dry.links.map((l) => l.created_at)).toEqual([Date.UTC(2026, 0, 13), null, null]);
    expect(dry.report.counts.noDate).toBe(2);
  });

  it("takes a file at the row limit, and stops one row past it", async () => {
    const head = "slug,destination\n";
    const body = (n: number) => {
      const parts: string[] = [];
      for (let i = 0; i < n; i++) parts.push(`s${i},https://example.com/${i}\n`);
      return parts.join("");
    };
    const at = body(CSV_LIMITS.dataRows);
    const dry = await run(head + at);
    expect(dry.report.counts.rows).toBe(CSV_LIMITS.dataRows);
    expect(dry.links).toHaveLength(CSV_LIMITS.dataRows);
    expect(await errorOf(run(`${head + at}x,https://example.com/x\n`))).toMatchObject({
      code: "too_many_rows",
    });
  }, 60_000);
});

describe("the report", () => {
  it("writes the CSV with shared/csv.ts, so no text starts a formula", async () => {
    const dry = await run(
      [
        "slug,destination,title,note",
        'a,https://example.com/a,=1+1,"@SUM(A1)"',
        "b,https://example.com/b,+cmd,-2",
        "c,https://example.com/c?x==1,ok,ok",
      ].join("\n"),
    );
    const csv = linksDryRunCsv(dry);
    expect(csv).toContain(`"'=1+1"`);
    expect(csv).toContain(`"'+cmd"`);
    const records: string[][] = [];
    for await (const r of readCsv([csv])) records.push(r.cells);
    // One line for each row of the file, after the header.
    expect(records.filter((r) => r[0] === "row")).toHaveLength(3);
    for (const record of records) {
      for (const cell of record) expect(looksLikeFormula(cell), cell).toBe(false);
    }
    // The destination of a row is the URL of the file, with its UTM values.
    const launch = await run("slug,destination\nl,https://example.com/l?utm_source=x\n");
    expect(linksDryRunCsv(launch)).toContain('"https://example.com/l?utm_source=x"');
  });

  it("keeps only numbers in the run report", async () => {
    const dry = await dryRun(fromBytes(GENERIC), settings(), ctx());
    const stored = linksRunReport(dry.report);
    expect(Object.keys(stored.counts)).toEqual([...LINKS_RUN_REPORT_COUNTS]);
    const values = JSON.stringify(stored).match(/"[^"]*"/g) ?? [];
    const keys = new Set([
      ...LINKS_RUN_REPORT_COUNTS,
      "counts",
      "writes",
      "rows",
      "safety",
      "days",
    ]);
    for (const v of values) expect(keys.has(v.slice(1, -1)), v).toBe(true);
  });

  it("caps every list at 200, with the full count", async () => {
    const lines = ["slug,destination,clicks"];
    for (let i = 0; i < 250; i++) lines.push(`,https://example.com/${i},x`);
    const dry = await run(lines.join("\n"));
    expect(dry.report.rows.total).toBe(250);
    expect(dry.report.rows.items).toHaveLength(200);
  });
});

describe("import and sync", () => {
  it("sends batches of 100 links in the order of the file, and no totals", async () => {
    const lines = ["slug,destination"];
    for (let i = 0; i < 250; i++) lines.push(`s${i},https://example.com/${i}`);
    const text = lines.join("\n");
    for (const step of [csvImporter.import, csvImporter.sync]) {
      const { writer, batches, totals } = recorder();
      const summary = await step(fromText(text), settings(), ctx(), writer);
      expect(batches.map((b) => [b.index, b.start, b.links.length])).toEqual([
        [0, 0, 100],
        [1, 100, 100],
        [2, 200, 50],
      ]);
      expect(batches.flatMap((b) => b.links.map((l) => l.slug))).toEqual(
        Array.from({ length: 250 }, (_, i) => `s${i}`),
      );
      expect(summary).toEqual({
        links: { created: 250, matched: 0, kept: 0, refused: 0 },
        linkBatches: 3,
        linkBatchesSent: 3,
        totalsBatches: 0,
        totalsBatchesSent: 0,
        totalsRows: 0,
      });
      expect(totals()).toBe(0);
    }
  });

  it("does not send a batch again when every link of it is imported and the same (I1)", async () => {
    // 450 links with a count, a date, and tags. The first 200 are imported already.
    const lines = ["slug,destination,clicks,created_at,tags"];
    for (let i = 0; i < 450; i++) {
      lines.push(`s${i},https://example.com/${i},${i},2026-01-02T00:00:00Z,a;b`);
    }
    const text = lines.join("\n");
    const at = Date.UTC(2026, 0, 2);
    const done = (n: number, o: (i: number) => Partial<ExistingLink> = () => ({})) =>
      new Map(
        Array.from({ length: n }, (_, i): [string, ExistingLink] => [
          `s${i}`,
          own(`https://example.com/${i}`, { offset: i, createdAt: at, tags: ["a", "b"], ...o(i) }),
        ]),
      );
    const starts = async (
      existing: Map<string, ExistingLink>,
      extra: Partial<CsvSettings> = {},
    ) => {
      const { writer, batches } = recorder();
      const dry = await dryRun(fromText(text), settings({ addTags: true, ...extra }), {
        ...ctx(),
        existing,
      });
      const summary = await writeLinksImport(dry, writer);
      return { starts: batches.map((b) => b.start), summary, dry };
    };

    // A run that goes on: the two batches that it wrote are not sent.
    const resumed = await starts(done(200));
    expect(resumed.starts).toEqual([200, 300, 400]);
    expect(resumed.dry.unchanged?.filter(Boolean)).toHaveLength(200);
    expect(resumed.summary).toMatchObject({
      links: { created: 250, matched: 200, kept: 0, refused: 0 },
      linkBatches: 5,
      linkBatchesSent: 3,
    });
    // The numbers of the report do not change: every link is still planned.
    expect(resumed.dry.report.counts).toMatchObject({ send: 450, match: 200, create: 250 });

    // Every link is imported: only the last batch is sent (the progress of the run row).
    expect((await starts(done(450))).starts).toEqual([400]);

    // One link of a batch with another offset, another date, or a missing tag: the batch is sent.
    expect((await starts(done(450, (i) => (i === 7 ? { offset: 1_000 } : {})))).starts).toEqual([
      0, 400,
    ]);
    expect(
      (await starts(done(450, (i) => (i === 107 ? { createdAt: at + 1 } : {})))).starts,
    ).toEqual([100, 400]);
    expect((await starts(done(450, (i) => (i === 207 ? { tags: ["a"] } : {})))).starts).toEqual([
      200, 400,
    ]);
    // A value that the reader of the links did not give is never "the same".
    const noOffset = done(450);
    noOffset.set("s307", {
      destination: "https://example.com/307",
      source: "csv-import",
      importKind: "csv",
      deleted: false,
      createdAt: at,
      tags: ["a", "b"],
    });
    expect((await starts(noOffset)).starts).toEqual([300, 400]);
    const noTags = done(450);
    noTags.set("s7", own("https://example.com/7", { offset: 7, createdAt: at }));
    expect((await starts(noTags)).starts).toEqual([0, 400]);
    // Without "Add tags to links that exist", the tags do not matter.
    expect((await starts(noTags, { addTags: false })).starts).toEqual([400]);
    // A link over the tag limit is sent, so the import can say that it keeps its tags.
    const over = done(450, (i) =>
      i === 7 ? { tags: Array.from({ length: 19 }, (_, t) => `t${t}`) } : {},
    );
    expect((await starts(over)).starts).toEqual([0, 400]);
    // A link that is not imported yet is in a batch that is sent.
    const missing = done(450);
    missing.delete("s107");
    expect((await starts(missing)).starts).toEqual([100, 400]);
    // A slug that is another link is kept and not sent: the 449 other links are the same.
    const other = done(450);
    other.set("s107", { destination: "https://example.com/107", source: "admin", deleted: false });
    const kept = await starts(other);
    expect(kept.starts).toEqual([400]);
    // 449 links in all: 400 in the batches that are not sent, and the 49 of the last batch
    // (this writer answers "created" for every link that it gets).
    expect(kept.summary.links).toEqual({ created: 49, matched: 400, kept: 0, refused: 0 });
    // "keep" sends null offsets: the offsets of the links do not matter.
    expect(
      (
        await starts(
          done(450, () => ({ offset: 99 })),
          { clicks: "keep" },
        )
      ).starts,
    ).toEqual([400]);
  });

  it("refuses a dry run with a blocker, and counts a result for another slug as refused", async () => {
    await expect(
      csvImporter.import(
        fromText("slug,destination\nA,https://e.com/1\na,https://e.com/2\n"),
        settings(),
        ctx(),
        recorder().writer,
      ),
    ).rejects.toThrow(ImportBlockedError);
    const dry = await run("slug,destination\na,https://example.com/a\n");
    const summary = await writeLinksImport(dry, {
      writeLinks: async () => [{ slug: "other", id: 1, status: "created" }],
      writeTotals: async () => {},
    });
    expect(summary.links.refused).toBe(1);
  });
});
