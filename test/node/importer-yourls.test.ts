import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import {
  BATCH_MAX_CHARS,
  LINKS_JSON_MAX,
  linkBatches,
  splitBatches,
  totalsBatches,
} from "../../shared/importers/batches";
import { emptyUtm } from "../../shared/importers/map";
import { type DumpEvent, readDump } from "../../shared/importers/mysqldump";
import {
  CLEAR_TABLES,
  clearEndStatement,
  clearLeftStatement,
  clearPlanStatement,
  clearRunsPlanStatement,
  clearStartStatements,
  clearStepStatements,
  domainByHostnameStatement,
  doneStatement,
  eventStatement,
  existingLinksStatement,
  finishDomainReadStatements,
  finishDomainStatements,
  finishLinksStatement,
  finishPlanStatement,
  firstKey,
  gateStatement,
  holderStatement,
  kindTarget,
  linkPlanStatement,
  linkStateStatement,
  linkWriteStatements,
  openRunStatement,
  pauseStatement,
  progressStatement,
  runStateStatement,
  type SqlStatement,
  startRunStatements,
  stopOtherRunsStatement,
  totalsPlanStatement,
  totalsWriteStatements,
  usageReadStatement,
  usageStatement,
} from "../../shared/importers/sql";
import {
  type ExistingLink,
  ImportBlockedError,
  type ImportContext,
  type ImportLink,
  type ImportWriter,
  type LinkBatch,
  type LinkWriteStatus,
  type TotalsBatch,
} from "../../shared/importers/types";
import {
  ClickAggregator,
  importedReferrerHost,
  topHosts,
} from "../../shared/importers/yourls/aggregate";
import { detect } from "../../shared/importers/yourls/detect";
import {
  DEFAULT_SETTINGS,
  dryRun,
  fingerprintSettings,
  writeImport,
  type YourlsSettings,
  yourlsImporter,
  yourlsTableSpecs,
} from "../../shared/importers/yourls/index";
import {
  isSequentialKeyword,
  keywordToNumber,
  numberToKeyword,
  parseNextId,
  reservedWithoutLink,
} from "../../shared/importers/yourls/keywords";
import { mapDestination, mapTitle } from "../../shared/importers/yourls/map";
import { mapActivePlugins, mapPlugin } from "../../shared/importers/yourls/plugins";
import { dryRunCsv } from "../../shared/importers/yourls/report";
import { checkLink } from "../../shared/link-rules";
import { RESERVED_SEGMENTS } from "../../shared/reserved";

const NOW = Date.UTC(2026, 11, 1);
const BASIC = readFileSync(join("test", "fixtures", "yourls", "basic.sql"), "utf8");

/** Every IP address in a column of basic.sql that holds one, and in the options. */
const BASIC_IP_COLUMNS = [
  "192.0.2.10",
  "2001:db8::1",
  "198.51.100.23",
  "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
  "203.0.113.5",
  "::ffff:192.0.2.77",
  "203.0.113.250",
  "198.51.100.99",
  "2001:db8:abcd:12::5",
  "192.0.2.11",
  "192.0.2.12",
  "2001:db8::ff",
  "198.51.100.7",
  "192.0.2.150",
  "2001:db8::150",
  "192.0.2.1",
  "2001:db8::2",
  "203.0.113.77",
  "198.51.100.1",
  "192.0.2.33",
  "192.0.2.34",
  "2001:db8:0:0:0:0:0:44",
  "192.0.2.100",
  "192.0.2.35",
  "2001:db8:1::77",
];
/** A referrer of basic.sql whose host is an IP address. It is not a referrer host. */
const BASIC_REFERRER_IP = "192.0.2.200";
/** Parts of the user agents of basic.sql. */
const BASIC_USER_AGENTS = [
  "Chrome/131",
  "Googlebot",
  "curl/8.5.0",
  "Firefox/133",
  "Mobile/15E148",
  "Pixel 8",
  "Mozilla",
];

type UrlRow = [
  keyword: string,
  url: string,
  title: string | null,
  timestamp: string,
  ip: string,
  clicks: number,
];
type LogRow = [
  time: string,
  keyword: string,
  referrer: string,
  userAgent: string,
  ip: string,
  country: string,
];

function sql(value: string | null): string {
  return value === null ? "NULL" : `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** A small dump made by hand, in the form that mysqldump writes. */
function makeDump(o: {
  timeZone?: string | null;
  prefix?: string;
  url?: UrlRow[];
  log?: LogRow[];
  options?: [string, string][];
}): string {
  const p = o.prefix ?? "yourls_";
  const out = ["-- A dump made by hand for the CLCK tests. No real data."];
  if (o.timeZone !== null) out.push(`/*!40103 SET TIME_ZONE='${o.timeZone ?? "+00:00"}' */;`);
  out.push(
    `CREATE TABLE \`${p}log\` (\`click_id\` int, \`click_time\` datetime, \`shorturl\` varchar(100), \`referrer\` varchar(200), \`user_agent\` varchar(255), \`ip_address\` varchar(41), \`country_code\` char(2));`,
  );
  if (o.log?.length) {
    out.push(
      `INSERT INTO \`${p}log\` VALUES ${o.log.map((r, i) => `(${i + 1},${r.map(sql).join(",")})`).join(",")};`,
    );
  }
  out.push(
    `CREATE TABLE \`${p}options\` (\`option_id\` int, \`option_name\` varchar(64), \`option_value\` longtext);`,
  );
  if (o.options?.length) {
    out.push(
      `INSERT INTO \`${p}options\` VALUES ${o.options.map(([n, v], i) => `(${i + 1},${sql(n)},${sql(v)})`).join(",")};`,
    );
  }
  out.push(
    `CREATE TABLE \`${p}url\` (\`keyword\` varchar(100), \`url\` text, \`title\` text, \`timestamp\` timestamp, \`ip\` varchar(41), \`clicks\` int);`,
  );
  if (o.url?.length) {
    out.push(
      `INSERT INTO \`${p}url\` VALUES ${o.url
        .map(([k, u, t, ts, ip, c]) => `(${sql(k)},${sql(u)},${sql(t)},${sql(ts)},${sql(ip)},${c})`)
        .join(",")};`,
    );
  }
  if (o.timeZone !== null) out.push("/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;");
  return `${out.join("\n")}\n`;
}

const input = (text: string) => () => [text];
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function settings(extra: Partial<YourlsSettings> = {}): YourlsSettings {
  return { ...DEFAULT_SETTINGS, mysqlTimeZone: "UTC", ...extra };
}

function context(extra: Partial<ImportContext> = {}): ImportContext {
  return { caseSensitive: false, now: NOW, ...extra };
}

/** A writer that records every batch. IDs start at 1. */
function fakeWriter(statusOf: (link: ImportLink) => LinkWriteStatus = () => "created") {
  const sent = { links: [] as LinkBatch[], totals: [] as TotalsBatch[] };
  let id = 1;
  const writer: ImportWriter = {
    async writeLinks(batch) {
      sent.links.push(structuredClone(batch));
      return batch.links.map((link) => {
        const status = statusOf(link);
        return {
          slug: link.slug,
          id: status === "refused" || status === "kept" ? null : id++,
          status,
        };
      });
    },
    async writeTotals(batch) {
      sent.totals.push(structuredClone(batch));
    },
  };
  return { writer, sent };
}

function planned(dry: Awaited<ReturnType<typeof dryRun>>, keyword: string) {
  const link = dry.links.find((l) => l.keyword === keyword);
  if (!link) throw new Error(`no link ${keyword}`);
  return link;
}

describe("YOURLS importer: detect", () => {
  it("finds the tables and the prefix", async () => {
    expect(await detect(input(BASIC))).toEqual({
      candidates: [{ prefix: "yourls_", url: true, log: true, options: true }],
      prefix: "yourls_",
    });
    expect((await yourlsImporter.detect(input(makeDump({ prefix: "yo_" })))).prefix).toBe("yo_");
    expect(await detect(input("CREATE TABLE `pages` (`id` int);"))).toEqual({
      candidates: [],
      prefix: null,
    });
  });
});

