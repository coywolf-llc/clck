import {
  type EventField,
  linksCreatedStatement,
  linksDeletedStatement,
  linksUpdatedStatement,
} from "../webhooks/events";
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
 * The insert of one link, with its group when it has one (a new main link with channel
 * links, whose group row is in the same batch). Returns the row.
 */
export function insertLinkStatement(
  db: D1Database,
  domainId: number,
  link: NewLink,
  now: number,
  groupId: number | null = null,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, note, source,
       external_key, created_by, created_at, updated_at, group_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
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
    groupId,
  );
}

/**
 * Inserts a link, its `link_totals` row, its tags, and the outbox rows of its `links.created`
 * event (one for each webhook with the event, Q84) in one batch (one transaction). Throws a
 * UNIQUE error when the slug or the external key is taken. `outbox` is the number of outbox
 * rows: the caller starts their delivery after the response.
 */
export async function insertLink(
  db: D1Database,
  domainId: number,
  link: NewLink,
  tags: string[],
  now: number,
  eventId: number,
): Promise<{ link: LinkRow; outbox: number }> {
  const insert = insertLinkStatement(db, domainId, link, now);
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
  const outbox = linksCreatedStatement(db, domainId, [{ id: eventId, slugs: [link.slug] }], now);
  const results = await db.batch<LinkRow>([insert, totals, ...tagInserts, outbox]);
  const row = results[0]?.results[0];
  if (!row) throw new Error("The link was not saved.");
  return { link: row, outbox: results[results.length - 1]?.meta.changes ?? 0 };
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
 * The IDs of the link `?2` of the domain `?1` and of every link of its group, deleted ones
 * too. No ID when the link is deleted or gone.
 *
 * The statements that use it name their rows by ID (`id IN (...)`, with `+domain_id`), so
 * SQLite finds each row by its primary key. With `domain_id = ?1 AND (id = ?2 OR group_id =
 * (...))` it walked the index on `domain_id` and read every link of the domain (measured:
 * 5,007 rows for one link on a domain with 5,000 links, now 4). `CROSS JOIN` keeps the link
 * as the outer table, and the group is read from the index `links_group_channel`.
 */
const GROUP_OF_LINK = `
  SELECT g.id FROM links g WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
  UNION
  SELECT l.id FROM links g CROSS JOIN links l
  WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
    AND l.domain_id = ?1 AND l.group_id = g.group_id`;

/**
 * Updates a link, its tags (when `tags` is given), and the destination history (when the
 * destination changes), in one batch. Every statement checks that the link is not deleted,
 * so nothing is written for a link that was deleted after it was read. Only the ID of the
 * link that was read is used: no statement binds another value of that row.
 *
 * A destination change runs the same statements for every link, in a group or not
 * (docs/plan-phase-3.md, "Groups", Q77). The group of the link is read inside each
 * statement, by sub-select from the link row, so a group that another request made after
 * the read is seen:
 *
 * 1. One history row for the link and for each other link of its group that is not
 *    deleted and whose destination changes, with the destination before the change.
 * 2. The new destination on the link and on every link of its group, deleted ones too, so
 *    every link of a group always has the group's destination (Q72).
 * 3. The new destination on the group row. No row for a link without a group.
 * 4. The other fields on the one link.
 *
 * The `links.updated` outbox statement (Q84) runs first, so it reads the link before the
 * change: one event for every link of the group when the destination moves (`event.others`
 * names the other fields that change). Returns the link after the change, or null, and the
 * number of outbox rows.
 */
export async function updateLinkWithEvent(
  db: D1Database,
  domainId: number,
  link: Pick<LinkRow, "id">,
  changes: LinkChanges,
  tags: string[] | undefined,
  changedBy: number | null,
  source: LinkSource,
  now: number,
  event: { id: number; others: EventField[] } | null,
): Promise<{ link: LinkRow | null; outbox: number }> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const col of CHANGE_COLUMNS) {
    if (col === "destination") continue;
    if (changes[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(changes[col] ?? null);
    }
  }
  sets.push("updated_at = ?");
  params.push(now);
  const statements: D1PreparedStatement[] = [];
  if (event) {
    statements.push(
      linksUpdatedStatement(
        db,
        domainId,
        event.id,
        link.id,
        changes.destination ?? null,
        event.others,
        now,
      ),
    );
  }
  if (changes.destination !== undefined) {
    // Runs before the UPDATE and records the destination that each row has now, so two
    // changes at the same time do not both record the same old destination.
    statements.push(
      stmt(
        db,
        `INSERT INTO destination_history (domain_id, link_id, destination, changed_by, source, changed_at)
         SELECT domain_id, id, destination, ?4, ?5, ?6 FROM links
         WHERE +domain_id = ?1 AND deleted_at IS NULL AND destination <> ?3
           AND id IN (${GROUP_OF_LINK})`,
        domainId,
        link.id,
        changes.destination,
        changedBy,
        source,
        now,
      ),
      stmt(
        db,
        `UPDATE links SET destination = ?3, updated_at = ?4
         WHERE +domain_id = ?1 AND destination <> ?3
           AND id IN (${GROUP_OF_LINK})`,
        domainId,
        link.id,
        changes.destination,
        now,
      ),
      stmt(
        db,
        `UPDATE destination_groups SET destination = ?3, updated_at = ?4
         WHERE domain_id = ?1 AND destination <> ?3
           AND id = (SELECT g.group_id FROM links g
                     WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL)`,
        domainId,
        link.id,
        changes.destination,
        now,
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
      link.id,
    ),
  );
  if (tags !== undefined) {
    // `+domain_id` keeps SQLite on the primary key (`link_id`, `tag`). With the index on
    // (`domain_id`, `tag`) the delete read every tag of the domain (`tagsForLinks()`).
    statements.push(
      stmt(
        db,
        `DELETE FROM link_tags WHERE +domain_id = ? AND link_id = ?
           AND EXISTS (SELECT 1 FROM links WHERE domain_id = ? AND id = ? AND deleted_at IS NULL)`,
        domainId,
        link.id,
        domainId,
        link.id,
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
          link.id,
        ),
      );
    }
  }
  const results = await db.batch<LinkRow>(statements);
  return {
    link: results[updateIndex]?.results[0] ?? null,
    outbox: event ? (results[0]?.meta.changes ?? 0) : 0,
  };
}

