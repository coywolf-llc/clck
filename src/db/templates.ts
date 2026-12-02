import type { Utm } from "../../shared/utm";
import { all, first, type Param, run, stmt } from "./query";
import type { UtmTemplateRow } from "./types";

/** The UTM templates of one domain, by name. */
export function listTemplates(db: D1Database, domainId: number): Promise<UtmTemplateRow[]> {
  return all<UtmTemplateRow>(
    db,
    "SELECT * FROM utm_templates WHERE domain_id = ? ORDER BY name COLLATE NOCASE, id",
    domainId,
  );
}

export function findTemplate(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<UtmTemplateRow | null> {
  return first<UtmTemplateRow>(
    db,
    "SELECT * FROM utm_templates WHERE domain_id = ? AND id = ?",
    domainId,
    id,
  );
}

/** The templates of a domain with these IDs, for a batch. */
export function templatesByIdStatement(
  db: D1Database,
  domainId: number,
  ids: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT t.* FROM json_each(?2) j
     CROSS JOIN utm_templates t
     WHERE t.domain_id = ?1 AND t.id = j.value`,
    domainId,
    JSON.stringify(ids),
  );
}

/** The UTM values of a template row. A value can hold `{slug}` (Q75). */
export function templateUtm(row: UtmTemplateRow): Utm {
  let extra: Record<string, string> = {};
  if (row.extra) {
    try {
      extra = JSON.parse(row.extra) as Record<string, string>;
    } catch {
      extra = {};
    }
  }
  return {
    source: row.source,
    medium: row.medium,
    campaign: row.campaign,
    term: row.term,
    content: row.content,
    extra,
  };
}

/** The template columns of UTM values. Custom parameters are JSON, or NULL when empty. */
export function templateUtmColumns(utm: Utm) {
  return {
    source: utm.source,
    medium: utm.medium,
    campaign: utm.campaign,
    term: utm.term,
    content: utm.content,
    extra: Object.keys(utm.extra).length > 0 ? JSON.stringify(utm.extra) : null,
  };
}

export interface NewTemplate {
  name: string;
  utm: Utm;
  channels: string[];
  createdBy: number | null;
}

/**
 * Makes a template, but only while the domain has fewer than `max` templates. The count is
 * read inside the statement, so two requests at the same time cannot pass the limit.
 * Returns null when the limit is reached. Throws a UNIQUE error when the domain has a
 * template with the same name (without case).
 */
export function insertTemplate(
  db: D1Database,
  domainId: number,
  t: NewTemplate,
  max: number,
  now: number,
): Promise<UtmTemplateRow | null> {
  const c = templateUtmColumns(t.utm);
  return first<UtmTemplateRow>(
    db,
    `INSERT INTO utm_templates (domain_id, name, source, medium, campaign, term, content, extra,
       channels, created_by, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11
     WHERE (SELECT COUNT(*) FROM utm_templates n WHERE n.domain_id = ?1) < ?12
     RETURNING *`,
    domainId,
    t.name,
    c.source,
    c.medium,
    c.campaign,
    c.term,
    c.content,
    c.extra,
    JSON.stringify(t.channels),
    t.createdBy,
    now,
    max,
  );
}

/** The columns of a template that a change can set. */
export type TemplateChanges = Partial<
  Pick<
    UtmTemplateRow,
    "name" | "source" | "medium" | "campaign" | "term" | "content" | "extra" | "channels"
  >
>;

const CHANGE_COLUMNS = [
  "name",
  "source",
  "medium",
  "campaign",
  "term",
  "content",
  "extra",
  "channels",
] as const;

/**
 * Changes only the given columns of one template, so a change at the same time to another
 * column is kept. Returns the row, or null when there is no such template. Throws a
 * UNIQUE error when the new name is taken. Links that exist do not change.
 */
export function updateTemplate(
  db: D1Database,
  domainId: number,
  id: number,
  changes: TemplateChanges,
  now: number,
): Promise<UtmTemplateRow | null> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const col of CHANGE_COLUMNS) {
    if (changes[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(changes[col] ?? null);
    }
  }
  if (sets.length === 0) return findTemplate(db, domainId, id);
  return first<UtmTemplateRow>(
    db,
    `UPDATE utm_templates SET ${sets.join(", ")}, updated_at = ?
     WHERE domain_id = ? AND id = ? RETURNING *`,
    ...params,
    now,
    domainId,
    id,
  );
}

/** Deletes one template. Links that exist stay as they are. False when there was none. */
export async function deleteTemplate(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<boolean> {
  const result = await run(
    db,
    "DELETE FROM utm_templates WHERE domain_id = ? AND id = ?",
    domainId,
    id,
  );
  return result.meta.changes > 0;
}