describe("YOURLS importer: privacy", () => {
  it("the fixture has every address that the test looks for", () => {
    for (const ip of [...BASIC_IP_COLUMNS, BASIC_REFERRER_IP]) expect(BASIC).toContain(ip);
  });

  it("the reader gives out no value of an IP column, also of a plugin option", async () => {
    const events: DumpEvent[] = [];
    await readDump([BASIC], {
      tables: yourlsTableSpecs("yourls_"),
      onEvent: (e) => events.push(e),
    });
    const text = JSON.stringify(events);
    expect(events.filter((e) => e.type === "row").length).toBeGreaterThan(20);
    for (const ip of BASIC_IP_COLUMNS) expect(text).not.toContain(ip);
    for (const e of events) {
      if (e.type === "row") expect(Object.keys(e.row)).not.toContain("ip");
      if (e.type === "row") expect(Object.keys(e.row)).not.toContain("ip_address");
    }
  });

  it("no report, CSV, link, or batch has an IP address or a user agent", async () => {
    for (const dims of ["basic", "all"] as const) {
      const s = settings({ dims, choices: { reserved: "rename", invalid: "rename" } });
      const dry = await dryRun(input(BASIC), s, context());
      const { writer, sent } = fakeWriter();
      await writeImport(dry, writer);
      expect(sent.totals.length).toBeGreaterThan(0);
      const outputs = [
        JSON.stringify(dry.report),
        dryRunCsv(dry.report, dry.links),
        JSON.stringify(dry.links),
        JSON.stringify(sent),
      ].join("\n");
      for (const ip of [...BASIC_IP_COLUMNS, BASIC_REFERRER_IP]) expect(outputs).not.toContain(ip);
      for (const ua of BASIC_USER_AGENTS) expect(outputs).not.toContain(ua);
      expect(outputs).not.toMatch(/\bip(_address)?\b/);
    }
  });

  it("a dump full of IPv4 and IPv6 addresses gives none of them out", async () => {
    const ips: string[] = [];
    for (let i = 0; i < 120; i++) {
      ips.push(
        `198.51.100.${i + 1}`,
        `2001:db8:${(i + 0x100).toString(16)}::${(i + 0xa0).toString(16)}`,
      );
    }
    const url: UrlRow[] = [];
    const log: LogRow[] = [];
    for (let i = 0; i < 60; i++) {
      url.push([
        `k${i}`,
        `https://site.example/${i}`,
        `Title ${i}`,
        "2026-01-01 10:00:00",
        ips[i] as string,
        3,
      ]);
    }
    ips.forEach((ip, i) => {
      log.push([
        "2026-01-02 10:00:00",
        `k${i % 60}`,
        "https://ref.example/",
        i % 7 === 0 ? "" : CHROME,
        ip,
        "US",
      ]);
    });
    const dump = makeDump({ url, log });
    for (const ip of ips) expect(dump).toContain(ip);
    const events: DumpEvent[] = [];
    await readDump([dump], { tables: yourlsTableSpecs("yourls_"), onEvent: (e) => events.push(e) });
    const dry = await dryRun(input(dump), settings({ dims: "all" }), context());
    const { writer, sent } = fakeWriter();
    await writeImport(dry, writer);
    const outputs = [
      JSON.stringify(events),
      JSON.stringify(dry.report),
      dryRunCsv(dry.report, dry.links),
      JSON.stringify(dry.links),
      JSON.stringify(sent),
    ].join("\n");
    for (const ip of ips) expect(outputs).not.toContain(ip);
  });
});

