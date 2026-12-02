import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  FINGERPRINT_CHUNK,
  Fingerprint,
  fingerprint,
} from "../../shared/importers/fingerprint";
import {
  type DumpEvent,
  type DumpLimits,
  DumpReader,
  parseCreateTable,
  parseSetTimeZone,
  type TableSpec,
} from "../../shared/importers/mysqldump";
import { unserialize, unserializeStrings } from "../../shared/importers/php-serialize";
import { parseDateTime, TimeZone } from "../../shared/importers/timezone";

function fixture(name: string): string {
  return readFileSync(join("test", "fixtures", "yourls", name), "utf8");
}

const NOTES: Record<string, TableSpec> = {
  notes: { columns: ["id", "body", "extra"], skip: ["ip"] },
  nocreate: { columns: ["id", "body"] },
};

/** Every event of a dump, read from the given chunks. */
function read(
  chunks: readonly string[],
  tables: Record<string, TableSpec> = NOTES,
  limits?: Partial<DumpLimits>,
): DumpEvent[] {
  const events: DumpEvent[] = [];
  const reader = new DumpReader({
    tables,
    ...(limits ? { limits } : {}),
    onEvent: (e) => events.push(e),
  });
  for (const chunk of chunks) reader.push(chunk);
  reader.end();
  return events;
}

function rows(events: DumpEvent[]): Record<string, string | null>[] {
  return events.flatMap((e) => (e.type === "row" ? [e.row] : []));
}

function problems(events: DumpEvent[]): string[] {
  return events.flatMap((e) => (e.type === "problem" ? [`${e.line}:${e.code}`] : []));
}

