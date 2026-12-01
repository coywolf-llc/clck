import { all, first } from "./query";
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
