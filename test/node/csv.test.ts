import { describe, expect, it } from "vitest";
import { csvCell, csvLine, looksLikeFormula, toCsv } from "../../shared/csv";

describe("shared/csv.ts", () => {
  it("puts a ' in front of a text that a spreadsheet would run as a formula", () => {
    for (const text of [
      '=HYPERLINK("https://evil.example","x")',
      "+1+1",
      "-2+3",
      "@SUM(A1)",
      "\t=1",
      "\r=1",
      "\n=1",
      "  =1",
      " =1",
      "＝1+1",
      "＋1",
      "－1",
      "＠SUM(A1)",
    ]) {
      expect(looksLikeFormula(text), JSON.stringify(text)).toBe(true);
      expect(csvCell(text).startsWith(`"'`), JSON.stringify(text)).toBe(true);
    }
    expect(csvCell('=HYPERLINK("https://evil.example","x")')).toBe(
      `"'=HYPERLINK(""https://evil.example"",""x"")"`,
    );
  });

  it("keeps other text as it is, in quotes, with quotes doubled", () => {
    for (const text of ["news.example", "a=b", "2026-12-01", "", "(other)", "x-y"]) {
      expect(looksLikeFormula(text)).toBe(false);
    }
    expect(csvCell("news.example")).toBe('"news.example"');
    expect(csvCell('say "hi", then go')).toBe('"say ""hi"", then go"');
    expect(csvCell("line\r\nbreak")).toBe('"line\r\nbreak"');
    expect(csvCell("")).toBe('""');
  });

  it("writes numbers as they are and null as an empty cell", () => {
    expect(csvCell(0)).toBe("0");
    expect(csvCell(1234)).toBe("1234");
    expect(csvCell(-5)).toBe("-5");
    expect(csvCell(Number.NaN)).toBe("");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvLine(["a", 1, null, "=1"])).toBe(`"a",1,,"'=1"`);
  });

  it("ends every line with CRLF", () => {
    expect(
      toCsv(
        ["date", "clicks"],
        [
          ["2026-12-01", 3],
          ["2026-12-02", 0],
        ],
      ),
    ).toBe('"date","clicks"\r\n"2026-12-01",3\r\n"2026-12-02",0\r\n');
    expect(toCsv(["a"], [])).toBe('"a"\r\n');
  });
});
