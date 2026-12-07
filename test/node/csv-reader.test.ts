import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toCsv } from "../../shared/csv";
import {
  CSV_LIMITS,
  CsvError,
  type CsvRecord,
  decodeUtf8,
  type ReadOptions,
  readCsv,
} from "../../shared/importers/csv-reader";

/**
 * The strict CSV reader (shared/importers/csv-reader.ts, docs/plan-phase-5.md, Task 2, Q134).
 * Every rule of RFC 4180 section 2, the rules of the plan, the limits, and the chunks.
 */

const enc = new TextEncoder();

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/** The records of a text, given as text chunks. */
function read(text: string | string[], options?: ReadOptions): Promise<CsvRecord[]> {
  return collect(readCsv(typeof text === "string" ? [text] : text, options));
}

/** The cells of each record. */
async function cells(text: string | string[], options?: ReadOptions): Promise<string[][]> {
  return (await read(text, options)).map((r) => r.cells);
}

/** The records of a file of bytes, given in byte chunks, through the UTF-8 decoder. */
function readBytes(chunks: Uint8Array[], options?: ReadOptions): Promise<CsvRecord[]> {
  return collect(readCsv(decodeUtf8(chunks), options));
}

/** The CsvError of a read, as `{ code, line }`. */
async function errorOf(p: Promise<unknown>): Promise<{ code: string; line: number | null }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CsvError) return { code: e.code, line: e.line };
    throw e;
  }
  throw new Error("no error");
}

const bytes = (...values: number[]) => Uint8Array.from(values);

/** Every way to cut `data` into two chunks. */
function* splits<T extends { slice(a: number, b?: number): T; length: number }>(
  data: T,
): Generator<[T, T]> {
  for (let i = 0; i <= data.length; i++) yield [data.slice(0, i), data.slice(i)];
}

describe("RFC 4180, section 2", () => {
  it("1. each record is on its own line, ended by CRLF", async () => {
    expect(await cells("aaa,bbb,ccc\r\nzzz,yyy,xxx\r\n")).toEqual([
      ["aaa", "bbb", "ccc"],
      ["zzz", "yyy", "xxx"],
    ]);
  });

  it("2. the last record may have no line break", async () => {
    expect(await cells("aaa,bbb,ccc\r\nzzz,yyy,xxx")).toEqual([
      ["aaa", "bbb", "ccc"],
      ["zzz", "yyy", "xxx"],
    ]);
  });

  it("3. a header line has the form of every line, and is the first record", async () => {
    expect(await read("field_name,field_name\r\naaa,bbb\r\n")).toEqual([
      { line: 1, cells: ["field_name", "field_name"] },
      { line: 2, cells: ["aaa", "bbb"] },
    ]);
  });

  it("4. commas separate the cells; spaces are part of a cell; no comma after the last", async () => {
    expect(await cells("aaa , bbb,ccc ")).toEqual([["aaa ", " bbb", "ccc "]]);
    // A comma at the end makes an empty last cell.
    expect(await cells("aaa,bbb,\r\n,,\r\n")).toEqual([
      ["aaa", "bbb", ""],
      ["", "", ""],
    ]);
  });

  it("5. a cell may be in quotes; a cell that is not has no quote in it", async () => {
    expect(await cells('"aaa","bbb","ccc"\r\nzzz,"yyy",xxx')).toEqual([
      ["aaa", "bbb", "ccc"],
      ["zzz", "yyy", "xxx"],
    ]);
    expect(await errorOf(read('aaa,b"bb,ccc'))).toEqual({ code: "quote_in_bare_cell", line: 1 });
  });

  it("6. line breaks, quotes, and commas are in a cell in quotes", async () => {
    expect(await read('"aaa","b\r\nbb","c,cc"\r\nzzz,yyy,xxx\r\n')).toEqual([
      { line: 1, cells: ["aaa", "b\r\nbb", "c,cc"] },
      { line: 3, cells: ["zzz", "yyy", "xxx"] },
    ]);
  });

  it('7. a quote in a cell in quotes is written two times ("")', async () => {
    expect(await cells('"aaa","b""bb","ccc"\r\n""""\r\n""')).toEqual([
      ["aaa", 'b"bb', "ccc"],
      ['"'],
      [""],
    ]);
  });
});