/** A small random source with a seed, so a test does not depend on chance. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const IPS_IN_ESCAPES = [
  "192.0.2.1",
  "192.0.2.2",
  "192.0.2.3",
  "192.0.2.4",
  "2001:db8::5",
  "2001:db8::6",
  "192.0.2.7",
  "192.0.2.8",
  "192.0.2.9",
  "192.0.2.10",
  "192.0.2.11",
  "192.0.2.12",
  "192.0.2.13",
  "192.0.2.14",
  "192.0.2.15",
  "192.0.2.16",
  "198.51.100.200",
  "2001:db8::200",
];

describe("mysqldump reader", () => {
  const escapes = fixture("escapes.sql");

  it("reads CREATE TABLE, both insert forms, every escape, hex, bits, and introducers", () => {
    const events = read([escapes]);
    expect(problems(events)).toEqual([]);
    const create = events.find((e) => e.type === "create" && e.table === "notes");
    expect(create).toMatchObject({ columns: ["id", "body", "ip", "extra"] });
    expect(rows(events)).toEqual([
      { id: "1", body: "plain", extra: null },
      { id: "2", body: "a);b", extra: null },
      { id: "3", body: "it's", extra: "x" },
      { id: "4", body: "it's", extra: null },
      { id: "5", body: "\0\b\n\r\t\x1a\\\\%\\_x'\"", extra: "A" },
      { id: "6", body: 'double "quoted" "text"' },
      { id: "7", body: "Hello", extra: "bin" },
      { id: "8", body: "World", extra: "intro" },
      { id: "9", body: "qualified", extra: "5" },
      { id: "10", body: "emoji 😀 and ü", extra: null },
      { id: "11", body: "line\nbreak", extra: null },
      { id: "12", body: "-3.5e2", extra: "1" },
      { id: "13", body: "ends with a backslash \\", extra: null },
      { id: "14", body: "", extra: "" },
      { id: "15", body: "inside an executable comment", extra: null },
      { id: "16", body: "a -- not a comment # nor this /* nor this */", extra: null },
    ]);
    // Line numbers count real line breaks, also the one inside a string.
    expect(events.filter((e) => e.type === "row").map((e) => e.line)).toEqual([
      18, 18, 18, 18, 19, 20, 21, 21, 22, 23, 24, 26, 27, 27, 28, 29,
    ]);
  });

  it("gives the same events for a dump split in two at every position", () => {
    const whole = read([escapes]);
    for (let i = 0; i <= escapes.length; i++) {
      const split = read([escapes.slice(0, i), escapes.slice(i)]);
      expect(split, `split at ${i}`).toEqual(whole);
    }
  });

  it("gives the same events for one character at a time, and for random pieces", () => {
    for (const name of ["escapes.sql", "basic.sql", "broken.sql"]) {
      const text = fixture(name);
      const tables =
        name === "basic.sql"
          ? {
              yourls_url: {
                columns: ["keyword", "url", "title", "timestamp", "clicks"],
                skip: ["ip"],
              },
            }
          : NOTES;
      const whole = read([text], tables);
      expect(read([...text], tables), name).toEqual(whole);
      const random = seeded(7);
      for (let run = 0; run < 20; run++) {
        const pieces: string[] = [];
        let at = 0;
        while (at < text.length) {
          const size = 1 + Math.floor(random() * 64);
          pieces.push(text.slice(at, at + size));
          at += size;
        }
        expect(read(pieces, tables), `${name} run ${run}`).toEqual(whole);
      }
    }
  });

  it("never gives out a value of a skipped column or of another table", () => {
    for (const chunks of [[escapes], [...escapes]]) {
      const text = JSON.stringify(read(chunks));
      for (const ip of IPS_IN_ESCAPES) expect(text).not.toContain(ip);
    }
  });

  it("reads a line of several megabytes", () => {
    const parts: string[] = [
      "CREATE TABLE `notes` (`id` int, `body` text, `ip` varchar(41), `extra` blob);\n",
    ];
    const values: string[] = [];
    for (let i = 0; i < 40_000; i++)
      values.push(`(${i},'row ${i} ${"x".repeat(60)}','192.0.2.1',NULL)`);
    parts.push(`INSERT INTO \`notes\` VALUES ${values.join(",")};\n`);
    const text = parts.join("");
    expect(text.length).toBeGreaterThan(3_000_000);
    const pieces: string[] = [];
    for (let i = 0; i < text.length; i += 65_536) pieces.push(text.slice(i, i + 65_536));
    const events = read(pieces);
    const all = rows(events);
    expect(problems(events)).toEqual([]);
    expect(all).toHaveLength(40_000);
    expect(all[39_999]).toEqual({ id: "39999", body: `row 39999 ${"x".repeat(60)}`, extra: null });
  });

  it("reports a broken dump line by line, never throws, and reads every good statement", () => {
    const events = read([fixture("broken.sql")]);
    expect(rows(events)).toEqual([
      { id: "1", body: "ok" },
      { id: "6", body: "ok again" },
      { id: "9", body: "last" },
    ]);
    expect(problems(events)).toEqual([
      "4:syntax",
      "5:column_count",
      "6:syntax",
      "7:syntax",
      "9:columns_unknown",
      "10:syntax",
      "12:syntax",
      "13:unexpected_end",
    ]);
    // A problem holds a code and a line, never text of the dump.
    for (const e of events)
      if (e.type === "problem")
        expect(Object.keys(e).sort()).toEqual(["code", "line", "table", "type"]);
    expect(JSON.stringify(events)).not.toContain("192.0.2.");
  });

  it("never throws on random input, and on a dump cut off at any point", () => {
    const random = seeded(42);
    const alphabet = "()',;\"\\`#-/*!xX0b_ \nINSERTVALUESnotes";
    for (let run = 0; run < 300; run++) {
      let text = "CREATE TABLE notes (id int, body text, ip text);\nINSERT INTO notes VALUES ";
      const length = Math.floor(random() * 400);
      for (let i = 0; i < length; i++) text += alphabet[Math.floor(random() * alphabet.length)];
      expect(() => read([text])).not.toThrow();
    }
    const basic = fixture("basic.sql");
    const tables = { yourls_url: { columns: ["keyword", "url"], skip: ["ip"] } };
    for (let cut = 0; cut < basic.length; cut += 97) {
      expect(() => read([basic.slice(0, cut)], tables)).not.toThrow();
    }
  });

  it("reads no value of a table without a known column order", () => {
    const events = read(["INSERT INTO `nocreate` VALUES (1,'192.0.2.99');"]);
    expect(rows(events)).toEqual([]);
    expect(problems(events)).toEqual(["1:columns_unknown"]);
    expect(JSON.stringify(events)).not.toContain("192.0.2.99");
    // A column list is enough.
    expect(
      rows(read(["INSERT INTO `nocreate` (`id`,`ip`,`body`) VALUES (1,'192.0.2.99','b');"])),
    ).toEqual([{ id: "1", body: "b" }]);
  });

  it("has a limit on the line length", () => {
    const text = [
      "CREATE TABLE notes (id int, body text, ip text, extra text);",
      `INSERT INTO notes VALUES (1,'${"a".repeat(200)}','192.0.2.1',NULL),(2,'b','192.0.2.2',NULL);`,
      "INSERT INTO notes VALUES (3,'short','192.0.2.3',NULL);",
    ].join("\n");
    const events = read([text], NOTES, { maxLineLength: 100 });
    expect(problems(events)).toEqual(["2:line_too_long"]);
    expect(rows(events)).toEqual([{ id: "3", body: "short", extra: null }]);
  });

  it("has a limit on the value length", () => {
    const text = `CREATE TABLE notes (id int, body text, ip text, extra text);
INSERT INTO notes VALUES (1,'${"a".repeat(101)}','192.0.2.1',NULL),(2,'ok','192.0.2.2',0x${"41".repeat(102)});
INSERT INTO notes VALUES (3,'${"b".repeat(100)}','192.0.2.3',0x${"41".repeat(100)});`;
    const events = read([text], NOTES, { maxValueLength: 100 });
    expect(problems(events)).toEqual(["2:value_too_long", "2:value_too_long"]);
    expect(rows(events)).toEqual([{ id: "3", body: "b".repeat(100), extra: "A".repeat(100) }]);
    // A skipped column may be as long as it is.
    const skipped = read(
      [
        `CREATE TABLE notes (id int, body text, ip text, extra text);\nINSERT INTO notes VALUES (1,'ok','${"9".repeat(500)}',NULL);`,
      ],
      NOTES,
      { maxValueLength: 100 },
    );
    expect(rows(skipped)).toEqual([{ id: "1", body: "ok", extra: null }]);
  });

  it("has a limit on the rows, and stops there", () => {
    const text = `CREATE TABLE notes (id int, body text, ip text, extra text);
INSERT INTO notes VALUES (1,'a','192.0.2.1',NULL),(2,'b','192.0.2.2',NULL),(3,'c','192.0.2.3',NULL);
INSERT INTO notes VALUES (4,'d','192.0.2.4',NULL);`;
    const events = read([text], NOTES, { maxRows: 2 });
    expect(rows(events).map((r) => r.id)).toEqual(["1", "2"]);
    expect(problems(events)).toEqual(["2:too_many_rows"]);
  });

  it("has a limit on the columns and on a statement that is kept as text", () => {
    const many = Array.from({ length: 20 }, (_, i) => `'v${i}'`).join(",");
    const events = read(
      [
        `CREATE TABLE notes (id int, body text, ip text, extra text);\nINSERT INTO notes VALUES (${many});`,
      ],
      NOTES,
      { maxColumns: 10 },
    );
    expect(problems(events)).toEqual(["2:too_many_columns"]);
    expect(rows(events)).toEqual([]);

    const long = `CREATE TABLE notes (id int, body text COMMENT '${"c".repeat(300)}', ip text, extra text);\nINSERT INTO notes VALUES (1,'b','192.0.2.1',NULL);`;
    const tooLong = read([long], NOTES, { maxStatementLength: 200 });
    expect(problems(tooLong)).toEqual(["1:statement_too_long", "2:columns_unknown"]);
  });

  it("reads SET TIME_ZONE in every form", () => {
    expect(parseSetTimeZone("SET TIME_ZONE='+00:00' ")).toBe("+00:00");
    expect(parseSetTimeZone('set time_zone = "America/Chicago"')).toBe("America/Chicago");
    expect(parseSetTimeZone("SET @@session.time_zone = 'UTC'")).toBe("UTC");
    expect(parseSetTimeZone("SET TIME_ZONE=@OLD_TIME_ZONE")).toBeNull();
    expect(parseSetTimeZone("SET @OLD_TIME_ZONE=@@TIME_ZONE")).toBeUndefined();
    expect(parseSetTimeZone("SET NAMES utf8mb4")).toBeUndefined();
    const events = read([fixture("basic.sql")], {});
    expect(events.filter((e) => e.type === "time_zone")).toEqual([
      { type: "time_zone", value: "+00:00", line: 14 },
      { type: "time_zone", value: null, line: 106 },
    ]);
  });

  it("reports a dump that ends inside VALUES, also right after a row", () => {
    const create = "CREATE TABLE `notes` (`id` int, `ip` text, `body` text);\n";
    const afterRow = read([
      `${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x'),(2,'192.0.2.2','y')`,
    ]);
    // The rows before the cut are given out, and the cut is reported.
    expect(rows(afterRow)).toHaveLength(2);
    expect(problems(afterRow)).toEqual(["2:unexpected_end"]);
    const afterComma = read([`${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x'),`]);
    expect(problems(afterComma)).toEqual(["2:unexpected_end"]);
    // A complete statement is not a cut, with or without a last line end.
    for (const end of [";", ";\n", "; -- done"]) {
      expect(
        problems(read([`${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x')${end}`])),
      ).toEqual([]);
    }
  });

  it("treats the MariaDB sandbox line as a comment, so the next statement is read", () => {
    const head = "/*!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n";
    const body =
      "/*!40103 SET TIME_ZONE='+00:00' */;\nCREATE TABLE `notes` (`id` int, `ip` text, `body` text);\nINSERT INTO `notes` VALUES (1,'192.0.2.1','x');\n";
    for (const start of [head, head.replace("/*!", "/*M!")]) {
      const text = start + body;
      const whole = read([text]);
      expect(whole.filter((e) => e.type === "time_zone")).toEqual([
        { type: "time_zone", value: "+00:00", line: 3 },
      ]);
      expect(rows(whole)).toEqual([{ id: "1", body: "x" }]);
      expect(problems(whole)).toEqual([]);
      // The same events for one character at a time.
      expect(read([...text])).toEqual(whole);
    }
    // Another version number still runs its text.
    expect(read(["/*!99999 SET TIME_ZONE='+01:00' */;"]).map((e) => e.type)).toEqual(["time_zone"]);
  });

  it("refuses a table that is in two databases of one dump", () => {
    const create = "CREATE TABLE `notes` (`id` int, `ip` text, `body` text);\n";
    const two =
      `USE \`one\`;\n${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x');\n` +
      "CREATE DATABASE /*!32312 IF NOT EXISTS*/ `two`;\nUSE `two`;\n" +
      "CREATE TABLE `notes` (`body` text, `id` int, `ip` text);\nINSERT INTO `notes` VALUES ('192.0.2.9',2,'y');\n";
    const events = read([two]);
    // No row of the second database is given out, and no value of it is read.
    expect(rows(events)).toEqual([{ id: "1", body: "x" }]);
    expect(problems(events)).toEqual(["6:two_databases"]);
    expect(JSON.stringify(events)).not.toContain("192.0.2.");
    expect(read([...two])).toEqual(events);
    // A name with a database in front counts too.
    const qualified = read([
      `USE \`one\`;\n${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x');\nINSERT INTO \`other\`.\`notes\` VALUES (2,'192.0.2.2','y');\n`,
    ]);
    expect(rows(qualified)).toEqual([{ id: "1", body: "x" }]);
    expect(problems(qualified)).toEqual(["4:two_databases"]);
    // One database, named or not, and other tables in other databases, are fine.
    const one = read([
      `USE \`one\`;\n${create}INSERT INTO \`notes\` VALUES (1,'192.0.2.1','x');\nINSERT INTO \`one\`.\`notes\` VALUES (2,'192.0.2.2','y');\nUSE \`two\`;\nCREATE TABLE \`pages\` (\`id\` int);\nINSERT INTO \`pages\` VALUES (1);\n`,
    ]);
    expect(rows(one)).toHaveLength(2);
    expect(problems(one)).toEqual([]);
  });

  it("reads the columns of a CREATE TABLE", () => {
    expect(
      parseCreateTable(
        "CREATE TABLE IF NOT EXISTS `db`.`t` (`a` int, b text DEFAULT 'x,y', `c``d` int, PRIMARY KEY (`a`), UNIQUE KEY `u` (`b`), CONSTRAINT `f` FOREIGN KEY (`a`) REFERENCES `x` (`id`))",
      ),
    ).toEqual({ table: "t", columns: ["a", "b", "c`d"] });
    expect(parseCreateTable("CREATE TABLE t")).toBeNull();
  });
});

