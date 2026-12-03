/**
 * D1 read replicas for the public reads (spec section 8, AGENTS.md).
 *
 * A read replica answers only through a session of the Sessions API. Without one, every query
 * goes to the primary database. This is the only file in `src/` that names `withSession`, and
 * only the public reads of a visitor use it: the redirect lookup, the 404 page, and the root
 * of a domain. Writes, and the reads of the admin, the APIs, sign-in, and the daily jobs, stay
 * on the D1 binding itself, so they always read and write the primary.
 *
 * With read replication off, a session works too, and the primary answers every query.
 */

/**
 * The part of D1 that a public read needs: `prepare` and `batch`. A session has both, and so
 * does the D1 binding. `run()` of src/db/query.ts takes the binding only, so a write through a
 * session is a type error.
 */
export type Reader = Pick<D1Database, "prepare" | "batch">;

/**
 * A reader whose first query may go to the nearest replica (or to the primary). The later
 * queries of the same session see at least what the first one saw. Make one for each request
 * and use it for every public read of that request.
 */
export function replicaReader(db: D1Database): Reader {
  return db.withSession("first-unconstrained");
}

/**
 * True when D1 says that the primary answered. D1 sets `served_by_primary` on every answer of
 * a deployed Worker. A missing value counts as an answer of a replica, so it leads to a second
 * read on the primary, never to a stale answer.
 */
export function fromPrimary(meta: { served_by_primary?: boolean } | null | undefined): boolean {
  return meta?.served_by_primary === true;
}
