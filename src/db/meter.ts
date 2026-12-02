/**
 * A D1 binding that adds up `meta.rows_read` and `meta.rows_written` of every statement and
 * batch that runs through it: the rows that a service call read and wrote, for the count after
 * an API call (Q167 and Phase 6 review C2, docs/plan-phase-6.md, "The call limit"). It changes
 * no statement and no result.
 *
 * Some writers count their own rows in `write_usage.api_rows`, in the batch of the write: a
 * request with channel links and bulk create (`addApiRows()`), and a delivery round of
 * webhooks. The meter knows such a batch by its statement on `write_usage` with `api_rows`,
 * and keeps its written rows out of `rowsUncounted()`, so no row is counted two times.
 *
 * `first()` runs as `all()`, because D1 gives `meta` only with `all()` and `run()`: D1 reads
 * the same rows for both, and the first row is returned as `first()` returns it. `raw()` has
 * no `meta`; no service uses it, and a call of it is not counted.
 */
export interface RowMeter {
  db: D1Database;
  /** The rows read since the meter was made. */
  rowsRead(): number;
  /** The rows written since the meter was made. */
  rowsWritten(): number;
  /** The rows written by statements and batches that did not count their rows themselves. */
  rowsUncounted(): number;
}

/** A statement that adds rows to today's `write_usage.api_rows`: its batch counts itself. */
const COUNTS_ITSELF = /\bINSERT\s+INTO\s+write_usage\s*\(\s*day\s*,\s*api_rows\b/i;

type Meta = { meta?: { rows_read?: number; rows_written?: number } } | undefined;

const positive = (n: unknown): number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;

export function meterRows(db: D1Database): RowMeter {
  let read = 0;
  let written = 0;
  let uncounted = 0;
  const add = (result: Meta, countsItself: boolean) => {
    read += positive(result?.meta?.rows_read);
    const w = positive(result?.meta?.rows_written);
    written += w;
    if (!countsItself) uncounted += w;
  };
  // A batch needs the statements that D1 made, not the wrappers.
  const real = new WeakMap<object, { statement: D1PreparedStatement; countsItself: boolean }>();

  const wrap = (statement: D1PreparedStatement, countsItself: boolean): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrap(target.bind(...values), countsItself);
        }
        if (prop === "first") {
          return async (column?: string) => {
            const result = await target.all<Record<string, unknown>>();
            add(result, countsItself);
            const row = result.results[0] ?? null;
            if (row === null) return null;
            return column === undefined ? row : (row[column] ?? null);
          };
        }
        if (prop === "all" || prop === "run") {
          return async () => {
            const result = await (target[prop] as () => Promise<D1Result>).call(target);
            add(result, countsItself);
            return result;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, { statement, countsItself });
    return proxy;
  };

  const metered = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => wrap(target.prepare(sql), COUNTS_ITSELF.test(sql));
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const known = statements.map((s) => real.get(s));
          const results = await target.batch(statements.map((s, i) => known[i]?.statement ?? s));
          const countsItself = known.some((k) => k?.countsItself === true);
          for (const r of results) add(r, countsItself);
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    db: metered,
    rowsRead: () => read,
    rowsWritten: () => written,
    rowsUncounted: () => uncounted,
  };
}
