import { channelExternalKey } from "../../shared/link-rules";
import { all, stmt } from "./query";
import type { LinkRow, LinkSource } from "./types";

/*
 * Destination groups (docs/plan-phase-3.md, section 3, "Groups"): a main link and its
 * channel links share one destination. The rules for every statement here:
 *
 * - No statement binds a `group_id` or a destination that the request read before. The group
 *   of a link, its destination, and "this link has no group yet" are read inside the
 *   statement, by sub-select from the link row. A link is named by its ID or its slug, which
 *   never change. A new group ID is a random number that the request made itself.
 * - A statement that must not run on changed data is guarded by a gate statement that fails
 *   the batch, in the way of `gateStatement` in shared/importers/sql.ts: it tries to write a
 *   `write_usage` row with `clicks_stopped = 2`, which the CHECK of that column refuses, so
 *   D1 rolls back the whole batch. The caller reads again and classifies the failure. It
 *   never guesses from the error text.
 * - Every statement binds `domain_id`, so a link of one domain never joins a group of another.
 * - Lists of links are JSON text read with `json_each`. A statement that joins `json_each`
 *   with `links` uses `CROSS JOIN` with `json_each` as the outer table, so SQLite does not
 *   walk the links of the domain for each item.
 */

/** A channel link to make: its slug, its channel key, its external key, and its UTM values. */
export interface NewChannelLink {
  slug: string;
  channel: string;
  external_key: string | null;
  /** The channel's `utm_source`. */
  source: string;
  /** The channel's `utm_medium`, or null to keep the main link's medium. */
  medium: string | null;
}

/** A new group for a new main link. The main link is in the same batch. */
export function insertGroupStatement(
  db: D1Database,
  domainId: number,
  groupId: number,
  name: string,
  destination: string,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
    groupId,
    domainId,
    name,
    destination,
    now,
  );
}

/**
 * A new group for a main link that exists and has no group ("Add channel", or a publish
 * again with channels for a link that has none). Three statements for one batch:
 *
 * 1. The group row, with the slug and the destination of the link row, not of the request.
 *    Only while the link is a main link without a group and is not deleted.
 * 2. The link joins the group, only while it has no group.
 * 3. The gate: the batch fails unless the link now has this group. So when another request
 *    made a group first, or deleted the link, nothing of this batch is written.
 */
export function groupForMainStatements(
  db: D1Database,
  domainId: number,
  mainSlug: string,
  groupId: number,
  day: number,
  now: number,
): D1PreparedStatement[] {
  return [
    stmt(
      db,
      `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
       SELECT ?3, domain_id, slug, destination, ?4, ?4 FROM links
       WHERE domain_id = ?1 AND slug = ?2 AND group_id IS NULL AND channel IS NULL
         AND deleted_at IS NULL`,
      domainId,
      mainSlug,
      groupId,
      now,
    ),
    stmt(
      db,
      `UPDATE links SET group_id = ?3
       WHERE domain_id = ?1 AND slug = ?2 AND group_id IS NULL AND channel IS NULL
         AND deleted_at IS NULL`,
      domainId,
      mainSlug,
      groupId,
    ),
    stmt(
      db,
      `INSERT INTO write_usage (day, clicks_stopped)
       SELECT ?4, 2
       WHERE NOT EXISTS (SELECT 1 FROM links m
                         WHERE m.domain_id = ?1 AND m.slug = ?2 AND m.group_id = ?3)`,
      domainId,
      mainSlug,
      groupId,
      day,
    ),
  ];
}

/**
 * The channel links of one main link, in one statement. Each link takes its group and its
 * destination from the main link row inside the insert, never from the request. Its other
 * values (title, status code, query mode, and the UTM values other than source and medium)
 * are those of the main link. The channel sets `utm_source`, and `utm_medium` when it has
 * one. Inserts nothing unless the main link is a main link in a group and is not deleted:
 * `channelLinksGate` then fails the batch.
 */