describe("YOURLS importer: links", () => {
  it("plans the basic fixture", async () => {
    const dry = await dryRun(input(BASIC), settings(), context());
    expect(dry.report.blockers).toEqual([]);
    expect(dry.report.yourlsVersion).toBe("1.9.2");
    expect(dry.links.map((l) => [l.keyword, l.action, l.slug, l.reason])).toEqual([
      ["1", "create", "1", null],
      ["API", "skip", null, "reserved"],
      ["Promo", "create", "promo", null],
      ["admin", "skip", null, "reserved"],
      ["app", "skip", null, "invalid_destination"],
      ["bad key", "skip", null, "invalid_slug"],
      ["formula", "create", "formula", null],
      ["gh", "create", "gh", null],
      ["mail", "skip", null, "invalid_destination"],
      ["news", "create", "news", null],
    ]);
    // Counter 12 with 4 log rows that have a time (one has 0000-00-00): offset 8.
    expect(planned(dry, "gh")).toMatchObject({ counter: 12, logRows: 4, offset: 8 });
    // Counter 2 with 3 log rows: never below 0, and listed.
    expect(planned(dry, "news")).toMatchObject({ counter: 2, logRows: 3, offset: 0 });
    expect(dry.report.issues.counterMismatches.items).toEqual([
      { keyword: "news", counter: 2, logRows: 3 },
    ]);
    expect(dry.report.issues.orphanKeywords.items).toEqual([{ keyword: "gone", rows: 1 }]);
    expect(dry.report.issues.invalidDestinations.items.map((i) => [i.keyword, i.reason])).toEqual([
      ["app", "not_http"],
      ["mail", "not_http"],
    ]);
    expect(dry.report.counts).toMatchObject({
      links: 10,
      create: 5,
      skip: 5,
      logRows: 12,
      logRowsBadTime: 1,
      logRowsOrphan: 1,
    });
    expect(dry.report.sequential).toEqual({ convert: 36, nextId: "12", reservedWithoutLink: "11" });
    expect(dry.report.plugins.items.map((p) => [p.plugin, p.status])).toEqual([
      ["random-shorturls/plugin.php", "built_in"],
      ["hyphens-in-urls/plugin.php", "built_in"],
      ["my-own-thing/plugin.php", "not_mapped"],
    ]);
    expect(dry.report.writes.daysOnFreePlan).toBe(1);
  });

  it("moves utm_* values to the UTM fields only when the link stays the same", async () => {
    const dry = await dryRun(input(BASIC), settings(), context());
    expect(planned(dry, "news")).toMatchObject({
      destination: "https://news.example/post?id=7",
      utm: { source: "newsletter", medium: "email", campaign: null },
    });
    expect(planned(dry, "Promo")).toMatchObject({
      destination: "https://shop.example/?utm_source=Twitter",
      utm: { source: null },
    });
    const kept = (url: string) => mapDestination(url);
    expect(kept("https://e.example/?utm_campaign=b&utm_source=a")).toMatchObject({
      destination: "https://e.example/?utm_campaign=b&utm_source=a",
      utm: { source: null, campaign: null },
    });
    expect(kept("https://e.example/?utm_source=a&utm_source=b")).toMatchObject({
      utm: { source: null },
    });
    expect(kept("https://e.example/?utm_source=a+b")).toMatchObject({ utm: { source: null } });
    expect(kept("https://e.example/p?x=1&utm_source=a&utm_medium=b#f")).toMatchObject({
      destination: "https://e.example/p?x=1#f",
      utm: { source: "a", medium: "b" },
    });
    expect(kept("https://e.example/?utm_source=a")).toMatchObject({
      destination: "https://e.example/",
      utm: { source: "a" },
    });
    expect(kept("javascript:alert(1)")).toMatchObject({ ok: false, reason: "not_http" });
    expect(kept("   ")).toMatchObject({ ok: false, reason: "empty" });
    expect(kept("not a url")).toMatchObject({ ok: false, reason: "not_url" });
    expect(kept(`https://e.example/${"a".repeat(2100)}`)).toMatchObject({
      ok: false,
      reason: "too_long",
    });
  });

  it("cuts a long title to 200 characters", () => {
    expect(mapTitle("x".repeat(250))).toEqual({ title: "x".repeat(200), shortened: true });
    expect(mapTitle("  ")).toEqual({ title: null, shortened: false });
  });

  it("refuses every reserved path as a slug, in any case, and can rename it (spec section 17)", async () => {
    const url: UrlRow[] = [];
    for (const segment of RESERVED_SEGMENTS) {
      for (const keyword of [segment, segment.toUpperCase()]) {
        url.push([keyword, "https://site.example/", null, "2026-01-01 00:00:00", "192.0.2.1", 0]);
      }
    }
    for (const caseSensitive of [false, true]) {
      const dump = makeDump({ url });
      const skip = await dryRun(input(dump), settings({ convert: 62 }), context({ caseSensitive }));
      expect(skip.links.every((l) => l.action === "skip" && l.reason === "reserved")).toBe(true);
      const rename = await dryRun(
        input(dump),
        settings({ convert: 62, choices: { reserved: "rename" } }),
        context({ caseSensitive }),
      );
      for (const link of rename.links) {
        expect(link.action).toBe("rename");
        expect(link.slug).toBe(
          caseSensitive
            ? `${link.keyword}-1`
            : `${link.keyword.toLowerCase()}-${link.keyword === link.keyword.toLowerCase() ? 1 : 2}`,
        );
        expect(
          checkLink(
            { slug: link.slug as string, destination: "https://site.example/" },
            caseSensitive,
          ).ok,
        ).toBe(true);
      }
      const { writer, sent } = fakeWriter();
      await writeImport(rename, writer);
      const slugs = sent.links.flatMap((b) => b.links.map((l) => l.slug.toLowerCase()));
      for (const segment of RESERVED_SEGMENTS) expect(slugs).not.toContain(segment);
    }
  });

  it("checks a renamed slug against the dump, other renames, and the slugs that exist", async () => {
    const url: UrlRow[] = [
      ["admin", "https://a.example/", null, "2026-01-01 00:00:00", "192.0.2.1", 0],
      ["admin-1", "https://b.example/", null, "2026-01-01 00:00:00", "192.0.2.2", 0],
      ["Admin", "https://c.example/", null, "2026-01-01 00:00:00", "192.0.2.3", 0],
    ];
    const dump = makeDump({ url });
    const s = settings({ convert: 62, choices: { reserved: "rename" } });
    const dry = await dryRun(input(dump), s, context());
    expect(dry.links.map((l) => [l.keyword, l.slug])).toEqual([
      ["admin", "admin-2"],
      ["admin-1", "admin-1"],
      ["Admin", "admin-3"],
    ]);
    const existing = new Map([
      ["admin-2", { destination: "https://x.example/", source: "admin", deleted: false }],
      ["admin-4", { destination: "https://y.example/", source: "admin", deleted: true }],
    ]);
    const withDb = await dryRun(input(dump), s, context({ existing }));
    expect(withDb.links.map((l) => l.slug)).toEqual(["admin-3", "admin-1", "admin-5"]);
  });

  it("blocks case collisions with 36 and 62 until the owner chooses", async () => {
    for (const convert of [36, 62] as const) {
      const url: UrlRow[] = [
        ["foo", "https://a.example/", null, "2026-01-01 00:00:00", "192.0.2.1", 0],
        ["Foo", "https://b.example/", null, "2026-01-01 00:00:00", "192.0.2.2", 0],
        ["foo-1", "https://c.example/", null, "2026-01-01 00:00:00", "192.0.2.3", 0],
        ["FOO", "https://d.example/", null, "2026-01-01 00:00:00", "192.0.2.4", 0],
      ];
      const log: LogRow[] = [
        ["2026-01-02 10:00:00", "foo", "direct", CHROME, "192.0.2.9", "US"],
        ["2026-01-02 10:00:00", "Foo", "direct", CHROME, "192.0.2.9", "US"],
        ["2026-01-02 11:00:00", "Foo", "direct", CHROME, "192.0.2.9", "US"],
      ];
      const dump = makeDump({ url, log });
      const blocked = await dryRun(input(dump), settings({ convert }), context());
      expect(blocked.report.blockers).toEqual(["case_collisions"]);
      expect(blocked.report.issues.caseCollisions.items).toEqual([
        { slug: "foo", keywords: ["foo", "Foo", "FOO"], keep: null, others: null },
      ]);
      await expect(writeImport(blocked, fakeWriter().writer)).rejects.toBeInstanceOf(
        ImportBlockedError,
      );

      // A choice that names a keyword of another group does not count.
      const wrong = await dryRun(
        input(dump),
        settings({
          convert,
          choices: { caseCollisions: { foo: { keep: "bar", others: "skip" } } },
        }),
        context(),
      );
      expect(wrong.report.blockers).toEqual(["case_collisions"]);

      const chosen = await dryRun(
        input(dump),
        settings({
          convert,
          choices: { caseCollisions: { foo: { keep: "Foo", others: "rename" } } },
        }),
        context(),
      );
      expect(chosen.report.blockers).toEqual([]);
      expect(chosen.links.map((l) => [l.keyword, l.action, l.slug])).toEqual([
        ["foo", "rename", "foo-2"],
        ["Foo", "create", "foo"],
        ["foo-1", "create", "foo-1"],
        ["FOO", "rename", "foo-3"],
      ]);
      // Two keywords never become one link: each keeps its own clicks.
      expect(planned(chosen, "Foo").logRows).toBe(2);
      expect(planned(chosen, "foo").logRows).toBe(1);

      const skipped = await dryRun(
        input(dump),
        settings({
          convert,
          choices: { caseCollisions: { foo: { keep: "foo", others: "skip" } } },
        }),
        context(),
      );
      expect(skipped.links.map((l) => [l.keyword, l.action])).toEqual([
        ["foo", "create"],
        ["Foo", "skip"],
        ["foo-1", "create"],
        ["FOO", "skip"],
      ]);

      // On a case-sensitive domain, every keyword keeps its slug.
      const cs = await dryRun(input(dump), settings({ convert }), context({ caseSensitive: true }));
      expect(cs.report.blockers).toEqual([]);
      expect(cs.links.map((l) => l.slug)).toEqual(["foo", "Foo", "foo-1", "FOO"]);
    }
  });

  it("keeps a CLCK link with another destination, and matches an earlier import", async () => {
    const existing = new Map([
      ["gh", { destination: "https://elsewhere.example/", source: "admin", deleted: false }],
      [
        "news",
        { destination: "https://news.example/post?id=7", source: "yourls-import", deleted: false },
      ],
      [
        "formula",
        { destination: "https://sheet.example/", source: "yourls-import", deleted: true },
      ],
    ]);
    const dry = await dryRun(input(BASIC), settings(), context({ existing }));
    expect(planned(dry, "gh")).toMatchObject({ action: "keep", reason: "other_link" });
    expect(planned(dry, "news")).toMatchObject({ action: "match", slug: "news" });
    expect(planned(dry, "formula")).toMatchObject({ action: "keep", reason: "deleted" });
    expect(dry.report.issues.existing.items).toEqual([
      { keyword: "formula", slug: "formula", reason: "deleted" },
      { keyword: "gh", slug: "gh", reason: "other_link" },
    ]);
  });

  it("makes a CSV report that a spreadsheet shows as text", async () => {
    const dry = await dryRun(input(BASIC), settings(), context());
    const csv = dryRunCsv(dry.report, dry.links);
    expect(csv).toContain(`"'=1+1"`);
    expect(csv).not.toMatch(/(^|,)"=1\+1"/m);
    expect(csv.split("\r\n")[0]).toBe(
      "section,keyword,slug,action,reason,destination,title,timestamp_dump,timestamp_read,created_at_utc,counter,log_rows,offset"
        .split(",")
        .map((h) => `"${h}"`)
        .join(","),
    );
    expect(csv).toContain(`"GitHub, ""the"" place"`);
  });

  it("stops at the limit of links and blocks the import", async () => {
    const dry = await dryRun(input(BASIC), settings(), context(), { maxLinks: 3 });
    expect(dry.links).toHaveLength(3);
    expect(dry.report.blockers).toContain("dump_incomplete");
    expect(dry.report.problems.items.map((p) => p.code)).toContain("too_many_links");
  });

  it("blocks a dump without a url table, and a dump that is cut off", async () => {
    const none = await dryRun(input("CREATE TABLE `pages` (`id` int);"), settings(), context());
    expect(none.report.blockers).toContain("no_url_table");
    const cut = await dryRun(
      input(BASIC.slice(0, BASIC.indexOf("'news'") + 3)),
      settings(),
      context(),
    );
    expect(cut.report.blockers).toContain("dump_incomplete");
    expect(cut.report.problems.items.map((p) => p.code)).toEqual(["unexpected_end"]);
  });

  it("blocks a dump that is cut off right after a row, and a dump with two databases", async () => {
    const whole = makeDump({
      url: [["aaa", "https://a.example/", "A", "2024-01-01 00:00:00", "192.0.2.1", 1]],
    });
    const cut = await dryRun(
      input(whole.slice(0, whole.lastIndexOf(";\n/*!40103"))),
      settings(),
      context(),
    );
    expect(cut.links).toHaveLength(1);
    expect(cut.report.blockers).toEqual(["dump_incomplete"]);
    expect(cut.report.problems.items.map((p) => p.code)).toEqual(["unexpected_end"]);

    const two = await dryRun(
      input(`USE \`one\`;\n${whole}USE \`two\`;\n${whole}`),
      settings(),
      context(),
    );
    expect(two.report.blockers).toEqual(["two_databases"]);
    expect(two.report.problems.items.map((p) => p.code)).toContain("two_databases");
    // The rows of the second database are not read into the first.
    expect(two.links).toHaveLength(1);
    await expect(writeImport(two, fakeWriter().writer)).rejects.toBeInstanceOf(ImportBlockedError);
  });

  it("reads the time zone of a MariaDB dump with the sandbox line", async () => {
    const dump = `/*!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n${makeDump({
      url: [["aaa", "https://a.example/", "A", "2024-01-01 18:00:00", "192.0.2.1", 1]],
    })}`;
    const dry = await dryRun(
      input(dump),
      settings({ mysqlTimeZone: "America/Chicago" }),
      context(),
    );
    expect(dry.report.time.dumpTimeZone).toBe("+00:00");
    expect(dry.report.blockers).toEqual([]);
    expect(new Date(planned(dry, "aaa").createdAt).toISOString()).toBe("2024-01-01T12:00:00.000Z");
  });

  it("keeps the first 200 problems and counts the others", async () => {
    const broken = Array.from(
      { length: 300 },
      (_, i) => `INSERT INTO \`yourls_url\` VALUES (${i} x);`,
    );
    const dump = `${makeDump({ url: [["k", "https://site.example/", null, "2026-01-01 00:00:00", "192.0.2.1", 0]] })}${broken.join("\n")}\n`;
    const dry = await dryRun(input(dump), settings(), context());
    expect(dry.report.problems.total).toBe(300);
    expect(dry.report.problems.items).toHaveLength(200);
    expect(dry.report.blockers).toEqual([]);
    expect(dry.links.map((l) => l.keyword)).toEqual(["k"]);
  });

  it("checks its settings", async () => {
    await expect(dryRun(input(BASIC), settings({ prefix: "x'; DROP" }), context())).rejects.toThrow(
      RangeError,
    );
    await expect(dryRun(input(BASIC), settings({ convert: 64 as 62 }), context())).rejects.toThrow(
      RangeError,
    );
  });
});

