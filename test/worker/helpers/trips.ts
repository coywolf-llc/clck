import { env } from "cloudflare:test";

/**
 * A D1 binding that counts the D1 calls of a request. A `db.batch()` is one call, and so is a
 * `first()`, an `all()`, a `run()`, or a `raw()` of one statement. In production each call is
 * one round trip to the database.
 *
 * A session of the public reads (`withSession()`, src/db/replica.ts) is counted the same way:
 * its calls start with `session:`. Its results get `meta.served_by_primary = true` where D1
 * left the value out, so a session of the local D1 is the primary, as on a database without
 * replicas. A value that a fake replica set (`replicaDb()` of ./replica.ts) is kept.
 */
export interface TripMeter {
  db: D1Database;
  /**
   * Each D1 call since the last `reset()`: `batch(n)` or the start of the SQL, with the prefix
   * `session:` for a call of a session.
   */
  calls: string[];
  /**
   * The round trips that the request waits for, one after the other: a call that starts while
   * another call is still running (`Promise.all`) adds no trip.
   */
  trips: number;
  reset(): void;
}

export function tripMeter(db: D1Database = env.DB): TripMeter {
  const real = new WeakMap<object, D1PreparedStatement>();
  let running = 0;
  const meter: TripMeter = {
    db,
    calls: [],
    trips: 0,
    reset() {
      meter.calls = [];
      meter.trips = 0;
    },
  };
  const call = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    meter.calls.push(name);
    if (running === 0) meter.trips += 1;
    running += 1;
    try {
      return await run();
    } finally {
      running -= 1;
    }
  };
  const short = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 300);

  const wrap = (s: D1PreparedStatement, sql: string, prefix: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(target.bind(...args), sql, prefix);
        }
        if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
          return (...args: unknown[]) =>
            call(`${prefix}${short(sql)}`, async () => {
              const result = await (target[prop] as (...a: unknown[]) => Promise<unknown>).call(
                target,
                ...args,
              );
              return prefix ? stampPrimary(result) : result;
            });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    return proxy;
  };

  /** `prepare` and `batch` of a binding or a session, through the counter. */
  const reader = (target: Pick<D1Database, "prepare" | "batch">, prefix: string) => ({
    prepare: (sql: string) => wrap(target.prepare(sql), sql, prefix),
    batch: (statements: D1PreparedStatement[]) =>
      call(`${prefix}batch(${statements.length})`, async () => {
        const results = await target.batch(statements.map((s) => real.get(s) ?? s));
        return prefix ? results.map((r) => stampPrimary(r)) : results;
      }),
  });

  meter.db = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare" || prop === "batch") return reader(target, "")[prop];
      if (prop === "withSession") {
        return (constraint?: string) => {
          const session = target.withSession(constraint);
          const counted = reader(session, "session:");
          return { ...counted, getBookmark: () => session.getBookmark() };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return meter;
}

/**
 * Sets `meta.served_by_primary` to true on a D1 result where it has no value. A result without
 * `meta` (`first()`, `raw()`) is returned as it is.
 */
export function stampPrimary<T>(result: T): T {
  const meta = (result as { meta?: { served_by_primary?: boolean } } | null)?.meta;
  if (meta && typeof meta === "object") meta.served_by_primary ??= true;
  return result;
}
