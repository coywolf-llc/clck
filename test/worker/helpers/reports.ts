import { env } from "cloudflare:test";
import { DAY_MS, dayStart } from "../../../shared/day";
import { stampPrimary } from "./trips";

/** A raw click row for a report test, with defaults like the click path stores them. */
export interface ClickSeed {
  domainId: number;
  linkId: number;
  day: number;
  /** Default: a time inside the day. */
  ts?: number;
  referrerHost?: string | null;
  /** Default: `https://<referrerHost>/page`. */
  referrer?: string | null;
  country?: string | null;
  device?: string | null;
  browser?: string | null;
  os?: string | null;
  isBot?: boolean;
  /** Default: no hash for a bot, else 8 bytes of `0xa1`. */
  hash?: Uint8Array | null;
  /** The targeting rule or A/B variant of the click (Phase 4). Default: none. */
  variant?: string | null;
}

let nextClickId = 1;

/** Inserts click rows. */
export async function addClicks(clicks: ClickSeed[]): Promise<void> {
  const statements = clicks.map((c) => {
    const id = nextClickId++;
    return env.DB.prepare(
      `INSERT INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host, country,
         device, browser, os, is_bot, visitor_hash, variant)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      c.domainId,
      c.day,
      c.linkId,
      id,
      c.ts ?? dayStart(c.day) + (id % DAY_MS),
      c.referrer !== undefined
        ? c.referrer
        : c.referrerHost
          ? `https://${c.referrerHost}/page`
          : null,
      c.referrerHost ?? null,
      c.country === undefined ? "US" : c.country,
      c.device === undefined ? "desktop" : c.device,
      c.browser === undefined ? "Chrome" : c.browser,
      c.os === undefined ? "macOS" : c.os,
      c.isBot ? 1 : 0,
      c.hash === undefined ? (c.isBot ? null : new Uint8Array(8).fill(0xa1)) : c.hash,
      c.variant ?? null,
    );
  });
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

/** An 8-byte hash that is different for each `n`. */
export function hashOf(n: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setUint32(4, n);
  out[0] = 0x7e;
  return out;
}

/** Sets the `rollup_day` of a domain. */
export async function setRollupDay(domainId: number, day: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (domain_id, key, value) VALUES (?, 'rollup_day', ?)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
  )
    .bind(domainId, String(day))
    .run();
}

export interface ReadMeter {
  db: D1Database;
  /** The sum of `meta.rows_read` since the last `reset()`. */
  rowsRead: number;
  /** The sum of `meta.rows_written` since the last `reset()`. */
  rowsWritten: number;
  /** Each statement that ran, with its rows read and written. */
  log: { sql: string; rowsRead: number; rowsWritten: number }[];
  reset(): void;
}

/**
 * A D1 binding that adds up `meta.rows_read` and `meta.rows_written` of every statement and
 * batch. `first()` runs as `all()`, so its rows are counted too.
 *
 * A session of the public reads (`withSession()`, src/db/replica.ts) is counted the same way.
 * Its results get `meta.served_by_primary = true` where D1 left the value out
 * (`stampPrimary()` of ./trips.ts), so the local D1 answers as a database without replicas.
 */
export function readMeter(db: D1Database = env.DB): ReadMeter {
  const real = new WeakMap<object, D1PreparedStatement>();
  const sqlOf = new WeakMap<object, string>();
  const meter: ReadMeter = {
    db,
    rowsRead: 0,
    rowsWritten: 0,
    log: [],
    reset() {
      meter.rowsRead = 0;
      meter.rowsWritten = 0;
      meter.log = [];
    },
  };
  const count = (sql: string, result: D1Result | undefined) => {
    const n = result?.meta?.rows_read ?? 0;
    const w = result?.meta?.rows_written ?? 0;
    meter.rowsRead += n;
    meter.rowsWritten += w;
    meter.log.push({
      sql: sql.replace(/\s+/g, " ").trim().slice(0, 160),
      rowsRead: n,
      rowsWritten: w,
    });
  };

  const wrap = (s: D1PreparedStatement, sql: string, session: boolean): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(target.bind(...args), sql, session);
        }
        if (prop === "first") {
          return async (column?: string) => {
            const result = await target.all<Record<string, unknown>>();
            count(sql, result);
            const row = result.results[0] ?? null;
            if (row === null) return null;
            return column === undefined ? row : (row[column] ?? null);
          };
        }
        if (prop === "all" || prop === "run") {
          return async () => {
            const result = await (target[prop] as () => Promise<D1Result>).call(target);
            count(sql, result);
            return session ? stampPrimary(result) : result;
          };
        }
        if (prop === "raw") throw new Error("raw() is not metered");
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    sqlOf.set(proxy, sql);
    return proxy;
  };

  /** `prepare` and `batch` of a binding or a session, through the meter. */
  const reader = (target: Pick<D1Database, "prepare" | "batch">, session: boolean) => ({
    prepare: (sql: string) => wrap(target.prepare(sql), sql, session),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await target.batch(statements.map((s) => real.get(s) ?? s));
      results.forEach((r, i) => {
        count(sqlOf.get(statements[i] as object) ?? "", r);
      });
      return session ? results.map((r) => stampPrimary(r)) : results;
    },
  });

  meter.db = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare" || prop === "batch") return reader(target, false)[prop];
      if (prop === "withSession") {
        return (constraint?: string) => {
          const session = target.withSession(constraint);
          return { ...reader(session, true), getBookmark: () => session.getBookmark() };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return meter;
}