describe("YOURLS importer: time zones (Q67)", () => {
  const url = (timestamp: string): UrlRow => [
    "k",
    "https://site.example/",
    null,
    timestamp,
    "192.0.2.1",
    0,
  ];
  const click = (time: string): LogRow => [time, "k", "direct", CHROME, "192.0.2.2", "US"];

  it("keeps a click at 23:30 on the same UTC day with the defaults", async () => {
    const dump = makeDump({
      url: [url("2026-01-01 00:00:00")],
      log: [click("2026-03-07 23:30:00")],
    });
    const dry = await dryRun(input(dump), settings(), context());
    expect(dry.report.time.samples.log).toEqual([
      {
        keyword: "k",
        dump: "2026-03-07 23:30:00",
        read: "2026-03-07 23:30:00",
        utc: "2026-03-07T23:30:00.000Z",
      },
    ]);
    expect(dry.totals.days("k")).toEqual([dayOf(Date.UTC(2026, 2, 7))]);
  });

  it("moves a click at 23:30 in the PHP zone America/Chicago to the next UTC day, on both sides of a clock change", async () => {
    const dump = makeDump({
      url: [url("2026-01-01 00:00:00")],
      log: [
        click("2026-03-07 23:30:00"),
        click("2026-03-09 23:30:00"),
        click("2026-10-31 23:30:00"),
        click("2026-11-02 23:30:00"),
      ],
    });
    const dry = await dryRun(input(dump), settings({ phpTimeZone: "America/Chicago" }), context());
    expect(dry.report.time.samples.log.map((s) => s.utc)).toEqual([
      "2026-03-08T05:30:00.000Z",
      "2026-03-10T04:30:00.000Z",
      "2026-11-01T04:30:00.000Z",
      "2026-11-03T05:30:00.000Z",
    ]);
    expect(dry.totals.days("k")).toEqual(
      [
        Date.UTC(2026, 2, 8),
        Date.UTC(2026, 2, 10),
        Date.UTC(2026, 10, 1),
        Date.UTC(2026, 10, 3),
      ].map(dayOf),
    );
  });

  it("turns a timestamp of a dump with SET TIME_ZONE back into the MySQL time zone", async () => {
    const rows = [url("2026-01-15 18:00:00")];
    const summer: UrlRow = [
      "s",
      "https://site.example/",
      null,
      "2026-07-15 18:00:00",
      "192.0.2.3",
      0,
    ];
    const withLine = makeDump({ url: [...rows, summer] });
    const dry = await dryRun(
      input(withLine),
      settings({ mysqlTimeZone: "America/Chicago" }),
      context(),
    );
    expect(dry.report.time.dumpTimeZone).toBe("+00:00");
    expect(new Date(planned(dry, "k").createdAt).toISOString()).toBe("2026-01-15T12:00:00.000Z");
    expect(new Date(planned(dry, "s").createdAt).toISOString()).toBe("2026-07-15T13:00:00.000Z");
    expect(dry.report.time.samples.url[0]).toEqual({
      keyword: "k",
      dump: "2026-01-15 18:00:00",
      read: "2026-01-15 12:00:00",
      utc: "2026-01-15T12:00:00.000Z",
    });

    // The same dump without the line keeps the value.
    const without = makeDump({ url: rows, timeZone: null });
    const plain = await dryRun(
      input(without),
      settings({ mysqlTimeZone: "America/Chicago" }),
      context(),
    );
    expect(new Date(planned(plain, "k").createdAt).toISOString()).toBe("2026-01-15T18:00:00.000Z");
    expect(plain.report.time.needsMysqlTimeZone).toBe(false);
  });

  it("asks for the MySQL time zone when the dump needs it", async () => {
    const dump = makeDump({ url: [url("2026-01-15 18:00:00")] });
    const dry = await dryRun(input(dump), settings({ mysqlTimeZone: null }), context());
    expect(dry.report.blockers).toEqual(["mysql_time_zone"]);
    expect(dry.report.time.needsMysqlTimeZone).toBe(true);
    await expect(writeImport(dry, fakeWriter().writer)).rejects.toThrow(ImportBlockedError);
    // Without SET TIME_ZONE, the MySQL zone is not needed.
    const plain = await dryRun(
      input(makeDump({ url: [url("2026-01-15 18:00:00")], timeZone: null })),
      settings({ mysqlTimeZone: null }),
      context(),
    );
    expect(plain.report.blockers).toEqual([]);
    // A zone that is not a zone.
    const bad = await dryRun(
      input(dump),
      settings({ mysqlTimeZone: "CST", phpTimeZone: "Nowhere/Land" }),
      context(),
    );
    expect(bad.report.blockers).toEqual(["php_time_zone", "mysql_time_zone"]);
  });

  it("counts links newer than their first click, and times at a clock change", async () => {
    // Created at 20:00 UTC in the dump, first click at 19:00 UTC. With MySQL on UTC the
    // link is newer than its click. With Chicago it is not.
    const dump = makeDump({
      url: [
        url("2026-01-15 20:00:00"),
        ["dst", "https://site.example/", null, "2026-11-01 06:30:00", "192.0.2.4", 0],
      ],
      log: [click("2026-01-15 19:00:00")],
    });
    const wrong = await dryRun(input(dump), settings({ mysqlTimeZone: "UTC" }), context());
    expect(wrong.report.time.linksNewerThanFirstClick).toBe(1);
    const right = await dryRun(
      input(dump),
      settings({ mysqlTimeZone: "America/Chicago" }),
      context(),
    );
    expect(right.report.time.linksNewerThanFirstClick).toBe(0);
    // 06:30 UTC is 01:30 in Chicago on the day the clock goes back: the repeated hour.
    expect(right.report.time.atClockChange.timestamp).toBe(1);
    expect(wrong.report.time.atClockChange.timestamp).toBe(0);

    const php = await dryRun(
      input(
        makeDump({
          url: [url("2026-01-01 00:00:00")],
          log: [click("2026-11-01 01:30:00"), click("2026-03-08 02:30:00")],
        }),
      ),
      settings({ phpTimeZone: "America/Chicago" }),
      context(),
    );
    expect(php.report.time.atClockChange.clickTime).toBe(2);
  });

  it("takes the first click, or the time of the run, for a link without a time", async () => {
    const dump = makeDump({
      url: [
        url("0000-00-00 00:00:00"),
        ["n", "https://site.example/", null, "bad", "192.0.2.5", 0],
      ],
      log: [click("2026-02-02 02:02:02")],
    });
    const dry = await dryRun(input(dump), settings(), context());
    expect(planned(dry, "k").createdAt).toBe(Date.UTC(2026, 1, 2, 2, 2, 2));
    expect(planned(dry, "n").createdAt).toBe(NOW);
    expect(dry.report.time.invalid.timestamp).toBe(2);
  });

  it("is part of the fingerprint when it changes a click total: the PHP zone, not the MySQL zone", () => {
    const of = (extra: Partial<YourlsSettings>) =>
      JSON.stringify(fingerprintSettings(settings(extra), context()));
    // The PHP time zone moves clicks to other days: another import.
    expect(of({ phpTimeZone: "UTC" })).not.toBe(of({ phpTimeZone: "America/Chicago" }));
    // The MySQL time zone only sets the dates of the links. The same import, so a second
    // run with the right zone needs no removal of the imported clicks.
    expect(of({ mysqlTimeZone: "UTC" })).toBe(of({ mysqlTimeZone: "America/Chicago" }));
    expect(of({ mysqlTimeZone: "UTC" })).toBe(of({ mysqlTimeZone: null }));
  });

  it("reads a time before 1970 or after tomorrow as a time that cannot be read", async () => {
    const tomorrow = new Date(NOW + 86_400_000).toISOString().slice(0, 19).replace("T", " ");
    const later = new Date(NOW + 86_400_000 + 1000).toISOString().slice(0, 19).replace("T", " ");
    const dump = makeDump({
      timeZone: null,
      url: [
        ["future", "https://a.example/", "A", "2031-01-01 00:00:00", "192.0.2.1", 7],
        ["old", "https://b.example/", "B", "2020-01-01 00:00:00", "192.0.2.2", 5],
        ["edge", "https://c.example/", "C", tomorrow, "192.0.2.3", 0],
        ["noclicks", "https://d.example/", "D", "1969-12-31 23:59:59", "192.0.2.4", 0],
      ],
      log: [
        ["2031-05-05 10:00:00", "old", "direct", CHROME, "192.0.2.1", "US"],
        ["1969-05-05 10:00:00", "old", "direct", CHROME, "192.0.2.1", "US"],
        [later, "old", "direct", CHROME, "192.0.2.1", "US"],
        ["2021-03-03 10:00:00", "old", "direct", CHROME, "192.0.2.1", "US"],
        ["2022-02-02 10:00:00", "future", "direct", CHROME, "192.0.2.1", "US"],
        [tomorrow, "future", "direct", CHROME, "192.0.2.1", "US"],
      ],
    });
    const dry = await dryRun(input(dump), settings({ mysqlTimeZone: null }), context());
    // Nothing blocks the import, and the report counts the times.
    expect(dry.report.blockers).toEqual([]);
    expect(dry.report.time.invalid).toEqual({ timestamp: 2, clickTime: 3 });
    expect(dry.report.counts.logRowsBadTime).toBe(3);
    expect(dry.report.counts.logRowsImported).toBe(3);
    // A link with such a date gets its first click, or the time of the run.
    expect(planned(dry, "future").createdAt).toBe(Date.UTC(2022, 1, 2, 10));
    expect(planned(dry, "future").timestampRead).toBeNull();
    expect(planned(dry, "noclicks").createdAt).toBe(NOW);
    expect(planned(dry, "edge").createdAt).toBe(NOW + 86_400_000);
    // A click with such a time is not a click total. It stays in the counter remainder.
    expect(planned(dry, "old")).toMatchObject({ logRows: 1, offset: 4 });
    expect(dry.report.span).toMatchObject({ first: "2021-03-03" });
    // Every value that is sent is in the range that the write step takes.
    const { writer, sent } = fakeWriter();
    await writeImport(dry, writer);
    const maxDay = dayOf(NOW) + 1;
    for (const l of sent.links.flatMap((b) => b.links)) {
      expect(l.created_at).toBeGreaterThanOrEqual(0);
      expect(l.created_at).toBeLessThanOrEqual(NOW + 86_400_000);
    }
    const days = sent.totals.flatMap((b) => [...b.days, ...b.dims]).map((r) => r.day);
    expect(days.length).toBeGreaterThan(0);
    for (const day of days) {
      expect(day).toBeGreaterThanOrEqual(0);
      expect(day).toBeLessThanOrEqual(maxDay);
    }
  });
});