describe("the rules of the plan", () => {
  it("trims nothing", async () => {
    expect(await cells(' a ,"  b  ",   ,\t')).toEqual([[" a ", "  b  ", "   ", "\t"]]);
    expect(await cells('" a "')).toEqual([[" a "]]);
  });

  it('stops at a space before a quote, and names the line (`a, "b,c"`)', async () => {
    expect(await errorOf(read('a, "b,c"'))).toEqual({ code: "space_before_quote", line: 1 });
    expect(await errorOf(read('x,y\r\nz,w\r\na, "b,c"\r\n'))).toEqual({
      code: "space_before_quote",
      line: 3,
    });
    const e = await read('a, "b,c"').catch((x: Error) => x);
    expect((e as Error).message).toContain("a space before a quote");
    expect((e as Error).message).toContain("Line 1");
  });

  it("stops at a quote in a bare cell, text after a closing quote, and a file that ends in quotes", async () => {
    expect(await errorOf(read('a,b\r\nab"c,d\r\n'))).toEqual({
      code: "quote_in_bare_cell",
      line: 2,
    });
    expect(await errorOf(read('a,b\r\n"ab"c,d\r\n'))).toEqual({
      code: "text_after_quote",
      line: 2,
    });
    expect(await errorOf(read('"ab" ,d'))).toEqual({ code: "text_after_quote", line: 1 });
    // The open quote is on line 2; the file goes on for two more lines.
    expect(await errorOf(read('a,b\r\nc,"d\r\ne\r\nf'))).toEqual({
      code: "unclosed_quote",
      line: 2,
    });
    expect(await errorOf(read('"'))).toEqual({ code: "unclosed_quote", line: 1 });
  });

  it("reads CRLF, LF, CR, and a mix, and skips empty lines", async () => {
    expect(await read("a\r\nb\nc\rd")).toEqual([
      { line: 1, cells: ["a"] },
      { line: 2, cells: ["b"] },
      { line: 3, cells: ["c"] },
      { line: 4, cells: ["d"] },
    ]);
    expect(await read("a\n\n\r\n\rb\n\n")).toEqual([
      { line: 1, cells: ["a"] },
      { line: 5, cells: ["b"] },
    ]);
    // In quotes, each line break is part of the cell, and counts one line.
    expect(await read('"1\r2\n3\r\n4",x\r\ny')).toEqual([
      { line: 1, cells: ["1\r2\n3\r\n4", "x"] },
      { line: 5, cells: ["y"] },
    ]);
  });

  it("gives a row with another number of cells as it is (the importer lists it)", async () => {
    expect(await cells("a,b\r\nc\r\nd,e,f\r\n")).toEqual([["a", "b"], ["c"], ["d", "e", "f"]]);
  });

  it("keeps a cell as data: no sign at its start is removed", async () => {
    expect(await cells("'=1+1,=SUM(A1),+1,-1,@x")).toEqual([
      ["'=1+1", "=SUM(A1)", "+1", "-1", "@x"],
    ]);
  });

  it("reads the made-up fixture: a byte order mark, CRLF, quotes, and a line break in a cell", async () => {
    const file = readFileSync(join("test", "fixtures", "csv", "rfc4180.csv"));
    expect(await readBytes([new Uint8Array(file)])).toEqual([
      { line: 1, cells: ["slug", "destination", "title", "tags", "created_at"] },
      {
        line: 2,
        cells: [
          "launch",
          "https://example.com/launch?utm_source=news",
          "Launch, day one",
          "news;launch",
          "2026-11-28",
        ],
      },
      {
        line: 3,
        cells: ["q", "https://example.com/q", 'She said "hi"', "", "2026-11-28T10:00:00Z"],
      },
      { line: 4, cells: ["multi", "https://example.com/m", "Line one\r\nline two", "a", ""] },
    ]);
  });
});

describe("chunks", () => {
  const TEXT = 'h1,"h,2",h3\r\n"a""b",c\rd,"e\r\nf"\n\n"g",,"é😀"\r\nlast';

  it("gives the same records for a text cut at every place", async () => {
    const whole = await read(TEXT);
    expect(whole).toHaveLength(5);
    for (const [a, b] of splits(TEXT)) expect(await read([a, b]), `${a}|${b}`).toEqual(whole);
    // Three pieces too, also with an empty piece.
    for (let i = 0; i < TEXT.length; i++) {
      for (let j = i; j < TEXT.length; j += 3) {
        expect(await read([TEXT.slice(0, i), "", TEXT.slice(i, j), TEXT.slice(j)])).toEqual(whole);
      }
    }
  });

  it("gives the same records for the bytes cut at every place, also in a character or the byte order mark", async () => {
    const file = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(TEXT)]);
    const whole = await readBytes([file]);
    expect(whole[0]?.cells).toEqual(["h1", "h,2", "h3"]);
    for (const [a, b] of splits(file)) expect(await readBytes([a, b])).toEqual(whole);
    // One byte at a time.
    expect(await readBytes([...file].map((b) => Uint8Array.of(b)))).toEqual(whole);
  });

  it("reads as it goes: the first record comes before the last chunk is read", async () => {
    let pulled = 0;
    async function* source() {
      for (let i = 0; i < 10; i++) {
        pulled += 1;
        yield enc.encode(`row${i},x\r\n`);
      }
    }
    const reader = readCsv(decodeUtf8(source()));
    const first = await reader.next();
    expect(first.value).toEqual({ line: 1, cells: ["row0", "x"] });
    expect(pulled).toBeLessThan(10);
    await reader.return(undefined);
  });
});

