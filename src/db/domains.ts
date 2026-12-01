import { all, first, stmt } from "./query";
import type { DomainRow } from "./types";

export function findDomainByHostname(db: D1Database, hostname: string): Promise<DomainRow | null> {
  return first<DomainRow>(db, "SELECT * FROM domains WHERE hostname = ?", hostname);
}

export function findDomainById(db: D1Database, id: number): Promise<DomainRow | null> {
  return first<DomainRow>(db, "SELECT * FROM domains WHERE id = ?", id);
}

export function listDomains(db: D1Database): Promise<DomainRow[]> {
  return all<DomainRow>(db, "SELECT * FROM domains ORDER BY is_primary DESC, hostname");
}

/** Up to 5 slugs on the domain that start with `prefix` (for the 404 page). */
export async function similarSlugs(
  db: D1Database,
  domainId: number,
  prefix: string,
): Promise<string[]> {
  // Slugs are ASCII letters, digits, "-", "_", and ".". "~" sorts after all of them,
  // so this is a range read on the (domain_id, slug) index.
  const rows = await all<{ slug: string }>(
    db,
    `SELECT slug FROM links
     WHERE domain_id = ? AND slug >= ? AND slug < ? AND deleted_at IS NULL
     ORDER BY slug LIMIT 5`,
    domainId,
    prefix,
    `${prefix}~`,
  );
  return rows.map((r) => r.slug);
}

/**
 * Statements that make `hostname` the primary domain (spec section 10, plan Q6): the
 * row is made when it does not exist, and any other primary row stops being primary.
 */
export function ensurePrimaryStatements(
  db: D1Database,
  hostname: string,
  now: number,
): D1PreparedStatement[] {
  return [
    stmt(db, "UPDATE domains SET is_primary = 0 WHERE is_primary = 1 AND hostname <> ?", hostname),
    stmt(
      db,
      `INSERT INTO domains (hostname, is_primary, created_at) VALUES (?, 1, ?)
       ON CONFLICT (hostname) DO UPDATE SET is_primary = 1`,
      hostname,
      now,
    ),
  ];
}

export async function ensurePrimaryDomain(
  db: D1Database,
  hostname: string,
  now = Date.now(),
): Promise<void> {
  if (!hostname) return;
  const row = await findDomainByHostname(db, hostname);
  if (row?.is_primary === 1) return;
  await db.batch(ensurePrimaryStatements(db, hostname, now));
}