describe("YOURLS importer: click totals (Q40, Q69)", () => {
  it("counts bots apart, makes referrer hosts, and keeps 20 hosts and (other)", async () => {
    const log: LogRow[] = [];
    for (let h = 0; h < 25; h++) {
      for (let n = 0; n <= h; n++)
        log.push([
          "2026-01-02 10:00:00",
          "k",
          `https://h${String(h).padStart(2, "0")}.example/p`,
          CHROME,
          "192.0.2.1",
          "us",
        ]);
    }
    log.push(["2026-01-02 11:00:00", "k", "direct", CHROME, "192.0.2.1", "DE"]);
    log.push(["2026-01-02 11:00:00", "k", "", CHROME, "192.0.2.1", "??"]);
    log.push(["2026-01-02 11:00:00", "k", "http://192.0.2.200/", CHROME, "192.0.2.1", ""]);
    log.push([
      "2026-01-02 12:00:00",
      "k",
      "https://bot.example/",
      "Googlebot/2.1 (+http://www.google.com/bot.html)",
      "192.0.2.1",
      "US",
    ]);
    log.push(["2026-01-02 12:00:00", "k", "https://bot.example/", "", "192.0.2.1", "US"]);
    const dump = makeDump({
      url: [["k", "https://site.example/", null, "2026-01-01 00:00:00", "192.0.2.1", 1000]],
      log,
    });
    const dry = await dryRun(input(dump), settings(), context());
    const totals = dry.totals.totals("k", 7);
    const clicks = 25 * 13 + 3;
    expect(totals.days).toEqual([
      { link: 7, day: dayOf(Date.UTC(2026, 0, 2)), imported: clicks, imported_bots: 2 },
    ]);
    const hosts = totals.dims.filter((d) => d.dim === "referrer_host");
    expect(hosts).toHaveLength(22);
    expect(hosts.slice(0, 3).map((h) => [h.value, h.imported])).toEqual([
      ["h24.example", 25],
      ["h23.example", 24],
      ["h22.example", 23],
    ]);
    // The 5 smallest hosts (1 to 5 clicks) are one (other) row.
    expect(hosts.find((h) => h.value === "(other)")?.imported).toBe(1 + 2 + 3 + 4 + 5);
    expect(hosts.find((h) => h.value === "")?.imported).toBe(3);
    expect(hosts.reduce((s, h) => s + h.imported, 0)).toBe(clicks);
    const countries = totals.dims.filter((d) => d.dim === "country");
    expect(countries.map((c) => [c.value, c.imported])).toEqual([
      ["", 2],
      ["DE", 1],
      ["US", 25 * 13],
    ]);
    expect(totals.dims.some((d) => d.dim === "device")).toBe(false);
    expect(planned(dry, "k")).toMatchObject({ logRows: clicks + 2, offset: 1000 - clicks - 2 });
  });

  it("adds device, browser, and OS on request", async () => {
    const dry = await dryRun(input(BASIC), settings({ dims: "all" }), context());
    const totals = dry.totals.totals("gh", 1);
    const values = (dim: string) => totals.dims.filter((d) => d.dim === dim).map((d) => d.value);
    expect(values("device")).toEqual(["desktop", "mobile", "mobile"]);
    expect(values("browser")).toEqual(["Chrome", "Safari", "Chrome"]);
    expect(values("os")).toEqual(["iOS", "macOS", "Android"]);
  });

  it("follows the rules of live clicks for a referrer", () => {
    expect(importedReferrerHost("direct")).toBe("");
    expect(importedReferrerHost("DIRECT")).toBe("");
    expect(importedReferrerHost(null)).toBe("");
    expect(importedReferrerHost("https://News.Example/x")).toBe("news.example");
    expect(importedReferrerHost("http://192.0.2.200/")).toBe("");
    expect(importedReferrerHost("http://[2001:db8::1]/")).toBe("");
    expect(importedReferrerHost("not a url")).toBe("");
    const values = new Map([
      ["", 4],
      ["b.example", 2],
      ["a.example", 2],
    ]);
    expect(topHosts(values)).toEqual([
      ["a.example", 2],
      ["b.example", 2],
      ["", 4],
    ]);
  });

  it("holds no more counters than its limit", async () => {
    const aggregator = new ClickAggregator(false);
    aggregator.add("k", 0, 0, { referrer: "direct", userAgent: CHROME, country: "US" });
    expect(aggregator.size).toBe(4);
    const dry = await dryRun(input(BASIC), settings(), context(), { maxEntries: 3 });
    expect(dry.report.blockers).toContain("dump_incomplete");
  });
});