describe("fingerprint", () => {
  /** The chain, computed another way: with node:crypto, on the whole file at once. */
  function reference(bytes: Uint8Array, settings: unknown): string {
    let h = Buffer.alloc(32);
    for (let at = 0; at < bytes.length; at += FINGERPRINT_CHUNK) {
      h = createHash("sha256")
        .update(h)
        .update(bytes.subarray(at, at + FINGERPRINT_CHUNK))
        .digest();
    }
    return createHash("sha256")
      .update(h)
      .update(`\n${bytes.length}\n${canonicalJson(settings)}`)
      .digest("hex");
  }

  function bytesOf(size: number, seed: number): Uint8Array {
    const random = seeded(seed);
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = Math.floor(random() * 256);
    return out;
  }

  it("is the documented chain, whatever the pieces of the stream", async () => {
    const settings = { prefix: "yourls_", convert: 36, choices: { b: 1, a: 2 } };
    for (const size of [0, 10, FINGERPRINT_CHUNK, FINGERPRINT_CHUNK * 2 + 123]) {
      const bytes = bytesOf(size, size + 1);
      const expected = reference(bytes, settings);
      expect(await fingerprint([bytes], settings)).toBe(expected);
      const pieces: Uint8Array[] = [];
      for (let at = 0; at < bytes.length; at += 300_001)
        pieces.push(bytes.subarray(at, at + 300_001));
      expect(await fingerprint(pieces, settings)).toBe(expected);
    }
  });

  it("changes with the content, the size, and the settings, but not with the key order", async () => {
    const bytes = new TextEncoder().encode(fixture("basic.sql"));
    const base = await fingerprint([bytes], { a: 1, b: "x" });
    expect(await fingerprint([bytes], { b: "x", a: 1 })).toBe(base);
    expect(await fingerprint([bytes], { a: 2, b: "x" })).not.toBe(base);
    expect(await fingerprint([bytes.subarray(1)], { a: 1, b: "x" })).not.toBe(base);
    const changed = bytes.slice();
    changed[100] = (changed[100] ?? 0) ^ 1;
    expect(await fingerprint([changed], { a: 1, b: "x" })).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is used one time", async () => {
    const fp = new Fingerprint();
    await fp.update(new Uint8Array([1, 2, 3]));
    await fp.digest({});
    await expect(fp.digest({})).rejects.toThrow();
  });
});