/** `updateLinkWithEvent()` without an event. Returns the link after the change, or null. */
export async function updateLink(
  db: D1Database,
  domainId: number,
  link: Pick<LinkRow, "id">,
  changes: LinkChanges,
  tags: string[] | undefined,
  changedBy: number | null,
  source: LinkSource,
  now: number,
): Promise<LinkRow | null> {
  const result = await updateLinkWithEvent(
    db,
    domainId,
    link,
    changes,
    tags,
    changedBy,
    source,
    now,
    null,
  );
  return result.link;
}

/** A link that a delete changed. */
export type DeletedLink = Pick<LinkRow, "id" | "slug" | "channel">;

/**
 * Soft delete (Q98). Deleting a main link also deletes its channel links, in one batch:
 *
 * 1. The channel links of the link's group, only when the link is a main link that is not
 *    deleted. The sub-select reads the main link, which this statement never changes, so
 *    the answer does not depend on the order in which SQLite visits the rows.
 * 2. The link itself.
 *
 * The `links.deleted` outbox statement (Q84) runs first, so it reads the links before the
 * delete: one event that names every link that this batch deletes.
 *
 * Deleting a channel link deletes only that link. Returns the deleted links, the link
 * first (an empty list when there is no such link on the domain), and the number of outbox
 * rows.
 */
export async function softDeleteLink(
  db: D1Database,
  domainId: number,
  id: number,
  now: number,
  eventId: number,
): Promise<{ links: DeletedLink[]; outbox: number }> {
  const [outbox, channels, link] = await db.batch<DeletedLink>([
    linksDeletedStatement(db, domainId, eventId, id, now),
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE domain_id = ?1 AND deleted_at IS NULL AND channel IS NOT NULL
         AND group_id = (SELECT g.group_id FROM links g
                         WHERE g.domain_id = ?1 AND g.id = ?2 AND g.channel IS NULL
                           AND g.deleted_at IS NULL)
       RETURNING id, slug, channel`,
      domainId,
      id,
      now,
    ),
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE domain_id = ?1 AND id = ?2 AND deleted_at IS NULL
       RETURNING id, slug, channel`,
      domainId,
      id,
      now,
    ),
  ]);
  const self = link?.results ?? [];
  if (self.length === 0) return { links: [], outbox: 0 };
  const others = [...(channels?.results ?? [])].sort((x, y) =>
    (x.channel ?? "").localeCompare(y.channel ?? ""),
  );
  return { links: [...self, ...others], outbox: outbox?.meta.changes ?? 0 };
}