export function insertChannelLinksStatement(
  db: D1Database,
  domainId: number,
  mainSlug: string,
  links: NewChannelLink[],
  actor: { userId: number | null; source: LinkSource },
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, source,
       external_key, created_by, created_at, updated_at, group_id, channel)
     SELECT m.domain_id, json_extract(j.value, '$.slug'), m.destination, m.title,
       m.status_code, m.query_mode, json_extract(j.value, '$.source'),
       COALESCE(json_extract(j.value, '$.medium'), m.utm_medium), m.utm_campaign,
       m.utm_term, m.utm_content, m.utm_extra, ?4, json_extract(j.value, '$.external_key'),
       ?5, ?6, ?6, m.group_id, json_extract(j.value, '$.channel')
     FROM json_each(?3) j
     CROSS JOIN links m
     WHERE m.domain_id = ?1 AND m.slug = ?2 AND m.group_id IS NOT NULL AND m.channel IS NULL
       AND m.deleted_at IS NULL`,
    domainId,
    mainSlug,
    JSON.stringify(links),
    actor.source,
    actor.userId,
    now,
  );
}

/**
 * The gate after the channel insert: the batch fails unless every new channel link exists
 * now, in the group of the main link. So an insert that made no row (the main link was
 * deleted, or has no group) rolls back the whole batch.
 */
export function channelLinksGate(
  db: D1Database,
  domainId: number,
  mainSlug: string,
  slugs: string[],
  day: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?5, 2
     WHERE (SELECT COUNT(*) FROM json_each(?3) j
            CROSS JOIN links c
            WHERE c.domain_id = ?1 AND c.slug = j.value AND c.channel IS NOT NULL
              AND c.group_id = (SELECT m.group_id FROM links m
                                WHERE m.domain_id = ?1 AND m.slug = ?2)) <> ?4`,
    domainId,
    mainSlug,
    JSON.stringify(slugs),
    slugs.length,
    day,
  );
}

/**
 * The `link_totals` rows of new links, found by slug. A row that is there already belongs
 * to no link that exists (the link was just made), so it starts again from 0, as in
 * `insertLink`.
 */
export function insertTotalsBySlugStatement(
  db: D1Database,
  domainId: number,
  slugs: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT l.domain_id, l.id, l.imported_click_offset
     FROM json_each(?2) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1 AND l.slug = j.value
     ON CONFLICT (domain_id, link_id) DO UPDATE SET clicks = 0, bots = 0, imported = 0,
       imported_bots = 0, sort_clicks = excluded.sort_clicks`,
    domainId,
    JSON.stringify(slugs),
  );
}

/** The same tags on each new link, found by slug. One statement for all links. */
export function insertTagsBySlugStatement(
  db: D1Database,
  domainId: number,
  slugs: string[],
  tags: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_tags (domain_id, link_id, tag)
     SELECT l.domain_id, l.id, t.value
     FROM json_each(?2) j
     CROSS JOIN links l
     CROSS JOIN json_each(?3) t
     WHERE l.domain_id = ?1 AND l.slug = j.value`,
    domainId,
    JSON.stringify(slugs),
    JSON.stringify(tags),
  );
}

/**
 * The tags of the main link, copied to its new channel links, inside SQL. So a channel link
 * gets the tags that the main link has when the batch runs.
 */
export function copyMainTagsStatement(
  db: D1Database,
  domainId: number,
  mainSlug: string,
  slugs: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_tags (domain_id, link_id, tag)
     SELECT l.domain_id, l.id, t.tag
     FROM json_each(?3) j
     CROSS JOIN links l
     CROSS JOIN link_tags t
     WHERE l.domain_id = ?1 AND l.slug = j.value
       AND t.domain_id = ?1
       AND t.link_id = (SELECT m.id FROM links m WHERE m.domain_id = ?1 AND m.slug = ?2)`,
    domainId,
    mainSlug,
    JSON.stringify(slugs),
  );
}

/** Links of a domain by slug, deleted or not. For the end of a write batch. */
export function linksBySlugStatement(
  db: D1Database,
  domainId: number,
  slugs: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.* FROM json_each(?2) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1 AND l.slug = j.value`,
    domainId,
    JSON.stringify(slugs),
  );
}

/** The tags of links of a domain, found by slug. For the end of a write batch. */
export function tagsBySlugStatement(
  db: D1Database,
  domainId: number,
  slugs: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT t.link_id, t.tag FROM json_each(?2) j
     CROSS JOIN links l
     CROSS JOIN link_tags t
     WHERE l.domain_id = ?1 AND l.slug = j.value AND t.domain_id = ?1 AND t.link_id = l.id
     ORDER BY t.tag`,
    domainId,
    JSON.stringify(slugs),
  );
}

/** The links of a domain that have one of these external keys, deleted or not. */
export function linksByExternalKeyStatement(
  db: D1Database,
  domainId: number,
  keys: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.* FROM json_each(?2) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1 AND l.external_key = j.value`,
    domainId,
    JSON.stringify(keys),
  );
}