describe("PHP serialize", () => {
  it("reads active_plugins, with string lengths in bytes", () => {
    expect(
      unserializeStrings('a:2:{i:0;s:27:"random-shorturls/plugin.php";i:1;s:7:"über/x";}'),
    ).toEqual(["random-shorturls/plugin.php", "über/x"]);
    expect(unserialize('a:1:{s:1:"k";a:1:{i:0;b:1;}}')).toEqual([
      { key: "k", value: [{ key: 0, value: true }] },
    ]);
    expect(unserialize("i:-5;")).toBe(-5);
    expect(unserialize("d:1.5;")).toBe(1.5);
    expect(unserialize("N;")).toBeNull();
  });

  it("refuses objects, references, broken text, and deep nesting", () => {
    expect(unserialize('O:8:"stdClass":0:{}')).toBeUndefined();
    expect(unserialize('a:1:{i:0;O:8:"stdClass":0:{}}')).toBeUndefined();
    expect(unserialize("a:1:{i:0;r:1;}")).toBeUndefined();
    expect(unserialize('s:5:"abc";')).toBeUndefined();
    expect(unserialize('s:3:"abc";extra')).toBeUndefined();
    expect(unserialize("a:99999999:{")).toBeUndefined();
    expect(unserialize(`${"a:1:{i:0;".repeat(20)}N;${"}".repeat(20)}`)).toBeUndefined();
    expect(unserializeStrings("a:1:{i:0;i:5;}")).toBeNull();
  });
});