describe("YOURLS importer: writing", () => {
  function bigDump(links: number, daysEach: number): string {
    const url: UrlRow[] = [];
    const log: LogRow[] = [];
    for (let i = 0; i < links; i++) {
      url.push([`k${i}`, `https://site.example/${i}`, null, "2025-01-01 00:00:00", "192.0.2.1", 5]);
      for (let d = 0; d < daysEach; d++) {
        const day = new Date(Date.UTC(2025, 1, 1) + d * 86_400_000).toISOString().slice(0, 10);
        log.push([`${day} 12:00:00`, `k${i}`, "https://ref.example/", CHROME, "192.0.2.1", "US"]);
      }
    }
    return makeDump({ url, log });
  }

  it("sends at most 100 links and 1,000 total rows in each call, totals by link ID", async () => {
    const dump = bigDump(250, 3);
    const dry = await dryRun(input(dump), settings(), context());
    const { writer, sent } = fakeWriter();
    const summary = await writeImport(dry, writer);
    expect(sent.links.map((b) => b.links.length)).toEqual([100, 100, 50]);
    expect(sent.links.map((b) => b.index)).toEqual([0, 1, 2]);
    // 250 links × 3 days × (1 day row + 2 breakdown rows).
    expect(summary.totalsRows).toBe(2250);
    expect(sent.totals.map((b) => b.days.length + b.dims.length)).toEqual([1000, 1000, 250]);
    expect(sent.totals.flatMap((b) => b.days).every((d) => Number.isSafeInteger(d.link))).toBe(
      true,
    );
    expect(summary.links).toEqual({ created: 250, matched: 0, kept: 0, refused: 0 });
    expect(sent.links[0]?.links[0]).toEqual({
      slug: "k0",
      destination: "https://site.example/0",
      title: null,
      utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
      created_at: Date.UTC(2025, 0, 1),
      imported_click_offset: 2,
    });
  });

  it("writes totals only for links that are created or matched", async () => {
    const dry = await dryRun(input(BASIC), settings(), context());
    const status = (l: ImportLink): LinkWriteStatus =>
      l.slug === "gh"
        ? "kept"
        : l.slug === "news"
          ? "matched"
          : l.slug === "formula"
            ? "refused"
            : "created";
    const { writer, sent } = fakeWriter(status);
    const summary = await writeImport(dry, writer);
    expect(summary.links).toEqual({ created: 2, matched: 1, kept: 1, refused: 1 });
    expect(sent.links.flatMap((b) => b.links).map((l) => l.slug)).toEqual([
      "1",
      "promo",
      "formula",
      "gh",
      "news",
    ]);
    // IDs: "1" is 1, "promo" is 2, "news" (matched) is 3. "1" has no clicks. "gh" (kept)
    // and "formula" (refused) get no totals, although they have clicks.
    const days = sent.totals.flatMap((b) => b.days);
    expect(new Set(days.map((d) => d.link))).toEqual(new Set([2, 3]));
    expect(sent.totals.flatMap((b) => b.dims).every((d) => d.link === 2 || d.link === 3)).toBe(
      true,
    );
  });

  it("goes on after the last finished batch, with the same batches", async () => {
    const dump = bigDump(40, 30);
    const dry = await dryRun(input(dump), settings(), context());
    const first = fakeWriter();
    const all = await writeImport(dry, first.writer);
    expect(all.totalsBatches).toBe(4);
    const again = fakeWriter();
    const resumed = await writeImport(dry, again.writer, { skipTotalsBatches: 2 });
    expect(resumed.totalsBatchesSent).toBe(2);
    expect(again.sent.totals.map((b) => b.index)).toEqual([2, 3]);
    expect(again.sent.totals).toEqual(first.sent.totals.slice(2));
    // The links are sent again: the writer finds them as matched.
    expect(again.sent.links).toEqual(first.sent.links);
  });

  it("does not send a links batch again when its links are imported and the same (I1)", async () => {
    const dump = bigDump(250, 2);
    const first = await dryRun(input(dump), settings(), context());
    const a = fakeWriter();
    await writeImport(first, a.writer);
    expect(a.sent.links.map((b) => b.start)).toEqual([0, 100, 200]);
    // The links as the reader of the domain's links gives them after that run: with their ID.
    const ids = new Map(first.links.map((l, i) => [l.slug as string, i + 1]));
    const existing = (change: (slug: string) => Partial<ExistingLink> = () => ({})) =>
      new Map(
        first.links.map((l): [string, ExistingLink] => [
          l.slug as string,
          {
            id: ids.get(l.slug as string) as number,
            destination: l.destination as string,
            source: "yourls-import",
            deleted: false,
            importKind: null,
            offset: l.offset,
            createdAt: l.createdAt,
            ...change(l.slug as string),
          },
        ]),
      );
    const again = async (links: Map<string, ExistingLink>) => {
      const dry = await dryRun(input(dump), settings(), context({ existing: links }));
      const sent = { links: [] as LinkBatch[], totals: [] as TotalsBatch[] };
      const summary = await writeImport(dry, {
        writeLinks: async (batch) => {
          sent.links.push(structuredClone(batch));
          return batch.links.map((l) => ({
            slug: l.slug,
            id: ids.get(l.slug) as number,
            status: "matched" as const,
          }));
        },
        writeTotals: async (batch) => {
          sent.totals.push(structuredClone(batch));
        },
      });
      return { sent, summary };
    };

    // Only the last links batch is sent, and the totals go to the same IDs as in the first run.
    const resumed = await again(existing());
    expect(resumed.sent.links.map((b) => b.start)).toEqual([200]);
    expect(resumed.summary).toMatchObject({
      links: { created: 0, matched: 250, kept: 0, refused: 0 },
      linkBatches: 3,
      linkBatchesSent: 1,
    });
    expect(resumed.sent.totals).toEqual(a.sent.totals);

    // Another offset or date, or a reader without the ID: the batch of the link is sent.
    expect(
      (await again(existing((s) => (s === "k5" ? { offset: 99 } : {})))).sent.links.map(
        (b) => b.start,
      ),
    ).toEqual([0, 200]);
    expect(
      (await again(existing((s) => (s === "k150" ? { createdAt: 1 } : {})))).sent.links.map(
        (b) => b.start,
      ),
    ).toEqual([100, 200]);
    const noId = await again(existing((s) => (s === "k5" ? { id: undefined } : {})));
    expect(noId.sent.links.map((b) => b.start)).toEqual([0, 200]);
    expect(noId.sent.totals).toEqual(a.sent.totals);
  });

  it("goes on after the total rows that a run wrote (skipTotalsRows)", async () => {
    const dry = await dryRun(input(bigDump(40, 30)), settings(), context());
    const first = fakeWriter();
    await writeImport(dry, first.writer);
    // 40 links × 30 days × 3 rows = 3,600 rows.
    expect(first.sent.totals.map((b) => b.start)).toEqual([0, 1000, 2000, 3000]);
    expect(first.sent.links.map((b) => b.start)).toEqual([0]);
    const again = fakeWriter();
    await writeImport(dry, again.writer, { skipTotalsRows: 2000 });
    expect(again.sent.totals.map((b) => b.index)).toEqual([2, 3]);
    // A batch that is not complete is sent again.
    const partly = fakeWriter();
    await writeImport(dry, partly.writer, { skipTotalsRows: 1999 });
    expect(partly.sent.totals.map((b) => b.index)).toEqual([1, 2, 3]);
  });

  it("keeps the position of every total row when a link changes between two runs", async () => {
    // 3 links with 600 days each: 1,800 day rows and 3,600 breakdown rows.
    const dry = await dryRun(input(bigDump(3, 600)), settings(), context());
    const stored = new Set<string>();
    let done = 0;
    const ids: Record<string, number> = { k0: 1, k1: 2, k2: 3 };
    const writerFor = (kept: string[], stopAfter: number | null): ImportWriter => {
      let left = stopAfter;
      return {
        writeLinks: async (b) =>
          b.links.map((l) =>
            kept.includes(l.slug)
              ? { slug: l.slug, id: null, status: "kept" as const }
              : { slug: l.slug, id: ids[l.slug] as number, status: "matched" as const },
          ),
        writeTotals: async (b) => {
          if (left !== null && left-- <= 0) throw new Error("budget");
          expect(b.days.length + b.dims.length).toBeGreaterThan(0);
          expect(b.end - b.start).toBeGreaterThanOrEqual(b.days.length + b.dims.length);
          for (const d of b.days) stored.add(`${d.link}|${d.day}`);
          done = Math.max(done, b.end);
        },
      };
    };
    // Run 1 stops after 3 batches of totals.
    await expect(writeImport(dry, writerFor([], 3))).rejects.toThrow("budget");
    expect(done).toBe(3000);
    // The owner deletes (or edits) the first link. The server now answers `kept` for it.
    const summary = await writeImport(dry, writerFor(["k0"], null), { skipTotalsRows: done });
    expect(summary.totalsRows).toBe(5400);
    expect(done).toBe(5400);
    for (const id of [2, 3]) {
      expect([...stored].filter((key) => key.startsWith(`${id}|`))).toHaveLength(600);
    }
    // No row of the kept link was sent in run 2 (run 1 sent all 600 of its days).
    expect([...stored].filter((key) => key.startsWith("1|"))).toHaveLength(600);
    expect([...stored].some((key) => key.startsWith("0|"))).toBe(false);

    // The same when the second dry run already knows that the slug is taken (the admin and
    // the command line read the links of the domain first): the link is kept, not sent, and
    // the positions of the other rows do not move.
    stored.clear();
    done = 0;
    await expect(writeImport(dry, writerFor([], 3))).rejects.toThrow("budget");
    const existing = new Map([
      ["k0", { destination: "https://site.example/0", source: "yourls-import", deleted: true }],
    ]);
    const second = await dryRun(input(bigDump(3, 600)), settings(), context({ existing }));
    expect(second.report.counts).toMatchObject({ keep: 1, create: 2 });
    expect(second.totalsTotal).toBe(dry.totalsTotal);
    await writeImport(second, writerFor([], null), { skipTotalsRows: done });
    for (const id of [2, 3]) {
      expect([...stored].filter((key) => key.startsWith(`${id}|`))).toHaveLength(600);
    }
  });

  it("matches the renamed link of an earlier import, so a second import makes no -2", async () => {
    const s = settings({ choices: { reserved: "rename" } });
    const first = await dryRun(input(BASIC), s, context());
    const admin = planned(first, "admin");
    expect(admin).toMatchObject({ action: "rename", slug: "admin-1" });
    const ours = new Map([
      [
        "admin-1",
        { destination: admin.destination as string, source: "yourls-import", deleted: false },
      ],
    ]);
    const second = await dryRun(input(BASIC), s, context({ existing: ours }));
    expect(planned(second, "admin")).toMatchObject({ action: "match", slug: "admin-1" });
    expect(second.report.counts.match).toBe(first.report.counts.match + 1);
    // Another link with that slug is taken: the rename goes on to -2.
    const other = new Map([
      ["admin-1", { destination: "https://elsewhere.example/", source: "admin", deleted: false }],
    ]);
    const third = await dryRun(input(BASIC), s, context({ existing: other }));
    expect(planned(third, "admin")).toMatchObject({ action: "rename", slug: "admin-2" });
    // The owner deleted the link of the earlier import: it stays deleted, and no admin-2 is
    // made in its place (Phase 5 review, I4).
    const gone = new Map([
      [
        "admin-1",
        { destination: admin.destination as string, source: "yourls-import", deleted: true },
      ],
    ]);
    const fourth = await dryRun(input(BASIC), s, context({ existing: gone }));
    expect(planned(fourth, "admin")).toMatchObject({
      action: "keep",
      reason: "deleted",
      slug: "admin-1",
    });
    expect(fourth.links.some((l) => l.slug === "admin-2")).toBe(false);
  });

  it("refuses a writer that loses a result, and runs import and sync from the file", async () => {
    const dry = await dryRun(input(BASIC), settings(), context());
    const broken: ImportWriter = { writeLinks: async () => [], writeTotals: async () => {} };
    await expect(writeImport(dry, broken)).rejects.toThrow("one result");
    const a = fakeWriter();
    const b = fakeWriter();
    await yourlsImporter.import(input(BASIC), settings(), context(), a.writer);
    await yourlsImporter.sync(input(BASIC), settings(), context(), b.writer);
    expect(b.sent).toEqual(a.sent);
  });

  it("splits batches by size too", () => {
    expect(splitBatches(["a", "b", "c"], 10, 8).map((b) => b.length)).toEqual([2, 1]);
    expect(linkBatches([])).toEqual([]);
    // A links batch stays under 250,000 JSON characters (Phase 5 review, I8), far below what
    // the write step takes: the Worker's own CPU time of a batch grows with its text.
    expect(BATCH_MAX_CHARS).toBe(250_000);
    expect(LINKS_JSON_MAX).toBeGreaterThan(BATCH_MAX_CHARS + 100 * 1_000);
    const big = Array.from({ length: 100 }, (_, i) => ({
      slug: `s${i}`,
      destination: `https://example.com/${"p".repeat(4_000)}`,
      title: null,
      utm: emptyUtm(),
      created_at: 1,
      imported_click_offset: 0,
    }));
    const sized = linkBatches(big);
    expect(sized.flat()).toHaveLength(100);
    expect(sized.length).toBeGreaterThan(1);
    for (const b of sized) expect(JSON.stringify(b).length).toBeLessThanOrEqual(BATCH_MAX_CHARS);
    const days = Array.from({ length: 5 }, (_, d) => ({
      link: 1,
      day: d,
      imported: 1,
      imported_bots: 0,
    }));
    const dims = days.map((d) => ({
      link: 1,
      day: d.day,
      dim: "country" as const,
      value: "US",
      imported: 1,
    }));
    const batches = [...totalsBatches([{ days, dims }], 4)];
    expect(batches.map((b) => [b.days.map((d) => d.day), b.dims.map((d) => d.day)])).toEqual([
      [
        [0, 1],
        [0, 1],
      ],
      [
        [2, 3],
        [2, 3],
      ],
      [[4], [4]],
    ]);
  });
});