/**
 * How a request names its main link: by its external key, or by its ID ("Add channel").
 * `null` for a request that makes a new main link without a key.
 */
export type MainRef = { key: string } | { id: number };

/** The main link of a request, deleted or not. */
export function mainLinkStatement(
  db: D1Database,
  domainId: number,
  ref: MainRef,
): D1PreparedStatement {
  return "key" in ref
    ? stmt(db, "SELECT * FROM links WHERE domain_id = ?1 AND external_key = ?2", domainId, ref.key)
    : stmt(db, "SELECT * FROM links WHERE domain_id = ?1 AND id = ?2", domainId, ref.id);
}

/**
 * The links that hold the external keys of the channel links of a main link (`<key>:<channel>`),
 * deleted or not. For a main link named by its ID, its key is read inside the statement.
 */
export function derivedKeyLinksStatement(
  db: D1Database,
  domainId: number,
  ref: MainRef,
  channels: string[],
): D1PreparedStatement {
  return "key" in ref
    ? linksByExternalKeyStatement(
        db,
        domainId,
        channels.map((c) => channelExternalKey(ref.key, c)),
      )
    : stmt(
        db,
        `SELECT l.* FROM json_each(?3) j
         CROSS JOIN links l
         WHERE l.domain_id = ?1
           AND l.external_key = (SELECT m.external_key FROM links m
                                 WHERE m.domain_id = ?1 AND m.id = ?2) || ':' || j.value`,
        domainId,
        ref.id,
        JSON.stringify(channels),
      );
}

/** The number of tags of the main link (for the row count of its new channel links). */
export function mainTagCountStatement(
  db: D1Database,
  domainId: number,
  ref: MainRef,
): D1PreparedStatement {
  return "key" in ref
    ? stmt(
        db,
        `SELECT COUNT(*) AS n FROM link_tags t
         WHERE t.domain_id = ?1
           AND t.link_id = (SELECT m.id FROM links m WHERE m.domain_id = ?1 AND m.external_key = ?2)`,
        domainId,
        ref.key,
      )
    : stmt(
        db,
        "SELECT COUNT(*) AS n FROM link_tags t WHERE t.domain_id = ?1 AND t.link_id = ?2",
        domainId,
        ref.id,
      );
}

/**
 * The channel links of the group of the main link, deleted or not. Reads the range of
 * `links_group_channel` for the group. No row when the main link has no group.
 */
export function groupChannelLinksStatement(
  db: D1Database,
  domainId: number,
  ref: MainRef,
): D1PreparedStatement {
  return "key" in ref
    ? stmt(
        db,
        `SELECT * FROM links
         WHERE domain_id = ?1 AND channel IS NOT NULL
           AND group_id = (SELECT m.group_id FROM links m
                           WHERE m.domain_id = ?1 AND m.external_key = ?2)`,
        domainId,
        ref.key,
      )
    : stmt(
        db,
        `SELECT * FROM links
         WHERE domain_id = ?1 AND channel IS NOT NULL
           AND group_id = (SELECT m.group_id FROM links m WHERE m.domain_id = ?1 AND m.id = ?2)`,
        domainId,
        ref.id,
      );
}

/**
 * The links of one group that are not deleted: the main link first, then the channel links
 * by channel key. Reads the range of `links_group_channel` for the group.
 */
export function groupLinks(db: D1Database, domainId: number, groupId: number): Promise<LinkRow[]> {
  return all<LinkRow>(
    db,
    `SELECT * FROM links
     WHERE domain_id = ? AND group_id = ? AND deleted_at IS NULL
     ORDER BY ifnull(channel, ''), id`,
    domainId,
    groupId,
  );
}

/**
 * The number of channel links that are not deleted, for each group of a list page. One
 * query on `links_group_channel`.
 */
export async function channelLinkCounts(
  db: D1Database,
  domainId: number,
  groupIds: number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (groupIds.length === 0) return out;
  const rows = await all<{ group_id: number; n: number }>(
    db,
    `SELECT l.group_id, COUNT(*) AS n FROM json_each(?2) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1 AND l.group_id = j.value AND l.channel IS NOT NULL
       AND l.deleted_at IS NULL
     GROUP BY l.group_id`,
    domainId,
    JSON.stringify([...new Set(groupIds)]),
  );
  for (const r of rows) out.set(r.group_id, r.n);
  return out;
}
