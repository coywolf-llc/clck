import { describe, expect, it } from "vitest";
import {
  DayOrderConflict,
  DayOrderScan,
  readBitlyDay,
  readIsoTime,
} from "../../shared/importers/dates";
import { TimeZone } from "../../shared/importers/timezone";

/**
 * Dates of a CSV cell (shared/importers/dates.ts, docs/plan-phase-5.md, Task 2): ISO 8601 for
 * the generic CSV, in the time zone of the settings, and the day forms of Bitly.
 */

const NOW = Date.UTC(2026, 11, 2, 9, 0, 0);
const zone = (name: string) => {
  const z = TimeZone.parse(name);
  if (!z) throw new Error(name);
  return z;
};
const UTC = zone("UTC");
const NY = zone("America/New_York");
const iso = (text: string, z = UTC) => readIsoTime(text, z, NOW);
const at = (text: string) => ({ ms: Date.parse(text), atClockChange: false });

describe("ISO 8601 (the generic CSV)", () => {
  it("reads each form", () => {
    expect(iso("2026-11-28")).toEqual(at("2026-11-28T00:00:00Z"));
    expect(iso("2026-11-28T10:00:00Z")).toEqual(at("2026-11-28T10:00:00Z"));
    expect(iso("2026-11-28t10:00:00z")).toEqual(at("2026-11-28T10:00:00Z"));
    expect(iso("2026-11-28T10:00:00+01:00")).toEqual(at("2026-11-28T09:00:00Z"));
    expect(iso("2026-11-28T10:00:00-05:30")).toEqual(at("2026-11-28T15:30:00Z"));
    expect(iso("2026-11-28 10:00:00")).toEqual(at("2026-11-28T10:00:00Z"));
    expect(iso("2026-11-28T10:00")).toEqual(at("2026-11-28T10:00:00Z"));
    expect(iso("2026-11-28T10:00:00.123456Z")).toEqual(at("2026-11-28T10:00:00Z"));
    // The mapping trims; the reader of the file does not.
    expect(iso("  2026-11-28  ")).toEqual(at("2026-11-28T00:00:00Z"));
  });

  it("reads a time without an offset in the zone of the settings, and one with an offset as it is", () => {
    expect(iso("2026-11-28 10:00:00", NY)).toEqual(at("2026-11-28T15:00:00Z"));
    expect(iso("2026-07-01 10:00:00", NY)).toEqual(at("2026-07-01T14:00:00Z"));
    expect(iso("2026-11-28", NY)).toEqual(at("2026-11-28T05:00:00Z"));
    expect(iso("2026-11-28T10:00:00Z", NY)).toEqual(at("2026-11-28T10:00:00Z"));
    expect(iso("2026-11-28T10:00:00+01:00", NY)).toEqual(at("2026-11-28T09:00:00Z"));
    expect(iso("2026-11-28 10:00:00", zone("+05:30"))).toEqual(at("2026-11-28T04:30:00Z"));
  });

  it("reads a leap day, and no day that does not exist", () => {
    expect(iso("2024-02-29")).toEqual(at("2024-02-29T00:00:00Z"));
    for (const bad of [
      "2026-02-29",
      "2026-02-30",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-11-28T24:00:00",
      "2026-11-28T10:60:00",
      "2026-11-28T10:00:60",
      "2026-11-28T10:00:00+24:00",
    ]) {
      expect(iso(bad), bad).toBeNull();
    }
  });

  it("marks a time in the hour that the clock skips or repeats", () => {
    // 2026-03-08 02:30 does not exist in New York: one gap later, 03:30 EDT.
    expect(iso("2026-03-08 02:30:00", NY)).toEqual({
      ms: Date.parse("2026-03-08T07:30:00Z"),
      atClockChange: true,
    });
    // 2026-11-01 01:30 is two times: the earlier, EDT.
    expect(iso("2026-11-01 01:30:00", NY)).toEqual({
      ms: Date.parse("2026-11-01T05:30:00Z"),
      atClockChange: true,
    });
    // With an offset, there is no question.
    expect(iso("2026-03-08T02:30:00-05:00", NY)).toEqual(at("2026-03-08T07:30:00Z"));
  });

  it("is null for an empty or unreadable value, before 1970, and after tomorrow", () => {
    for (const bad of [
      "",
      "   ",
      "28.11.2026",
      "11/28/2026",
      "1764316800",
      "2026-11-28Z",
      "2026-11-28T10",
      "2026-1-28",
      "yesterday",
      "1969-12-31T23:59:59Z",
      "2026-12-04",
    ]) {
      expect(iso(bad), bad).toBeNull();
    }
    expect(iso("1970-01-01T00:00:00Z")).toEqual(at("1970-01-01T00:00:00Z"));
    // Tomorrow is still a time that the write step takes.
    expect(iso("2026-12-03T09:00:00Z")).toEqual(at("2026-12-03T09:00:00Z"));
    expect(iso("2026-12-03T09:00:01Z")).toBeNull();
  });
});

