import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { handleRequest } from "../../../src/app";
import { type ClickSource, createClickRecorder } from "../../../src/clicks/record";
import type { AppEnv } from "../../../src/env";
import { stampPrimary } from "./trips";

/** A clock and random values that a test sets. No test depends on chance. */
export interface FixedSource extends ClickSource {
  /** The time that `now()` returns. Tests move it. */
  time: number;
  /** The byte that fills each new salt. */
  saltByte: number;
  /** How many times `sample()` was called. */
  samples: number;
  /** The click IDs that `clickId()` gave, in order. */
  ids: number[];
  /** The A/B bucket that `bucket()` returns (the random bucket of a request). Tests set it. */
  nextBucket: number;
  /** How many times `bucket()` was called. */
  buckets: number;
}

/** Click IDs count up across every fixed source, so two fake isolates never share one. */
let lastId = 0;

/**
 * - `clickId()` counts up, so every click ID is new, also across fake isolates.
 * - `sample()` counts up from 1 and returns the count modulo 16 (`counter`), so exactly
 *   every 16th click adds to `click_rows`. `always` returns 0, `never` returns 1.
 * - `salt()` is 32 bytes of `saltByte`.
 * - `bucket()` returns `nextBucket` (default 0, the first variant of a split).
 */
export function fixedSource(o: {
  now: number;
  saltByte?: number;
  sample?: "counter" | "always" | "never";
  bucket?: number;
}): FixedSource {
  const mode = o.sample ?? "never";
  const source: FixedSource = {
    time: o.now,
    saltByte: o.saltByte ?? 0x5a,
    samples: 0,
    ids: [],
    nextBucket: o.bucket ?? 0,
    buckets: 0,
    now: () => source.time,
    clickId: () => {
      lastId += 1;
      source.ids.push(lastId);
      return lastId;
    },
    sample: () => {
      source.samples += 1;
      if (mode === "always") return 0;
      if (mode === "never") return 1;
      return source.samples % 16;
    },
    salt: () => new Uint8Array(32).fill(source.saltByte),
    bucket: () => {
      source.buckets += 1;
      return source.nextBucket;
    },
  };
  return source;
}

/** A fake isolate: a click recorder with its own memory and source. */
export function isolate(source: ClickSource) {
  return createClickRecorder(source);
}

export const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export interface OpenOptions {
  method?: string;
  headers?: Record<string, string>;
  /** `request.cf`. */
  cf?: Record<string, unknown>;
  env?: Partial<AppEnv> | Record<string, unknown>;
  recorder: ReturnType<typeof createClickRecorder>;
}

/**
 * Opens a URL through the router with a test execution context, then waits for every
 * `waitUntil()` promise, so the click is written when this returns.
 */
export async function openLink(url: string, o: OpenOptions): Promise<Response> {
  const init = {
    method: o.method ?? "GET",
    headers: o.headers ?? {},
    redirect: "manual",
    ...(o.cf ? { cf: o.cf } : {}),
  } as RequestInit;
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(url, init),
    { ...env, ...o.env } as AppEnv,
    ctx,
    o.recorder,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** A BLOB value from D1 as bytes, or null when it is not a BLOB. */
export function blobBytes(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  return null;
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface StoredClick {
  domain_id: number;
  day: number;
  link_id: number;
  id: number;
  ts: number;
  referrer: string | null;
  referrer_host: string | null;
  country: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  is_bot: number;
  /** Hex text, or null. */
  visitor_hash: string | null;
  /** The targeting rule or A/B variant of the click (Phase 4), or null. */
  variant: string | null;
}

/** Every click row, oldest first, with the hash as hex text. */
export async function storedClicks(): Promise<StoredClick[]> {
  const rows = await env.DB.prepare("SELECT * FROM clicks ORDER BY ts, id").all<
    Record<string, unknown>
  >();
  return rows.results.map((r) => {
    const hash = blobBytes(r.visitor_hash);
    return { ...(r as unknown as StoredClick), visitor_hash: hash ? hex(hash) : null };
  });
}

/** The salts table: day and salt as hex. */
export async function storedSalts(): Promise<{ day: number; salt: string }[]> {
  const rows = await env.DB.prepare("SELECT day, salt FROM salts ORDER BY day").all<{
    day: number;
    salt: unknown;
  }>();
  return rows.results.map((r) => ({
    day: r.day,
    salt: hex(blobBytes(r.salt) ?? new Uint8Array()),
  }));
}

export async function writeUsage(day: number) {
  return env.DB.prepare("SELECT * FROM write_usage WHERE day = ?").bind(day).first<{
    day: number;
    click_rows: number;
    import_rows: number;
    cron_rows: number;
    api_rows: number;
    attempt_rows: number;
    clicks_stopped: number;
  }>();
}

/** Hooks for `wrapDb()`. `index` counts the statements in the order of `prepare()`. */
export interface DbHooks {
  onPrepare?(sql: string, index: number): void;
  /** Runs before `first`, `run`, `all`, and `raw` of a statement. */
  beforeRun?(sql: string, index: number): Promise<void> | void;
  beforeBatch?(sql: string[]): Promise<void> | void;
  /** A test double: a statement of a batch for which this returns one is replaced by it. */
  replaceInBatch?(sql: string): D1PreparedStatement | null;
}

/**
 * A D1 binding that calls the hooks for each statement and each batch. `exec` throws.
 * Statements stay real D1 statements for `batch()`.
 *
 * A session of the public reads (`withSession()`, src/db/replica.ts) goes through the same
 * hooks, with the same count of statements. Its results get `meta.served_by_primary = true`
 * where D1 left the value out (`stampPrimary()` of ./trips.ts), so the local D1 answers as a
 * database without replicas.
 */
export function wrapDb(db: D1Database, hooks: DbHooks): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const sqlOf = new WeakMap<object, string>();
  let count = 0;

  const wrapStatement = (s: D1PreparedStatement, sql: string, index: number, session: boolean) => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrapStatement(target.bind(...args), sql, index, session);
        }
        if (prop === "first" || prop === "run" || prop === "all" || prop === "raw") {
          return async (...args: unknown[]) => {
            await hooks.beforeRun?.(sql, index);
            const method = target[prop] as (...a: unknown[]) => Promise<unknown>;
            const result = await method.apply(target, args);
            return session ? stampPrimary(result) : result;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    sqlOf.set(proxy, sql);
    return proxy;
  };

  /** `prepare` and `batch` of a binding or a session, through the hooks. */
  const reader = (target: Pick<D1Database, "prepare" | "batch">, session: boolean) => ({
    prepare: (sql: string) => {
      const index = count++;
      hooks.onPrepare?.(sql, index);
      return wrapStatement(target.prepare(sql), sql, index, session);
    },
    batch: async (statements: D1PreparedStatement[]) => {
      await hooks.beforeBatch?.(statements.map((s) => sqlOf.get(s) ?? ""));
      const results = await target.batch(
        statements.map((s) => hooks.replaceInBatch?.(sqlOf.get(s) ?? "") ?? real.get(s) ?? s),
      );
      return session ? results.map((r) => stampPrimary(r)) : results;
    },
  });

  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare" || prop === "batch") return reader(target, false)[prop];
      if (prop === "withSession") {
        return (constraint?: string) => {
          const session = target.withSession(constraint);
          return { ...reader(session, true), getBookmark: () => session.getBookmark() };
        };
      }
      if (prop === "exec") {
        return () => {
          throw new Error("exec is not used");
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