describe("encodings", () => {
  it("removes a UTF-8 byte order mark at the start, and only there", async () => {
    const bom = [0xef, 0xbb, 0xbf];
    expect(await readBytes([bytes(...bom, ...enc.encode("a,b"))])).toEqual([
      { line: 1, cells: ["a", "b"] },
    ]);
    // A byte order mark in the middle is a character of the cell.
    expect((await readBytes([enc.encode("a,﻿b")]))[0]?.cells).toEqual(["a", "﻿b"]);
  });

  it("stops at UTF-16, a NUL character, and bytes that are not UTF-8", async () => {
    for (const bom of [
      [0xff, 0xfe],
      [0xfe, 0xff],
    ]) {
      const utf16 = bytes(...bom, 0x61, 0x00);
      expect(await errorOf(readBytes([utf16]))).toEqual({ code: "utf16", line: null });
      expect(await errorOf(readBytes([utf16.slice(0, 1), utf16.slice(1)]))).toEqual({
        code: "utf16",
        line: null,
      });
    }
    // UTF-16 without a byte order mark: every other byte is a NUL.
    expect(await errorOf(readBytes([bytes(0x61, 0x00, 0x2c, 0x00)]))).toEqual({
      code: "nul",
      line: 1,
    });
    expect(await errorOf(readBytes([enc.encode("a,b\r\nc\u0000,d")]))).toEqual({
      code: "nul",
      line: 2,
    });
    const bad: [string, Uint8Array][] = [
      ["a byte that is never UTF-8", bytes(0x61, 0x0a, 0x62, 0xff)],
      ["Latin-1 é", bytes(0x61, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x2c)],
      ["an overlong form", bytes(0x61, 0x0a, 0xc0, 0x80)],
      ["a surrogate", bytes(0x61, 0x0a, 0xed, 0xa0, 0x80)],
      ["a character cut at the end", bytes(0x61, 0x0a, 0xe2, 0x82)],
    ];
    for (const [name, data] of bad) {
      for (const [a, b] of splits(data)) {
        expect(await errorOf(readBytes([a, b])), name).toEqual({ code: "not_utf8", line: 2 });
      }
    }
    const e = await readBytes([bytes(0xff)]).catch((x: Error) => x);
    expect((e as Error).message).toContain("CSV UTF-8");
  });

  it("stops past the size of a file, and the admin's size is 64 MB", async () => {
    expect(CSV_LIMITS.fileBytes).toBe(64 * 1024 * 1024);
    const data = enc.encode("a,b\r\n");
    expect(await collect(decodeUtf8([data], { maxBytes: data.length }))).toEqual(["a,b\r\n"]);
    expect(
      await errorOf(collect(decodeUtf8([data, bytes(0x63)], { maxBytes: data.length }))),
    ).toEqual({ code: "file_too_large", line: null });
  });
});

describe("other separators", () => {
  it("stops at sep=, a semicolon file, and a tab file, and names the separator", async () => {
    for (const [text, name] of [
      ["sep=;\r\nslug;destination\r\n", 'first line of the file is "sep=…"'],
      ["sep=,\r\nslug,destination\r\n", 'first line of the file is "sep=…"'],
      ["SEP=|\r\nslug|destination\r\n", 'first line of the file is "sep=…"'],
      ["slug;destination\r\na;b\r\n", "a semicolon (;)"],
      ["slug\tdestination\r\na\tb\r\n", "a tab"],
    ] as const) {
      const e = await read(text).catch((x: Error) => x);
      expect(e, text).toBeInstanceOf(CsvError);
      expect((e as CsvError).code).toBe("separator");
      expect((e as CsvError).message).toContain(name);
    }
    const file = readFileSync(join("test", "fixtures", "csv", "semicolon.csv"));
    expect(await errorOf(readBytes([new Uint8Array(file)]))).toEqual({
      code: "separator",
      line: 1,
    });
    // A comma file whose cells have semicolons is a comma file.
    expect(await cells('slug,tags\r\na,"x;y"\r\n')).toEqual([
      ["slug", "tags"],
      ["a", "x;y"],
    ]);
    // The check can be turned off for an importer that finds its header later.
    expect(await cells("note;x\r\na,b", { checkSeparator: false })).toEqual([
      ["note;x"],
      ["a", "b"],
    ]);
  });
});