describe("YOURLS keywords (Q54)", () => {
  it("follows yourls_int2string and yourls_string2int", () => {
    expect(numberToKeyword(0n, 36)).toBe("0");
    expect(numberToKeyword(35n, 36)).toBe("z");
    expect(numberToKeyword(36n, 36)).toBe("10");
    expect(numberToKeyword(61n, 62)).toBe("Z");
    expect(numberToKeyword(62n, 62)).toBe("10");
    expect(numberToKeyword(1_000_000n, 62)).toBe("4c92");
    for (const n of [0n, 1n, 35n, 36n, 1295n, 1296n, 123_456_789n]) {
      for (const c of [36, 62] as const) expect(keywordToNumber(numberToKeyword(n, c), c)).toBe(n);
    }
    expect(keywordToNumber("A", 36)).toBeNull();
    expect(keywordToNumber("a-b", 62)).toBeNull();
    expect(parseNextId("12")).toBe(12n);
    expect(parseNextId("x")).toBeNull();
    expect(parseNextId(null)).toBeNull();
  });

  it("knows which slugs YOURLS could have given out", () => {
    expect(isSequentialKeyword("b", 12n, 36, false)).toBe(true);
    expect(isSequentialKeyword("c", 12n, 36, false)).toBe(false);
    expect(isSequentialKeyword("0b", 12n, 36, false)).toBe(false);
    expect(isSequentialKeyword("B", 12n, 36, true)).toBe(false);
    // 62 on a domain that is not case-sensitive: "B" stands for "b" (11) too.
    expect(isSequentialKeyword("B", 12n, 62, false)).toBe(true);
    expect(isSequentialKeyword("B", 12n, 62, true)).toBe(false);
    expect(isSequentialKeyword("B", 40n, 62, true)).toBe(true);
    expect(isSequentialKeyword("admin-1", 10n ** 20n, 62, true)).toBe(false);
    expect(reservedWithoutLink(12n, ["1", "b", "0b", "zz", "1"], 36)).toBe(10n);
  });
});

