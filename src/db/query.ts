/**
 * A small wrapper around D1 prepared statements.
 *
 * Rules for every file in src/db/:
 * - SQL is written by hand, in one string per statement.
 * - A statement on a domain table (see DOMAIN_TABLES) filters by, or inserts, domain_id.
 *   A test (test/node/db-scope.test.ts) reads the SQL strings and checks this.
 * - A statement that must not filter by domain_id carries the comment
 *   `-- no-domain-filter: <reason>` inside the SQL string.
 */

import type { Reader } from "./replica";

export type Param = string | number | null | ArrayBuffer | Uint8Array;

export { DOMAIN_TABLES } from "../../shared/domain-tables";

/**
 * `stmt`, `first`, and `all` take a `Reader`: the D1 binding, or a session of the public reads
 * (src/db/replica.ts). `run` takes the binding only, so no write goes through a session.
 */
export function stmt(db: Reader, sql: string, ...params: Param[]): D1PreparedStatement {
  return db.prepare(sql).bind(...params);
}

export async function first<T>(db: Reader, sql: string, ...params: Param[]): Promise<T | null> {
  return stmt(db, sql, ...params).first<T>();
}

export async function all<T>(db: Reader, sql: string, ...params: Param[]): Promise<T[]> {
  const result = await stmt(db, sql, ...params).all<T>();
  return result.results;
}

export async function run(db: D1Database, sql: string, ...params: Param[]): Promise<D1Result> {
  return stmt(db, sql, ...params).run();
}

/** True when a D1 error is a UNIQUE constraint failure. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