describe("limits (Q134)", () => {
  it("64 columns, and one more", async () => {
    const row = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`).join(",");
    expect((await cells(row(64)))[0]).toHaveLength(64);
    expect(await errorOf(read(`a\r\n${row(65)}`))).toEqual({ code: "too_many_columns", line: 2 });
  });

  it("65,536 characters in a cell, and one more, bare and in quotes, in one chunk or many", async () => {
    const max = "x".repeat(CSV_LIMITS.cellChars);
    expect((await cells(`a,${max}`))[0]?.[1]).toHaveLength(CSV_LIMITS.cellChars);
    expect((await cells(`a,"${max}"`))[0]?.[1]).toHaveLength(CSV_LIMITS.cellChars);
    const over = `${max}x`;
    for (const text of [`a,${over}`, `a,"${over}"`, `a,"${max}""",b`]) {
      expect(await errorOf(read(text)), text.slice(0, 5)).toEqual({
        code: "cell_too_long",
        line: 1,
      });
      const pieces = text.match(/[\s\S]{1,1000}/g) ?? [];
      expect(await errorOf(read(pieces))).toEqual({ code: "cell_too_long", line: 1 });
    }
  });

  it("200,000 data rows, and one more", async () => {
    const at = `slug,destination\r\n${"a,b\r\n".repeat(CSV_LIMITS.dataRows)}`;
    expect(await read(at)).toHaveLength(CSV_LIMITS.dataRows + 1);
    const e = await read(`${at}c,d\r\n`).catch((x: Error) => x);
    expect((e as CsvError).code).toBe("too_many_rows");
    expect((e as CsvError).message).toContain("200,000 rows");
    // Empty lines are not rows.
    expect(await read(`${at}\r\n\r\n`)).toHaveLength(CSV_LIMITS.dataRows + 1);
  });
});

describe("shared/csv.ts and the reader", () => {
  it("reads back what toCsv() writes, with the ' guard kept as data", async () => {
    const rows = [
      ["=1+1", "+cmd", "-2", "@SUM(A1)", "\t=x"],
      ['say "hi"', "a,b", "line\r\nbreak", " spaced ", ""],
      ["é😀", "'already", "x", "y", "z"],
    ];
    const text = toCsv(["a", "b", "c", "d", "e"], rows);
    const back = await readBytes([enc.encode(text)]);
    expect(back.map((r) => r.cells)).toEqual([
      ["a", "b", "c", "d", "e"],
      ["'=1+1", "'+cmd", "'-2", "'@SUM(A1)", "'\t=x"],
      ['say "hi"', "a,b", "line\r\nbreak", " spaced ", ""],
      ["é😀", "'already", "x", "y", "z"],
    ]);
  });
});

describe("one CSV reader", () => {
  /** Every source file under a folder. */
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "node_modules" ? [] : files(path);
      return /\.(ts|tsx|mjs)$/.test(name) ? [path] : [];
    });
  }

  it("no other file splits text on commas (docs/plan-phase-5.md, section 1)", () => {
    // Three fields of the admin are lists that the user types, not a CSV: the tags of the link
    // form, the tags to add of "Edit tags" in the bulk bar, and the country codes of a
    // targeting rule. The generic CSV importer splits the tags of one cell (Q133), which the
    // reader has read. The build variable CLCK_ROUTES is a list of hostnames that the owner
    // types in the build settings (scripts/ci-config.mjs), not a file.
    const allowed = new Set([
      join("shared", "importers", "csv-reader.ts"),
      join("shared", "importers", "csv", "index.ts"),
      join("admin", "src", "screens", "LinkForm.tsx"),
      join("admin", "src", "components", "bulk-tags.tsx"),
      join("admin", "src", "components", "targeting-editor.tsx"),
      join("scripts", "ci-config.mjs"),
    ]);
    const split = /\.split\(\s*(?:"[^"]*,[^"]*"|'[^']*,[^']*'|`[^`]*,[^`]*`|\/[^/\n]*,[^/\n]*\/)/;
    const found = ["src", "shared", "scripts", join("admin", "src")]
      .flatMap(files)
      .filter((f) => !allowed.has(f) && split.test(readFileSync(f, "utf8")));
    expect(found).toEqual([]);
    expect(split.test('x.split(",")')).toBe(true);
    expect(split.test("x.split(/[,;]/)")).toBe(true);
    expect(split.test('x.split("&")')).toBe(false);
  });
});
