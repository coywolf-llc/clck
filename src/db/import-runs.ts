import { openRunStatement } from "../../shared/importers/sql";
import type { YourlsConvert } from "../../shared/importers/yourls/keywords";
import { all, first } from "./query";
import type { ImportRunRow } from "./types";

/*
 * import_runs (migrations/0006_import_runs.sql): one row for each import of a domain. The
 * statements that write imports are in shared/importers/sql.ts. These are the reads of the
 * admin.
 */

/** The runs of a domain, newest first. */
export function listImportRuns(
  db: D1Database,
  domainId: number,
  limit = 20,
): Promise<ImportRunRow[]> {
  return all<ImportRunRow>(
    db,
    `SELECT * FROM import_runs WHERE domain_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    domainId,
    limit,
  );
}

export function findImportRun(
  db: D1Database,
  domainId: number,
  runId: number,
): Promise<ImportRunRow | null> {
  return first<ImportRunRow>(
    db,
    "SELECT * FROM import_runs WHERE domain_id = ? AND id = ?",
    domainId,
    runId,
  );
}

/** The open run of a domain with this fingerprint: the run to resume. */
export function findOpenRun(
  db: D1Database,
  domainId: number,
  fingerprint: string,
): Promise<ImportRunRow | null> {
  // The same statement as the command-line importer (shared/importers/sql.ts).
  const s = openRunStatement(domainId, fingerprint);
  return first<ImportRunRow>(db, s.sql, ...s.params);
}

/** The domain's `import_fingerprint`: the import whose numbers it holds, `clearing`, or null. */
export async function importHolder(db: D1Database, domainId: number): Promise<string | null> {
  const row = await first<{ value: string }>(
    db,
    "SELECT value FROM settings WHERE domain_id = ? AND key = 'import_fingerprint'",
    domainId,
  );
  return row?.value ?? null;
}

/** YOURLS keyword numbers that an import stored for the domain (Q54), or null. */
export interface YourlsReservation {
  nextId: bigint;
  convert: YourlsConvert;
}

export async function yourlsReservation(
  db: D1Database,
  domainId: number,
): Promise<YourlsReservation | null> {
  const rows = await all<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM settings
     WHERE domain_id = ? AND key IN ('yourls_next_id', 'yourls_convert')`,
    domainId,
  );
  const next = rows.find((r) => r.key === "yourls_next_id")?.value ?? "";
  const convert = rows.find((r) => r.key === "yourls_convert")?.value;
  if (!/^\d{1,30}$/.test(next)) return null;
  return { nextId: BigInt(next), convert: convert === "62" ? 62 : 36 };
}