describe("YOURLS plugins", () => {
  it("maps known plugins and lists the others", () => {
    expect(mapPlugin("random-shorturls/plugin.php").status).toBe("built_in");
    expect(mapPlugin("yourls-302-instead/plugin.php").status).toBe("built_in");
    expect(mapPlugin("Sleeky/plugin.php").status).toBe("not_needed");
    expect(mapPlugin("timezones/plugin.php").status).toBe("setting");
    expect(mapPlugin("something-else/plugin.php")).toEqual({
      plugin: "something-else/plugin.php",
      status: "not_mapped",
      feature: "",
    });
    expect(mapActivePlugins("")).toEqual([]);
    expect(mapActivePlugins('O:8:"stdClass":0:{}')).toBeNull();
  });
});

describe("Node.js loads the importer core (Q57)", () => {
  it("runs with --experimental-strip-types and gives the same dry run", async () => {
    const script = `
      import { readFileSync } from "node:fs";
      import { dryRun, DEFAULT_SETTINGS } from "./shared/importers/yourls/index.ts";
      const text = readFileSync("test/fixtures/yourls/basic.sql", "utf8");
      const dry = await dryRun(() => [text], { ...DEFAULT_SETTINGS, mysqlTimeZone: "UTC" }, { caseSensitive: false, now: ${NOW} });
      process.stdout.write(JSON.stringify(dry.report));
    `;
    const out = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    const inVitest = await dryRun(input(BASIC), settings(), context());
    expect(JSON.parse(out)).toEqual(JSON.parse(JSON.stringify(inVitest.report)));
  });
});

/**
 * Every statement that a YOURLS import sends, as text, with fixed parameters. Phase 5 made the
 * importer core work for more than one kind (docs/plan-phase-5.md, Task 1, R98). The file
 * test/fixtures/yourls/sql.txt is the stored copy: a change to shared/importers/sql.ts that
 * changes what YOURLS sends fails this test. Update the file on purpose, and read its diff in
 * the review.
 */
function yourlsSqlText(): string {
  const yourls = kindTarget("yourls");
  if (!yourls) throw new Error("no yourls kind");
  const scope = {
    domainId: 7,
    runId: 11,
    today: 20_000,
    limits: { budget: 90_000, reserve: 5000, maxClicks: 7500 },
  };
  const out: string[] = [];
  const add = (name: string, s: SqlStatement | SqlStatement[]) => {
    const list = Array.isArray(s) ? s : [s];
    list.forEach((x, i) => {
      out.push(`## ${name}${list.length > 1 ? ` [${i}]` : ""}`);
      out.push(
        x.sql
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join("\n"),
      );
      out.push(`params: ${JSON.stringify(x.params)}`, "");
    });
  };
  const links = '[{"slug":"a"}]';
  add("runStateStatement", runStateStatement(scope));
  for (const m of ["write", "clear", "clearing", "clear_end"] as const) {
    add(`gateStatement ${m}`, gateStatement(scope, 10, m));
  }
  add("usageStatement", usageStatement(20_000, 10));
  add(
    "progressStatement",
    progressStatement(7, 11, { rows: 10, now: 1, linksEnd: 5, totalsEnd: 6, status: "running" }),
  );
  add("holderStatement", holderStatement(7, 11));
  add("pauseStatement", pauseStatement(7, 11, 1));
  add(
    "startRunStatements",
    startRunStatements({
      domainId: 7,
      kind: "yourls",
      source: "admin",
      fingerprint: "f",
      settingsJson: "{}",
      reportJson: "{}",
      linksTotal: 1,
      totalsTotal: 2,
      createdBy: 3,
      now: 1,
      nextId: "100",
      convert: 36,
    }),
  );
  add("linkStateStatement", linkStateStatement(7, '["a"]'));
  add("linkPlanStatement", linkPlanStatement(7, 11, links, yourls));
  add("stopOtherRunsStatement", stopOtherRunsStatement(7, 11, 1));
  add(
    "linkWriteStatements",
    linkWriteStatements(
      7,
      JSON.parse(links),
      yourls,
      { runId: 11, createdBy: 3, now: 1 },
      { linksJson: links, newSlugsJson: '["a"]' },
    ),
  );
  add("totalsWriteStatements", totalsWriteStatements(7, "[]", "[]"));
  add("totalsPlanStatement", totalsPlanStatement(7, "[]", "[]"));
  add("finishPlanStatement", finishPlanStatement(7, 0, 500));
  add("finishLinksStatement", finishLinksStatement(7, 0, 9));
  add("finishDomainReadStatements", finishDomainReadStatements(7));
  add("finishDomainStatements", finishDomainStatements(7, { set: [], zero: [] }));
  add("doneStatement", doneStatement(7, 11, 1));
  add("eventStatement", eventStatement(7, "import_finished", 3, "ua", 1));
  add("clearLeftStatement", clearLeftStatement(7));
  for (const t of CLEAR_TABLES) {
    add(`clearPlanStatement ${t.name}`, clearPlanStatement(7, t, firstKey(t), 2000));
    add(`clearStepStatements ${t.name}`, clearStepStatements(7, t, firstKey(t), firstKey(t)));
  }
  add("clearRunsPlanStatement", clearRunsPlanStatement(7, 11));
  add("clearStartStatements", clearStartStatements(7, 11, 1));
  add("clearEndStatement", clearEndStatement(7));
  add("openRunStatement", openRunStatement(7, "f"));
  add("domainByHostnameStatement", domainByHostnameStatement("h"));
  add("usageReadStatement", usageReadStatement(20_000));
  add("existingLinksStatement", existingLinksStatement(7, "", 1001));
  return out.join("\n");
}

describe("YOURLS importer: the SQL text (Phase 5, R98)", () => {
  it("sends the statements of the stored copy", () => {
    const stored = readFileSync(join("test", "fixtures", "yourls", "sql.txt"), "utf8");
    expect(yourlsSqlText()).toBe(stored);
  });
});
