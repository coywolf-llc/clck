import { env } from "cloudflare:test";
import { wrapDb } from "./clicks";

/** Helpers for the tests of channel links and groups (docs/plan-phase-3.md, Task 3). */

export interface SeedChannel {
  key: string;
  source: string;
  medium?: string | null;
  suffix: string;
}

/** Inserts channels of a domain. */
export async function seedChannels(domainId: number, channels: SeedChannel[]): Promise<void> {
  const now = Date.now();
  await env.DB.batch(
    channels.map((c, i) =>
      env.DB.prepare(
        `INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(domainId, c.key, c.key, c.source, c.medium ?? null, c.suffix, i, now),
    ),
  );
}

/** Inserts a UTM template and returns its ID. */
export async function seedTemplate(
  domainId: number,
  name: string,
  utm: Partial<Record<"source" | "medium" | "campaign" | "term" | "content", string>>,
  extra: Record<string, string> | null = null,
): Promise<number> {
  const now = Date.now();
  const id = await env.DB.prepare(
    `INSERT INTO utm_templates (domain_id, name, source, medium, campaign, term, content, extra,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      domainId,
      name,
      utm.source ?? null,
      utm.medium ?? null,
      utm.campaign ?? null,
      utm.term ?? null,
      utm.content ?? null,
      extra ? JSON.stringify(extra) : null,
      now,
      now,
    )
    .first<number>("id");
  if (!id) throw new Error("seedTemplate failed");
  return id;
}

/** True for a batch that writes: one of its statements starts with INSERT, UPDATE, or DELETE. */
function writes(sql: string[]): boolean {
  return sql.some((s) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(s));
}

/**
 * A D1 binding whose first write batch waits until `release()`. Reads go on. So two requests
 * can both read before either writes: a test starts both, waits for `atWrite` of each, and
 * then releases them in the order it wants. Later write batches (a second round) are not
 * held.
 */
export function heldWrites(db: D1Database = env.DB): {
  db: D1Database;
  atWrite: Promise<void>;
  release: () => void;
  /** The write batches that were sent, held or not. */
  writeBatches: () => number;
} {
  let sent = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const atWrite = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let held = false;
  const wrapped = wrapDb(db, {
    beforeBatch: async (sql) => {
      if (!writes(sql)) return;
      sent += 1;
      if (held) return;
      held = true;
      reached();
      await gate;
    },
  });
  return { db: wrapped, atWrite, release, writeBatches: () => sent };
}

/**
 * A D1 binding that adds up `meta.rows_written` of every batch, and counts the D1 calls (a
 * batch or a statement call is one).
 */
export function countingDb(db: D1Database = env.DB): {
  db: D1Database;
  written: () => number;
  calls: () => number;
} {
  let written = 0;
  let calls = 0;
  const wrapped = wrapDb(db, {
    beforeRun: () => {
      calls += 1;
    },
    beforeBatch: () => {
      calls += 1;
    },
  });
  // The batch results carry `meta.rows_written`.
  const counted = new Proxy(wrapped, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          for (const r of results) written += r.meta.rows_written ?? 0;
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: counted, written: () => written, calls: () => calls };
}

/** The number of rows of a table on a domain. */
export async function rowCount(table: string, domainId: number): Promise<number> {
  return (
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE domain_id = ?`)
      .bind(domainId)
      .first<number>("n")) ?? 0
  );
}

/** The rows of the four tables that a request with channels writes, for a domain. */
export async function linkTableCounts(domainId: number): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ["links", "destination_groups", "link_totals", "link_tags"]) {
    out[t] = await rowCount(t, domainId);
  }
  return out;
}
