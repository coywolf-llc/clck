/**
 * A D1 binding that adds up `meta.rows_read` of every statement and batch that runs through
 * it: the rows that a service call read, for the after-count of an app call (Q167,
 * docs/plan-phase-6.md, "The call limit"). It changes no statement and no result.
 *
 * `first()` runs as `all()`, because D1 gives `meta` only with `all()` and `run()`: D1 reads
 * the same rows for both, and the first row is returned as `first()` returns it. `raw()` has
 * no `meta`; no service uses it, and a call of it is not counted.
 */
export interface ReadMeter {
  db: D1Database;
  /** The rows read since the meter was made. */
  rowsRead(): number;
}

export function meterReads(db: D1Database): ReadMeter {
  let rows = 0;
  const add = (result: { meta?: { rows_read?: number } } | undefined) => {
    const n = result?.meta?.rows_read;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) rows += n;
  };
  // A batch needs the statements that D1 made, not the wrappers.
  const real = new WeakMap<object, D1PreparedStatement>();

  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrap(target.bind(...values));
        }
        if (prop === "first") {
          return async (column?: string) => {
            const result = await target.all<Record<string, unknown>>();
            add(result);
            const row = result.results[0] ?? null;
            if (row === null) return null;
            return column === undefined ? row : (row[column] ?? null);
          };
        }
        if (prop === "all" || prop === "run") {
          return async () => {
            const result = await (target[prop] as () => Promise<D1Result>).call(target);
            add(result);
            return result;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, statement);
    return proxy;
  };

  const metered = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements.map((s) => real.get(s) ?? s));
          for (const r of results) add(r);
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: metered, rowsRead: () => rows };
}