describe("Bitly days", () => {
  const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);

  it("reads M/D/YYYY, MM/DD/YYYY, and YYYY-MM-DD at 12:00 UTC", () => {
    expect(readBitlyDay("3/4/2026", "mdy", NOW)).toBe(noon("2026-03-04"));
    expect(readBitlyDay("03/04/2026", "mdy", NOW)).toBe(noon("2026-03-04"));
    expect(readBitlyDay("3/4/2026", "dmy", NOW)).toBe(noon("2026-04-03"));
    expect(readBitlyDay("2026-03-04", "mdy", NOW)).toBe(noon("2026-03-04"));
    expect(readBitlyDay("2026-03-04", "dmy", NOW)).toBe(noon("2026-03-04"));
    expect(readBitlyDay(" 12/31/2025 ", "mdy", NOW)).toBe(noon("2025-12-31"));
  });

  it("reads a leap day, and no day that does not exist", () => {
    expect(readBitlyDay("2/29/2024", "mdy", NOW)).toBe(noon("2024-02-29"));
    expect(readBitlyDay("29/2/2024", "dmy", NOW)).toBe(noon("2024-02-29"));
    for (const [text, order] of [
      ["2/29/2025", "mdy"],
      ["13/01/2026", "mdy"],
      ["01/13/2026", "dmy"],
      ["4/31/2026", "mdy"],
      ["2026-02-30", "mdy"],
      ["3/4/26", "mdy"],
      ["3-4-2026", "mdy"],
      ["2026-03-04 10:00:00", "mdy"],
      ["", "mdy"],
      ["12/31/2026", "mdy"],
    ] as const) {
      expect(readBitlyDay(text, order, NOW), text).toBeNull();
    }
  });

  it("finds the order of a file: month first, day first, or none", () => {
    const scan = (values: string[]) => {
      const s = new DayOrderScan();
      for (const [i, v] of values.entries()) s.add(i + 2, v);
      return s.result();
    };
    expect(scan(["3/4/2026", "01/13/2026", "2/2/2026"])).toBe("mdy");
    expect(scan(["3/4/2026", "13/01/2026", "2/2/2026"])).toBe("dmy");
    // Nothing decides: the setting does.
    expect(scan(["3/4/2026", "12/12/2026", "2026-01-31", "", "not a date"])).toBeNull();
    // Both numbers over 12 is no real day, and says nothing.
    expect(scan(["13/13/2026"])).toBeNull();
  });

  it("stops at a file with both forms, and names a line of each", () => {
    const s = new DayOrderScan();
    s.add(2, "3/4/2026");
    s.add(3, "13/01/2026");
    s.add(4, "14/01/2026");
    s.add(9, "01/13/2026");
    expect(() => s.result()).toThrow(DayOrderConflict);
    try {
      s.result();
    } catch (e) {
      expect(e).toMatchObject({ dayFirstLine: 3, monthFirstLine: 9 });
      expect((e as Error).message).toContain("line 3 has the day first");
      expect((e as Error).message).toContain("line 9 has the month first");
      // No date of the file is in the text.
      expect((e as Error).message).not.toContain("13/01");
    }
  });
});
