import { all, first, type Param, stmt } from "./query";
import type { LinkRow, LinkSource, QueryMode, StatusCode } from "./types";

export interface NewLink {
  slug: string;
  destination: string;
  title: string | null;
  status_code: StatusCode;
  query_mode: QueryMode;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  utm_extra: string | null;
  note: string | null;
  source: LinkSource;
  external_key: string | null;
  created_by: number | null;
}

export function findLinkById(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<LinkRow | null> {
  return first<LinkRow>(
    db,
    "SELECT * FROM links WHERE domain_id = ? AND id = ? AND deleted_at IS NULL",
    domainId,
    id,
  );
}

/** Any link with this slug on the domain, deleted or not. */
export function findLinkBySlug(
  db: D1Database,
  domainId: number,
  slug: string,
): Promise<LinkRow | null> {
  return first<LinkRow>(db, "SELECT * FROM links WHERE domain_id = ? AND slug = ?", domainId, slug);
}

/** Any link with this external key on the domain, deleted or not. */
export function findLinkByExternalKey(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<LinkRow | null> {
  return first<LinkRow>(
    db,
    "SELECT * FROM links WHERE domain_id = ? AND external_key = ?",
    domainId,
    key,
  );
}

/**
 * Inserts a link, its `link_totals` row, and its tags in one batch (one transaction).
 * Throws a UNIQUE error when the slug or the external key is taken.
 */
export async function insertLink(
  db: D1Database,
  domainId: number,
  link: NewLink,
  tags: string[],
  now: number,
): Promise<LinkRow> {
  const insert = stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, note, source,
       external_key, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    domainId,
    link.slug,
    link.destination,
    link.title,
    link.status_code,
    link.query_mode,
    link.utm_source,
    link.utm_medium,
    link.utm_campaign,
    link.utm_term,
    link.utm_content,
    link.utm_extra,
    link.note,
    link.source,
    link.external_key,
    link.created_by,
    now,
    now,
  );
  const tagInserts = tags.map((tag) =>
    stmt(
      db,
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, ? FROM links WHERE domain_id = ? AND slug = ?`,
      tag,
      domainId,
      link.slug,
    ),
  );
  // Every link has a `link_totals` row from the start, so the order "Clicks, all time"
  // (Q52) can walk its index. A row that is there already belongs to no link that exists
  // (the link was just made), so it starts again from 0.
  const totals = stmt(
    db,
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT domain_id, id, imported_click_offset FROM links WHERE domain_id = ? AND slug = ?
     ON CONFLICT (domain_id, link_id) DO UPDATE SET clicks = 0, bots = 0, imported = 0,
       imported_bots = 0, sort_clicks = excluded.sort_clicks`,
    domainId,
    link.slug,
  );
  const [result] = await db.batch<LinkRow>([insert, totals, ...tagInserts]);
  const row = result?.results[0];
  if (!row) throw new Error("The link was not saved.");
  return row;
}

export interface LinkChanges {
  destination?: string;
  title?: string | null;
  status_code?: StatusCode;
  query_mode?: QueryMode;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  utm_extra?: string | null;
  note?: string | null;
}

const CHANGE_COLUMNS = [
  "destination",
  "title",
  "status_code",
  "query_mode",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_extra",
  "note",
] as const;

/**
 * Updates a link, its tags (when `tags` is given), and the destination history
 * (when the destination changes), in one batch. Every statement checks that the link
 * is not deleted, so nothing is written for a link that was deleted after it was read.
 */
export async function updateLink(
  db: D1Database,
  domainId: number,
  before: LinkRow,
  changes: LinkChanges,
  tags: string[] | undefined,
  changedBy: number | null,
  source: LinkSource,
  now: number,
): Promise<LinkRow | null> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const col of CHANGE_COLUMNS) {
    if (changes[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(changes[col] ?? null);
    }
  }
  sets.push("updated_at = ?");
  params.push(now);
  const statements: D1PreparedStatement[] = [];
  if (changes.destination !== undefined) {
    // Runs before the UPDATE and records the destination that the row has now, so two
    // changes at the same time do not both record the same old destination.
    statements.push(
      stmt(
        db,
        `INSERT INTO destination_history (domain_id, link_id, destination, changed_by, source, changed_at)
         SELECT domain_id, id, destination, ?, ?, ? FROM links
         WHERE domain_id = ? AND id = ? AND deleted_at IS NULL AND destination <> ?`,
        changedBy,
        source,
        now,
        domainId,
        before.id,
        changes.destination,
      ),
    );
  }
  const updateIndex = statements.length;
  statements.push(
    stmt(
      db,
      `UPDATE links SET ${sets.join(", ")}
       WHERE domain_id = ? AND id = ? AND deleted_at IS NULL RETURNING *`,
      ...params,
      domainId,
      before.id,
    ),
  );
  if (tags !== undefined) {
    statements.push(
      stmt(
        db,
        `DELETE FROM link_tags WHERE domain_id = ? AND link_id = ?
           AND EXISTS (SELECT 1 FROM links WHERE domain_id = ? AND id = ? AND deleted_at IS NULL)`,
        domainId,
        before.id,
        domainId,
        before.id,
      ),
    );
    for (const tag of tags) {
      statements.push(
        stmt(
          db,
          `INSERT INTO link_tags (domain_id, link_id, tag)
           SELECT domain_id, id, ? FROM links
           WHERE domain_id = ? AND id = ? AND deleted_at IS NULL`,
          tag,
          domainId,
          before.id,
        ),
      );
    }
  }
  const results = await db.batch<LinkRow>(statements);
  return results[updateIndex]?.results[0] ?? null;
}

/** Soft delete. Returns false when there is no such link on the domain. */
export async function softDeleteLink(
  db: D1Database,
  domainId: number,
  id: number,
  now: number,
): Promise<boolean> {
  const result = await stmt(
    db,
    "UPDATE links SET deleted_at = ?, updated_at = ? WHERE domain_id = ? AND id = ? AND deleted_at IS NULL",
    now,
    now,
    domainId,
    id,
  ).run();
  return result.meta.changes === 1;
}

export async function tagsForLinks(
  db: D1Database,
  domainId: number,
  linkIds: number[],
): Promise<Map<number, string[]>> {
  const map = new Map<number, string[]>();
  if (linkIds.length === 0) return map;
  const rows = await all<{ link_id: number; tag: string }>(
    db,
    `SELECT t.link_id, t.tag FROM json_each(?2) j
     CROSS JOIN link_tags t
     WHERE +t.domain_id = ?1 AND t.link_id = j.value
     ORDER BY t.tag`,
    domainId,
    JSON.stringify(linkIds),
  );
  for (const r of rows) {
    const list = map.get(r.link_id) ?? [];
    list.push(r.tag);
    map.set(r.link_id, list);
  }
  return map;
}

export interface ListFilter {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  /** Rows older than this position (created_at, id). For the order "newest". */
  before?: { createdAt: number; id: number } | undefined;
  /** Rows after this position (all-time clicks, id). For the order "clicks". */
  afterClicks?: { clicks: number; id: number } | undefined;
  limit: number;
}

/** Escapes LIKE wildcards. Used with ESCAPE '\'. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The conditions of a filter (search, source, campaign, tag) on `links`, without the position. */
function filterWhere(f: ListFilter): { where: string[]; params: Param[] } {
  const where: string[] = [];
  const params: Param[] = [];
  if (f.q) {
    const p = likePattern(f.q);
    where.push(
      `(slug LIKE ? ESCAPE '\\' OR destination LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
        OR utm_campaign LIKE ? ESCAPE '\\' OR utm_source LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    );
    params.push(p, p, p, p, p, p);
  }
  if (f.source) {
    where.push("source = ?");
    params.push(f.source);
  }
  if (f.campaign) {
    where.push("utm_campaign = ?");
    params.push(f.campaign);
  }
  if (f.tag) {
    // One search of the primary key of `link_tags` (`link_id`, `tag`) for each link that the
    // list reaches. `id IN (SELECT link_id … WHERE tag = ?)` with the domain of the outer
    // link is a correlated list: SQLite builds it again for each link, from the index on
    // (`domain_id`, `tag`), so it read every row of the tag once for each link: 6.4 million
    // rows for one page on a domain with 5,000 links and 2,500 links with the tag. The `+`
    // keeps SQLite off that index.
    where.push(
      `EXISTS (SELECT 1 FROM link_tags lt
               WHERE lt.link_id = links.id AND lt.tag = ? AND +lt.domain_id = links.domain_id)`,
    );
    params.push(f.tag);
  }
  return { where, params };
}

/** Links of one domain, newest first. Returns `limit + 1` rows so the caller can tell if more exist. */
export function listLinks(db: D1Database, domainId: number, f: ListFilter): Promise<LinkRow[]> {
  const { where, params } = filterWhere(f);
  if (f.before) {
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(f.before.createdAt, f.before.createdAt, f.before.id);
  }
  return all<LinkRow>(
    db,
    `SELECT * FROM links WHERE domain_id = ? AND deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    domainId,
    ...params,
    f.limit + 1,
  );
}

/**
 * Inserts the `link_totals` row of links that have none, for links made at or after
 * `since`, at most `limit` links. Every link gets its row with the link (see
 * `insertLink`). Only a Worker from before `link_totals_sort` (migration 0004) makes a
 * link without one: during an update, the old Worker still runs between the migration and
 * the deploy. Such a link is missing from the order "Clicks, all time" until this runs.
 *
 * For each domain it walks `links_domain_created` from the newest link down to `since`.
 * A new row starts at the YOURLS offset of the link: a link with no row has no rolled-up
 * clicks, because the rollup makes the row. Each insert writes 2 rows (the row and its
 * index row).
 */
export function insertMissingLinkTotals(
  db: D1Database,
  since: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT l.domain_id, l.id, l.imported_click_offset
     FROM domains d
     JOIN links l ON l.domain_id = d.id AND l.created_at >= ?1
     WHERE NOT EXISTS (SELECT 1 FROM link_totals t
                       WHERE t.domain_id = l.domain_id AND t.link_id = l.id)
     LIMIT ?2
     ON CONFLICT (domain_id, link_id) DO NOTHING`,
    since,
    limit,
  );
}

/**
 * `link_totals.sort_clicks` is the all-time clicks of a link for the order "Clicks, all
 * time" (Q52): the YOURLS offset and the live and imported clicks up to the last rollup.
 * Clicks of the days that are not rolled up yet (today) are not in the order.
 */
export type LinkRowWithClicks = LinkRow & { sort_clicks: number };

/**
 * Links of one domain, most all-time clicks first (Q52, changed by the owner: with an
 * index). Every link has a `link_totals` row, and the query walks the index
 * `link_totals_sort (domain_id, sort_clicks DESC, link_id DESC)` from the cursor, so a page
 * reads about `limit` index rows and `limit` links, not every link of the domain. `CROSS
 * JOIN` keeps `link_totals` as the outer table, so SQLite never sorts in a temporary B-tree.
 * Deleted links and the filters are checked on each link that the walk reaches. Returns
 * `limit + 1` rows.
 */
export function listLinksByClicks(
  db: D1Database,
  domainId: number,
  f: ListFilter,
): Promise<LinkRowWithClicks[]> {
  const { where, params } = filterWhere(f);
  if (f.afterClicks) {
    // A row value, so the index search starts at the cursor.
    where.push("(t.sort_clicks, t.link_id) < (?, ?)");
    params.push(f.afterClicks.clicks, f.afterClicks.id);
  }
  // The filters name the columns of `links` without a table name. `link_totals` has none
  // of these names except `domain_id`, which is always written with its table here.
  return all<LinkRowWithClicks>(
    db,
    `SELECT links.*, t.sort_clicks
     FROM link_totals t
     CROSS JOIN links ON links.domain_id = t.domain_id AND links.id = t.link_id
     WHERE t.domain_id = ? AND links.deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY t.sort_clicks DESC, t.link_id DESC LIMIT ?`,
    domainId,
    ...params,
    f.limit + 1,
  );
}

/** Values used before for one UTM field on a domain, most used first (for suggestions). */
export async function utmValues(
  db: D1Database,
  domainId: number,
  field: "source" | "medium" | "campaign" | "term" | "content",
): Promise<string[]> {
  const column = `utm_${field}`;
  const rows = await all<{ v: string }>(
    db,
    `SELECT ${column} AS v FROM links
     WHERE domain_id = ? AND deleted_at IS NULL AND ${column} IS NOT NULL
     GROUP BY ${column} ORDER BY COUNT(*) DESC, ${column} LIMIT 50`,
    domainId,
  );
  return rows.map((r) => r.v);
}

export type LinkWithHost = LinkRow & { hostname: string };

/** The read-only "All domains" list: links of the user's domains, newest first. */
export function listAllDomainLinks(
  db: D1Database,
  f: {
    /** A user who is not the owner: only the domains with a membership (Q44). Null: all. */
    memberOf: number | null;
    q?: string | undefined;
    before?: { createdAt: number; id: number } | undefined;
    limit: number;
  },
): Promise<LinkWithHost[]> {
  const where: string[] = [];
  const params: Param[] = [];
  if (f.memberOf !== null) {
    where.push("l.domain_id IN (SELECT ud.domain_id FROM user_domains ud WHERE ud.user_id = ?)");
    params.push(f.memberOf);
  }
  if (f.q) {
    const p = likePattern(f.q);
    where.push(
      "(l.slug LIKE ? ESCAPE '\\' OR l.destination LIKE ? ESCAPE '\\' OR l.title LIKE ? ESCAPE '\\')",
    );
    params.push(p, p, p);
  }
  if (f.before) {
    where.push("(l.created_at < ? OR (l.created_at = ? AND l.id < ?))");
    params.push(f.before.createdAt, f.before.createdAt, f.before.id);
  }
  params.push(f.limit + 1);
  return all<LinkWithHost>(
    db,
    `SELECT l.*, d.hostname FROM links l JOIN domains d ON d.id = l.domain_id
     WHERE l.deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY l.created_at DESC, l.id DESC LIMIT ?`,
    ...params,
  );
}
