import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { handleRequest } from "../../../src/app";
import type { ClickRecorder } from "../../../src/clicks/record";
import type { AppEnv } from "../../../src/env";
import { fixedSource, isolate } from "./clicks";
import type { TripMeter } from "./trips";

/**
 * A D1 binding with a fake read replica, for the tests of src/db/replica.ts. The binding itself
 * is the real local D1: the primary. Its `withSession()` returns a fake session, the replica:
 *
 * - `live()` (the default): the session runs each query on the real database and records the
 *   rows by SQL and bound values. The replica is up to date.
 * - `freeze()`: the session answers each query that it recorded with the recorded rows: a copy
 *   of the database from that moment, which later writes do not change (`replayed` lists these
 *   answers). A query that it never recorded reads the real database.
 * - `miss()`: the session answers every query with no rows: a replica that does not have the
 *   rows yet (a new domain, a new link).
 *
 * Every answer of the session has `meta.served_by_primary` set to `servedByPrimary` (false by
 * default: a replica answered), and the real `rows_read` of a live read. The session refuses
 * any SQL that is not a `SELECT`, and any statement in its batch that another reader prepared,
 * so the tests prove that no write goes through a session and that readers are never mixed.
 *
 * Wrap `db` in `tripMeter()` (./trips.ts) or `readMeter()` (./reports.ts) to count the calls
 * or the rows of each reader.
 */
export interface ReplicaDb {
  db: D1Database;
  /** The number of `withSession()` calls. */
  sessions: number;
  /** The SQL of each statement that the session answered, in order. */
  reads: string[];
  /** The SQL of each statement that the frozen session answered from its copy. */
  replayed: string[];
  /** What `meta.served_by_primary` of a session answer says. Default false. */
  servedByPrimary: boolean;
  freeze(): void;
  miss(): void;
  live(): void;
  /** Clears `sessions`, `reads`, and `replayed`. Keeps the mode and the recorded rows. */
  reset(): void;
}

type Mode = "live" | "frozen" | "miss";

interface FakeStatement {
  sql: string;
  values: unknown[];
}

/** The SQL of a statement on one line, as `tripMeter()` writes it. */
export const short = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 300);
const keyOf = (s: FakeStatement) => `${short(s.sql)}\u0000${JSON.stringify(s.values)}`;

export function replicaDb(primary: D1Database = env.DB): ReplicaDb {
  let mode: Mode = "live";
  const recorded = new Map<string, unknown[]>();
  const ours = new WeakMap<object, FakeStatement>();

  const replica: ReplicaDb = {
    db: primary,
    sessions: 0,
    reads: [],
    replayed: [],
    servedByPrimary: false,
    freeze: () => {
      mode = "frozen";
    },
    miss: () => {
      mode = "miss";
    },
    live: () => {
      mode = "live";
    },
    reset: () => {
      replica.sessions = 0;
      replica.reads = [];
      replica.replayed = [];
    },
  };

  const answer = (rows: unknown[], meta?: D1Meta): D1Result<unknown> => ({
    success: true,
    results: rows,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: rows.length,
      rows_written: 0,
      last_row_id: 0,
      changed_db: false,
      changes: 0,
      ...meta,
      served_by_primary: replica.servedByPrimary,
      served_by_region: "WEUR",
    },
  });

  const real = (s: FakeStatement) => primary.prepare(s.sql).bind(...s.values);

  /** The answer of one statement. `live` is the result of the real read, in the live mode. */
  const answerOf = (s: FakeStatement, live: D1Result<unknown> | null): D1Result<unknown> => {
    replica.reads.push(short(s.sql));
    const key = keyOf(s);
    if (mode === "miss") return answer([]);
    const copy = mode === "frozen" ? recorded.get(key) : undefined;
    if (copy) {
      replica.replayed.push(short(s.sql));
      return answer(structuredClone(copy));
    }
    const rows = live?.results ?? [];
    recorded.set(key, structuredClone(rows));
    return answer(rows, live?.meta);
  };

  /** True when the statement needs a real read: live, or frozen without a copy. */
  const needsRead = (s: FakeStatement) =>
    mode === "live" || (mode === "frozen" && !recorded.has(keyOf(s)));

  const statement = (s: FakeStatement): D1PreparedStatement => {
    const run = async () => answerOf(s, needsRead(s) ? await real(s).all() : null);
    const fake = {
      bind: (...values: unknown[]) => statement({ sql: s.sql, values }),
      all: run,
      run,
      first: async (column?: string) => {
        const row = ((await run()).results[0] ?? null) as Record<string, unknown> | null;
        if (row === null) return null;
        return column === undefined ? row : (row[column] ?? null);
      },
      raw: () => {
        throw new Error("raw() is not used on a session");
      },
    } as unknown as D1PreparedStatement;
    ours.set(fake, s);
    return fake;
  };

  const session = {
    prepare(sql: string): D1PreparedStatement {
      if (!/^\s*SELECT\b/i.test(sql)) {
        throw new Error(`A session got SQL that is not a SELECT: ${short(sql)}`);
      }
      return statement({ sql, values: [] });
    },
    async batch(statements: D1PreparedStatement[]): Promise<D1Result<unknown>[]> {
      const fakes = statements.map((st) => {
        const s = ours.get(st);
        if (!s) throw new Error("A statement of another reader went in the batch of a session");
        return s;
      });
      const read = fakes.map(needsRead);
      const reads = fakes.filter((_, i) => read[i]);
      const results = reads.length > 0 ? await primary.batch(reads.map(real)) : [];
      return fakes.map((s, i) => answerOf(s, read[i] ? (results.shift() ?? null) : null));
    },
    getBookmark: () => null,
  };

  replica.db = new Proxy(primary, {
    get(target, prop) {
      if (prop === "withSession") {
        return () => {
          replica.sessions += 1;
          return session;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return replica;
}

export interface CountedVisit {
  res: Response;
  /** The D1 calls before the response, in order (`tripMeter()` names). */
  calls: string[];
  /** The round trips that the response waited for. */
  trips: number;
  /** The D1 calls after the response: the click write and other `waitUntil()` work. */
  later: string[];
}

export interface CountedOptions {
  method?: string;
  headers?: Record<string, string>;
  env?: Record<string, unknown>;
  /** The time of the request (the clock of the click recorder). */
  now: number;
}

/**
 * A visitor's request through the router with a counting binding (`meter.db` as `env.DB`).
 * The click recorder waits until the response is there, so `calls` and `trips` are those of
 * the response only, and `later` has the calls of the click.
 */
export async function countedVisit(
  meter: TripMeter,
  url: string,
  o: CountedOptions,
): Promise<CountedVisit> {
  let responded = () => {};
  const gate = new Promise<void>((resolve) => {
    responded = resolve;
  });
  const recorder = isolate(fixedSource({ now: o.now }));
  const gated: ClickRecorder = {
    now: () => recorder.now(),
    randomBucket: () => recorder.randomBucket(),
    record: async (request, e, target) => {
      await gate;
      await recorder.record(request, e, target);
    },
  };
  meter.reset();
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(url, {
      method: o.method ?? "GET",
      headers: o.headers ?? {},
      redirect: "manual",
    }),
    { ...env, ...o.env, DB: meter.db } as AppEnv,
    ctx,
    gated,
  );
  const calls = [...meter.calls];
  const trips = meter.trips;
  responded();
  await waitOnExecutionContext(ctx);
  return { res, calls, trips, later: meter.calls.slice(calls.length) };
}
