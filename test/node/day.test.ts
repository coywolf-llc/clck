import { describe, expect, it } from "vitest";
import { DAY_MS, dayCount, dayOf, dayStart, eachDay, formatDay, parseDay } from "../../shared/day";

describe("shared/day.ts", () => {
  it("a day is ts / 86400000, rounded down, in UTC", () => {
    expect(dayOf(0)).toBe(0);
    expect(dayOf(DAY_MS - 1)).toBe(0);
    expect(dayOf(DAY_MS)).toBe(1);
    expect(dayOf(Date.UTC(2026, 11, 1, 23, 59, 59, 999))).toBe(dayOf(Date.UTC(2026, 11, 1)));
    expect(dayOf(Date.UTC(2026, 11, 2))).toBe(dayOf(Date.UTC(2026, 11, 1)) + 1);
    expect(dayOf(-1)).toBe(-1);
    expect(dayStart(dayOf(Date.UTC(2026, 11, 1, 12)))).toBe(Date.UTC(2026, 11, 1));
  });

  it("formats and reads YYYY-MM-DD", () => {
    const day = dayOf(Date.UTC(2026, 11, 1));
    expect(formatDay(day)).toBe("2026-12-01");
    expect(parseDay("2026-12-01")).toBe(day);
    expect(formatDay(0)).toBe("1970-01-01");
    expect(parseDay("2028-02-29")).toBe(dayOf(Date.UTC(2028, 1, 29)));
    expect(() => formatDay(1.5)).toThrow(RangeError);
  });

  it("refuses dates that are not real or not in the form", () => {
    for (const bad of [
      "",
      "2026-12-1",
      "2026-13-01",
      "2026-02-30",
      "2027-02-29",
      "2026-00-10",
      "2026-12-00",
      "0050-01-01",
      " 2026-12-01",
      "2026-12-01T00:00:00Z",
      "20261201",
      "2026/12/01",
    ]) {
      expect(parseDay(bad), bad).toBeNull();
    }
  });

  it("counts and lists the days of a range, both ends included", () => {
    expect(dayCount(10, 10)).toBe(1);
    expect(dayCount(10, 39)).toBe(30);
    expect(dayCount(10, 9)).toBe(0);
    expect(eachDay(10, 12)).toEqual([10, 11, 12]);
    expect(eachDay(12, 10)).toEqual([]);
  });
});