describe("time zones", () => {
  it("knows IANA names, UTC, and MySQL offsets, and refuses abbreviations", () => {
    expect(TimeZone.parse("America/Chicago")).not.toBeNull();
    expect(TimeZone.parse("UTC")?.isUtc).toBe(true);
    expect(TimeZone.parse("+00:00")?.isUtc).toBe(true);
    expect(TimeZone.parse("-06:00")?.offsetAt(0)).toBe(-6 * 3_600_000);
    expect(TimeZone.parse("+05:30")?.offsetAt(0)).toBe(5.5 * 3_600_000);
    for (const bad of ["CST", "EST", "SYSTEM", "", "Mars/Olympus", "+25:00", "../etc", "a b"]) {
      expect(TimeZone.parse(bad), bad).toBeNull();
    }
  });

  it("reads only real times", () => {
    expect(parseDateTime("2026-02-28 23:59:59")).toEqual({
      year: 2026,
      month: 2,
      day: 28,
      hour: 23,
      minute: 59,
      second: 59,
    });
    expect(parseDateTime("2026-02-28 23:59:59.123456")).not.toBeNull();
    for (const bad of [
      "0000-00-00 00:00:00",
      "2026-02-30 00:00:00",
      "2026-13-01 00:00:00",
      "2026-01-01 24:00:00",
      "yesterday",
      "",
    ]) {
      expect(parseDateTime(bad), bad).toBeNull();
    }
  });

  it("turns a wall-clock time into UTC on both sides of a clock change", () => {
    const chicago = TimeZone.parse("America/Chicago") as TimeZone;
    const utc = (text: string) => {
      const r = chicago.toUtc(parseDateTime(text) as NonNullable<ReturnType<typeof parseDateTime>>);
      return { at: new Date(r.ms).toISOString(), ambiguous: r.ambiguous, skipped: r.skipped };
    };
    expect(utc("2026-03-07 23:30:00")).toEqual({
      at: "2026-03-08T05:30:00.000Z",
      ambiguous: false,
      skipped: false,
    });
    expect(utc("2026-03-09 23:30:00")).toEqual({
      at: "2026-03-10T04:30:00.000Z",
      ambiguous: false,
      skipped: false,
    });
    // The hour that the clock skips, and the hour that it repeats.
    expect(utc("2026-03-08 02:30:00")).toEqual({
      at: "2026-03-08T08:30:00.000Z",
      ambiguous: false,
      skipped: true,
    });
    expect(utc("2026-11-01 01:30:00")).toEqual({
      at: "2026-11-01T06:30:00.000Z",
      ambiguous: true,
      skipped: false,
    });
    expect(chicago.wallTime(Date.UTC(2026, 10, 1, 7, 30))).toMatchObject({ hour: 1, minute: 30 });
    expect(chicago.isForwardChange(Date.UTC(2026, 2, 8, 8))).toBe(true);
    expect(chicago.isForwardChange(Date.UTC(2026, 2, 8, 9))).toBe(false);
  });
});
