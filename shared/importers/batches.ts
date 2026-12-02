import type { DayTotal, DimTotal, ImportLink } from "./types.ts";

/**
 * Splits links and totals into request-size batches (docs/plan-phase-2.md, section 3):
 * at most 100 links, or 1,000 total rows, for each call. A batch also stays under a size
 * in JSON characters, so that one D1 statement parameter (the rows as JSON, `json_each`)
 * stays far below the D1 limit of 2 MB for a value.
 *
 * The order is fixed by the input, so the same dump and settings give the same batches,
 * and a run can go on after its last finished batch.
 */

export const LINKS_PER_BATCH = 100;
export const TOTALS_PER_BATCH = 1000;
/**
 * The most JSON characters of a batch that an importer sends. The Worker reads the request,
 * checks each link, and makes the JSON text for D1, so its own CPU time grows with this size:
 * the Workers Free plan allows 10 ms for a request (Phase 5 review, I8: 900,000 before).
 */
export const BATCH_MAX_CHARS = 250_000;
/**
 * The most JSON characters of the links of one batch as the write step stores them
 * (src/importers/write.ts refuses a larger batch). A stored link has a few more keys than a
 * sent one (each UTM field by name), so this is above `BATCH_MAX_CHARS` with room for them.
 */
export const LINKS_JSON_MAX = 400_000;

/** Splits items into batches of at most `maxItems` and `maxChars` (JSON length). */
export function splitBatches<T>(
  items: Iterable<T>,
  maxItems: number,
  maxChars: number = BATCH_MAX_CHARS,
): T[][] {
  const out: T[][] = [];
  let batch: T[] = [];
  let chars = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length + 1;
    if (batch.length > 0 && (batch.length >= maxItems || chars + size > maxChars)) {
      out.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(item);
    chars += size;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

export function linkBatches(links: Iterable<ImportLink>): ImportLink[][] {
  return splitBatches(links, LINKS_PER_BATCH);
}

/** Total rows of one link, in order: each day row, then the breakdown rows of that day. */
export interface LinkTotals {
  days: DayTotal[];
  dims: DimTotal[];
}

/** Batches of at most 1,000 total rows. The rows of one link may span two batches. */
export function* totalsBatches(
  links: Iterable<LinkTotals>,
  maxRows: number = TOTALS_PER_BATCH,
  maxChars: number = BATCH_MAX_CHARS,
): Generator<LinkTotals> {
  let batch: LinkTotals = { days: [], dims: [] };
  let rows = 0;
  let chars = 0;
  const add = (size: number): boolean => {
    if (rows > 0 && (rows >= maxRows || chars + size > maxChars)) return false;
    rows += 1;
    chars += size;
    return true;
  };
  for (const link of links) {
    let d = 0;
    for (const day of link.days) {
      // The rows of a day: its day row, then its breakdown rows.
      const rowsOfDay: (DayTotal | DimTotal)[] = [day];
      while (d < link.dims.length && (link.dims[d] as DimTotal).day === day.day) {
        rowsOfDay.push(link.dims[d] as DimTotal);
        d += 1;
      }
      for (const row of rowsOfDay) {
        const size = JSON.stringify(row).length + 1;
        if (!add(size)) {
          yield batch;
          batch = { days: [], dims: [] };
          rows = 0;
          chars = 0;
          add(size);
        }
        if ("dim" in row) batch.dims.push(row);
        else batch.days.push(row);
      }
    }
    // Breakdown rows without a day row (not made by the aggregator, but kept if given).
    for (; d < link.dims.length; d++) {
      const row = link.dims[d] as DimTotal;
      const size = JSON.stringify(row).length + 1;
      if (!add(size)) {
        yield batch;
        batch = { days: [], dims: [] };
        rows = 0;
        chars = 0;
        add(size);
      }
      batch.dims.push(row);
    }
  }
  if (rows > 0) yield batch;
}

/**
 * A problem with the rows of a totals batch, or null. The write step (src/importers/write.ts)
 * checks every batch with it, in the admin and on the command line:
 * - A day is a whole number from 0 (1970-01-01) to `maxDay` (tomorrow, in UTC).
 * - No row is in the batch two times. The rows that a batch changes are counted before it
 *   runs, and two rows with the same key would be counted wrong.
 */
export function totalsBatchProblem(
  days: readonly DayTotal[],
  dims: readonly DimTotal[],
  maxDay: number,
): string | null {
  const keys = new Set<string>();
  for (const row of [...days, ...dims]) {
    if (!Number.isSafeInteger(row.day) || row.day < 0 || row.day > maxDay) {
      return "A click total has a day before 1970 or after tomorrow.";
    }
    const key =
      "dim" in row
        ? JSON.stringify([row.link, row.day, row.dim, row.value])
        : JSON.stringify([row.link, row.day]);
    if (keys.has(key)) return "A click total is in the batch two times.";
    keys.add(key);
  }
  return null;
}
