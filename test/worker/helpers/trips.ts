import { env } from "cloudflare:test";

/**
 * A D1 binding that counts the D1 calls of a request. A `db.batch()` is one call, and so is a
 * `first()`, an `all()`, a `run()`, or a `raw()` of one statement. In production each call is
 * one round trip to the database.
 */
export interface TripMeter {
  db: D1Database;
  /** Each D1 call since the last `reset()`: `batch(n)` or the start of the SQL. */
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

  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
          return (...args: unknown[]) =>
            call(short(sql), () =>
              (target[prop] as (...a: unknown[]) => Promise<unknown>).call(target, ...args),
            );
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    return proxy;
  };

  meter.db = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          call(`batch(${statements.length})`, () =>
            target.batch(statements.map((s) => real.get(s) ?? s)),
          );
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return meter;
}