/**
 * The tags of links, by link ID. The IDs are one JSON parameter, so a page of 100 links stays
 * under the 100 bound parameters that D1 allows for one statement. `+t.domain_id` keeps
 * SQLite on the primary key of `link_tags` (`link_id`, `tag`): with the index on
 * (`domain_id`, `tag`) it read every tag of the domain (measured: 10,000 rows for 50 links).
 */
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

/** The most links that one jump read of the command palette returns (Q89). */
export const JUMP_LIMIT = 8;

export type JumpLink = Pick<LinkRow, "id" | "slug" | "title" | "destination" | "channel">;

/**
 * The command palette (Q89): the links of a domain whose slug starts with `prefix`, in slug
 * order, at most `JUMP_LIMIT`. It is a range on the index `links_domain_slug`, so it reads
 * one row for each link that it returns (and each deleted link in the range), never the
 * whole domain. `prefix` has only slug characters (ASCII, `canStartSlug`), and `slug` has
 * the BINARY collation, so the range ends at the prefix with its last character one higher.
 */
export function jumpLinks(db: D1Database, domainId: number, prefix: string): Promise<JumpLink[]> {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return all<JumpLink>(
    db,
    `SELECT id, slug, title, destination, channel FROM links
     WHERE domain_id = ? AND slug >= ? AND slug < ? AND deleted_at IS NULL
     ORDER BY slug LIMIT ?`,
    domainId,
    prefix,
    end,
    JUMP_LIMIT,
  );
}

/**
 * Which links of groups a list shows: `all`, only main links and links without a group
 * (`fold`, the channel links are folded under their main link), or only channel links
 * (`only`).
 */
export type ChannelListMode = "all" | "fold" | "only";

export interface ListFilter {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  /** The links of one group. */
  group?: number | undefined;
  /** The channel links of one channel key. */
  channel?: string | undefined;
  /** Default `all`. */
  channels?: ChannelListMode | undefined;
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

/**
 * The conditions of a filter (search, source, campaign, tag, group, channel) on `links`,
 * without the position.
 */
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
  if (f.group !== undefined) {
    where.push("group_id = ?");
    params.push(f.group);
  }
  // `channel > ''` names the channel links as the partial index `links_channel` does
  // (migrations/0011), so SQLite can read them from it. A channel key is never empty.
  if (f.channel) {
    where.push("channel = ? AND channel > ''");
    params.push(f.channel);
  }
  if (f.channels === "fold") where.push("channel IS NULL");
  if (f.channels === "only") where.push("channel > ''");
  if (f.tag) {
    where.push(
      "id IN (SELECT link_id FROM link_tags WHERE domain_id = links.domain_id AND tag = ?)",
    );
    params.push(f.tag);
  }
  return { where, params };
}

/**
 * Links of one domain, newest first. Returns `limit + 1` rows so the caller can tell if more
 * exist.
 *
 * With a group filter the order is written `+created_at DESC, +id DESC`: SQLite then reads
 * the few links of the group from the index `links_group_channel` and sorts them. Without
 * the `+` it walked `links_domain_created` and read every link of the domain to find them
 * (measured: 5,003 rows for a group of 3 on a domain with 5,000 links, now 3).
 *
 * The channel filters use the partial index `links_channel` (migrations/0011), which has a
 * row for each channel link only (Phase 3 review, carried over to Phase 4):
 *
 * - `channel` (the links of one channel key): a range of the index, already in the order of
 *   the list. SQLite picks it by itself.
 * - `channels=only` (every channel link): the index is named (`INDEXED BY`), so SQLite reads
 *   the channel links of the domain and sorts them. On its own it walked
 *   `links_domain_created` and read every link of the domain to find a few channel links
 *   (measured: 5,006 rows for 4 channel links on a domain with 5,000 links).
 */
export function listLinks(db: D1Database, domainId: number, f: ListFilter): Promise<LinkRow[]> {
  const { where, params } = filterWhere(f);
  if (f.before) {
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(f.before.createdAt, f.before.createdAt, f.before.id);
  }
  const order = f.group === undefined ? "created_at DESC, id DESC" : "+created_at DESC, +id DESC";
  const onlyChannels = f.channels === "only" && f.group === undefined && !f.channel;
  const index = onlyChannels ? "INDEXED BY links_channel" : "";
  return all<LinkRow>(
    db,
    `SELECT * FROM links ${index} WHERE domain_id = ? AND deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY ${order} LIMIT ?`,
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
