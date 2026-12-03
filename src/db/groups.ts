import type { NewLink } from "./links";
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
 * - Each write statement takes a list, for any number of main links. So the batch of one
 *   request, or of a bulk request of 100 links, has the same few statements, and no
 *   statement binds more than a few parameters (D1 allows 100).
 */

/**
 * A channel link to make: its slug, its channel key, its external key, its UTM values, and
 * the slug of its main link. `link_source` and `created_by` are those of the request.
 */
export interface NewChannelLink {
  slug: string;
  channel: string;
  external_key: string | null;
  /** The channel's `utm_source`. */
  source: string;
  /** The channel's `utm_medium`, or null to keep the main link's medium. */
  medium: string | null;
  /** The slug of the main link. */
  main: string;
  link_source: LinkSource;
  created_by: number | null;
  /** 1: an app made the link (Q182). Without it, the channel link has the hold of its main link. */
  app_hold?: 1 | null;
}

/** A new main link: the columns of `NewLink`, and its new group or null. */
export type NewMainLink = NewLink & { group_id: number | null };

/** A new group for a new main link: the main link is in the same batch. */
export interface NewGroup {
  id: number;
  /** The slug of the main link. */
  name: string;
  destination: string;
}

/** New groups for new main links, in one statement. */
export function insertGroupsStatement(
  db: D1Database,
  domainId: number,
  groups: NewGroup[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
     SELECT json_extract(j.value, '$.id'), ?1, json_extract(j.value, '$.name'),
       json_extract(j.value, '$.destination'), ?3, ?3
     FROM json_each(?2) j`,
    domainId,
    JSON.stringify(groups),
    now,
  );
}

/**
 * New main links, in one statement, in the order of the list. A link with channel links has
 * the ID of its new group, whose row is in the same batch. Fails on a taken slug or key.
 */
export function insertMainLinksStatement(
  db: D1Database,
  domainId: number,
  links: NewMainLink[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, note, source,
       external_key, created_by, created_at, updated_at, group_id, expires_at, max_clicks,
       password_hash, preview, path_passthrough, targeting, safety_status, safety_checked_at,
       app_hold)
     SELECT ?1, json_extract(j.value, '$.slug'), json_extract(j.value, '$.destination'),
       json_extract(j.value, '$.title'), json_extract(j.value, '$.status_code'),
       json_extract(j.value, '$.query_mode'), json_extract(j.value, '$.utm_source'),
       json_extract(j.value, '$.utm_medium'), json_extract(j.value, '$.utm_campaign'),
       json_extract(j.value, '$.utm_term'), json_extract(j.value, '$.utm_content'),
       json_extract(j.value, '$.utm_extra'), json_extract(j.value, '$.note'),
       json_extract(j.value, '$.source'), json_extract(j.value, '$.external_key'),
       json_extract(j.value, '$.created_by'), ?3, ?3, json_extract(j.value, '$.group_id'),
       json_extract(j.value, '$.expires_at'), json_extract(j.value, '$.max_clicks'),
       json_extract(j.value, '$.password_hash'), json_extract(j.value, '$.preview'),
       json_extract(j.value, '$.path_passthrough'), json_extract(j.value, '$.targeting'),
       json_extract(j.value, '$.safety_status'), json_extract(j.value, '$.safety_checked_at'),
       json_extract(j.value, '$.app_hold')
     FROM json_each(?2) j`,
    domainId,
    JSON.stringify(links),
    now,
  );
}

/**
 * The gate after the insert of the main links: the batch fails unless every new main link
 * exists now as this batch wrote it (its slug, with the time of the batch, its destination,
 * its key, and its group). The UNIQUE indexes on the slug and the key already fail the
 * insert of a link that exists. The gate keeps that true for any later form of the insert:
 * a request never answers with the link of another request as a link that it made.
 */
export function mainLinksGate(
  db: D1Database,
  domainId: number,
  links: Pick<NewMainLink, "slug" | "destination" | "external_key" | "group_id">[],
  day: number,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?3, 2
     WHERE (SELECT COUNT(*) FROM json_each(?2) j
            CROSS JOIN links m
            WHERE m.domain_id = ?1 AND m.slug = json_extract(j.value, '$.slug')
              AND m.created_at = ?4 AND m.channel IS NULL AND m.deleted_at IS NULL
              AND m.destination = json_extract(j.value, '$.destination')
              AND m.external_key IS json_extract(j.value, '$.external_key')
              AND m.group_id IS json_extract(j.value, '$.group_id')) <> json_array_length(?2)`,
    domainId,
    JSON.stringify(
      links.map((l) => ({
        slug: l.slug,
        destination: l.destination,
        external_key: l.external_key,
        group_id: l.group_id,
      })),
    ),
    day,
    now,
  );
}

/** A main link that exists, has no group, and gets one: its slug and the new group ID. */
export interface GroupJoin {
  slug: string;
  group: number;
}

/**
 * New groups for main links that exist and have no group ("Add channel", or a publish
 * again with channels for a link that has none). Three statements for one batch:
 *
 * 1. The group rows, with the slug and the destination of each link row, not of the
 *    request. Only while the link is a main link without a group and is not deleted.
 * 2. Each link joins its group, only while it has no group.
 * 3. The gate: the batch fails unless every link now has its group. So when another
 *    request made a group first, or deleted the link, nothing of this batch is written.
 */
export function groupForMainsStatements(
  db: D1Database,
  domainId: number,
  joins: GroupJoin[],
  day: number,
  now: number,
): D1PreparedStatement[] {
  const list = JSON.stringify(joins);
  return [
    stmt(
      db,
      `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
       SELECT json_extract(j.value, '$.group'), l.domain_id, l.slug, l.destination, ?3, ?3
       FROM json_each(?2) j
       CROSS JOIN links l
       WHERE l.domain_id = ?1 AND l.slug = json_extract(j.value, '$.slug')
         AND l.group_id IS NULL AND l.channel IS NULL AND l.deleted_at IS NULL`,
      domainId,
      list,
      now,
    ),
    // The group of each link comes from a JSON object by slug, not from a sub-select on
    // `json_each`, which reads the whole list again for each link (measured: 1,475 rows read
    // for 50 links, and 255,100 with `UPDATE … FROM`; 250 with the object). A slug has only
    // letters, digits, "-", "_", and ".", so `json_quote(slug)` is a safe JSON path label.
    stmt(
      db,
      `UPDATE links SET group_id = json_extract(?3, '$.' || json_quote(slug))
       WHERE domain_id = ?1 AND slug IN (SELECT value FROM json_each(?2))
         AND group_id IS NULL AND channel IS NULL AND deleted_at IS NULL`,
      domainId,
      JSON.stringify(joins.map((j) => j.slug)),
      JSON.stringify(Object.fromEntries(joins.map((j) => [j.slug, j.group]))),
    ),
    stmt(
      db,
      `INSERT INTO write_usage (day, clicks_stopped)
       SELECT ?3, 2
       WHERE (SELECT COUNT(*) FROM json_each(?2) j
              CROSS JOIN links m
              WHERE m.domain_id = ?1 AND m.slug = json_extract(j.value, '$.slug')
                AND m.group_id = json_extract(j.value, '$.group')) <> json_array_length(?2)`,
      domainId,
      list,
      day,
    ),
  ];
}

/**
 * Channel links, in one statement, for any number of main links. Each link takes its group
 * and its destination from its main link row inside the insert, never from the request. Its
 * other values (title, status code, query mode, the UTM values other than source and medium,
 * and the redirect rules of Phase 4: expiry, click limit, password hash, preview, path
 * passthrough, and targeting) are those of the main link. So a request with a password
 * hashes it one time, and every link of the group has the same hash. The Safe Browsing result
 * of the main link is copied too: the channel link has the same destinations, so it is
 * covered by the same check (and "Add channel" makes no request). A channel link gets its
 * own count of clicks for the limit. Its password lock is the lock of its group: the oldest
 * link of the group with the same hash holds it (src/db/links.ts). The channel sets
 * `utm_source`, and `utm_medium` when it has one. Inserts nothing for a main link that is not
 * a main link in a group or is deleted: `channelLinksGate` then fails the batch.
 */
export function insertChannelLinksStatement(
  db: D1Database,
  domainId: number,
  links: NewChannelLink[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, source,
       external_key, created_by, created_at, updated_at, group_id, channel, expires_at,
       max_clicks, password_hash, preview, path_passthrough, targeting, safety_status,
       safety_checked_at, safety_threat, safety_valid_until, app_hold)
     SELECT m.domain_id, json_extract(j.value, '$.slug'), m.destination, m.title,
       m.status_code, m.query_mode, json_extract(j.value, '$.source'),
       COALESCE(json_extract(j.value, '$.medium'), m.utm_medium), m.utm_campaign,
       m.utm_term, m.utm_content, m.utm_extra, json_extract(j.value, '$.link_source'),
       json_extract(j.value, '$.external_key'), json_extract(j.value, '$.created_by'), ?3, ?3,
       m.group_id, json_extract(j.value, '$.channel'), m.expires_at, m.max_clicks,
       m.password_hash, m.preview, m.path_passthrough, m.targeting, m.safety_status,
       m.safety_checked_at, m.safety_threat, m.safety_valid_until,
       COALESCE(json_extract(j.value, '$.app_hold'), m.app_hold)
     FROM json_each(?2) j
     CROSS JOIN links m
     WHERE m.domain_id = ?1 AND m.slug = json_extract(j.value, '$.main')
       AND m.group_id IS NOT NULL AND m.channel IS NULL AND m.deleted_at IS NULL`,
    domainId,
    JSON.stringify(links),
    now,
  );
}

/**
 * The gate after the channel insert: the batch fails unless every new channel link exists
 * now, in the group of its main link. So an insert that made no row (a main link was
 * deleted, or has no group) rolls back the whole batch.
 */
export function channelLinksGate(
  db: D1Database,
  domainId: number,
  links: Pick<NewChannelLink, "slug" | "main">[],
  day: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?3, 2
     WHERE (SELECT COUNT(*) FROM json_each(?2) j
            CROSS JOIN links c
            WHERE c.domain_id = ?1 AND c.slug = json_extract(j.value, '$.slug')
              AND c.channel IS NOT NULL
              AND c.group_id = (SELECT m.group_id FROM links m
                                WHERE m.domain_id = ?1
                                  AND m.slug = json_extract(j.value, '$.main'))) <> ?4`,
    domainId,
    JSON.stringify(links.map((l) => ({ slug: l.slug, main: l.main }))),
    day,
    links.length,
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

/** New links that get the same tags: a main link and its channel links. */
export interface TagSet {
  slugs: string[];
  tags: string[];
}

/**
 * The tags of new links, found by slug, in one statement for every set. The join order is
 * fixed (`CROSS JOIN`, the JSON lists outside): without it, SQLite can walk the links of the
 * domain for each tag (measured: 516,407 rows read for 100 links, docs/plan-phase-3.md).
 */
export function insertTagsBySlugStatement(
  db: D1Database,
  domainId: number,
  sets: TagSet[],
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_tags (domain_id, link_id, tag)
     SELECT l.domain_id, l.id, t.value
     FROM json_each(?2) s
     CROSS JOIN json_each(json_extract(s.value, '$.slugs')) j
     CROSS JOIN links l
     CROSS JOIN json_each(json_extract(s.value, '$.tags')) t
     WHERE l.domain_id = ?1 AND l.slug = j.value`,
    domainId,
    JSON.stringify(sets),
  );
}

/**
 * The tags of main links that exist, copied to their new channel links, inside SQL. So a
 * channel link gets the tags that its main link has when the batch runs.
 */
export function copyMainTagsStatement(
  db: D1Database,
  domainId: number,
  links: Pick<NewChannelLink, "slug" | "main">[],
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_tags (domain_id, link_id, tag)
     SELECT l.domain_id, l.id, t.tag
     FROM json_each(?2) j
     CROSS JOIN links l
     CROSS JOIN links m
     CROSS JOIN link_tags t
     WHERE l.domain_id = ?1 AND l.slug = json_extract(j.value, '$.slug')
       AND m.domain_id = ?1 AND m.slug = json_extract(j.value, '$.main')
       AND +t.domain_id = ?1 AND t.link_id = m.id`,
    domainId,
    JSON.stringify(links.map((l) => ({ slug: l.slug, main: l.main }))),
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

/**
 * The tags of links of a domain, found by slug. For the end of a write batch. `+t.domain_id`
 * keeps SQLite on the primary key of `link_tags` (`link_id`, `tag`): with the index on
 * (`domain_id`, `tag`) it read every tag of the domain for each link (measured: 20,400 rows
 * for 100 links).
 */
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
     WHERE l.domain_id = ?1 AND l.slug = j.value AND +t.domain_id = ?1 AND t.link_id = l.id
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
 * How a request names its main links: by their external keys, or by one ID ("Add
 * channel"). A main link that must be made without a key has no ref.
 */
export type MainRefs = { by: "key"; keys: string[] } | { by: "id"; id: number };

/** `FROM … WHERE …` of the main links of the refs, as `m`. Binds ?1 (domain) and ?2. */
function mainsSql(refs: MainRefs): { from: string; param: string | number } {
  return refs.by === "key"
    ? {
        from: `FROM json_each(?2) j
               CROSS JOIN links m
               WHERE m.domain_id = ?1 AND m.external_key = j.value`,
        param: JSON.stringify(refs.keys),
      }
    : { from: "FROM links m WHERE m.domain_id = ?1 AND m.id = ?2", param: refs.id };
}

/** The main links of a request, deleted or not. */
export function mainLinksStatement(
  db: D1Database,
  domainId: number,
  refs: MainRefs,
): D1PreparedStatement {
  const { from, param } = mainsSql(refs);
  return stmt(db, `SELECT m.* ${from}`, domainId, param);
}

/**
 * The number of tags of each main link (for the row count of its new channel links): one
 * row with `id` and `n` for each main link.
 */
export function mainTagCountsStatement(
  db: D1Database,
  domainId: number,
  refs: MainRefs,
): D1PreparedStatement {
  const { from, param } = mainsSql(refs);
  return stmt(
    db,
    `SELECT m.id, (SELECT COUNT(*) FROM link_tags t
                   WHERE +t.domain_id = ?1 AND t.link_id = m.id) AS n
     ${from}`,
    domainId,
    param,
  );
}

/**
 * The channel links of the groups of the main links, deleted or not. Reads the range of
 * `links_group_channel` for each group. No row for a main link without a group.
 */
export function groupChannelLinksStatement(
  db: D1Database,
  domainId: number,
  refs: MainRefs,
): D1PreparedStatement {
  return refs.by === "key"
    ? stmt(
        db,
        `SELECT l.* FROM json_each(?2) j
         CROSS JOIN links m
         CROSS JOIN links l
         WHERE m.domain_id = ?1 AND m.external_key = j.value
           AND l.domain_id = ?1 AND l.group_id = m.group_id AND l.channel IS NOT NULL`,
        domainId,
        JSON.stringify(refs.keys),
      )
    : stmt(
        db,
        `SELECT l.* FROM links m
         CROSS JOIN links l
         WHERE m.domain_id = ?1 AND m.id = ?2
           AND l.domain_id = ?1 AND l.group_id = m.group_id AND l.channel IS NOT NULL`,
        domainId,
        refs.id,
      );
}

/**
 * The links that hold the external keys of the channel links of one main link named by its
 * ID (`<key>:<channel>`), deleted or not. Its key is read inside the statement. For main
 * links named by their keys, `linksByExternalKeyStatement` reads the derived keys.
 */
export function derivedKeyLinksByIdStatement(
  db: D1Database,
  domainId: number,
  mainId: number,
  channels: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.* FROM json_each(?3) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1
       AND l.external_key = (SELECT m.external_key FROM links m
                             WHERE m.domain_id = ?1 AND m.id = ?2) || ':' || j.value`,
    domainId,
    mainId,
    JSON.stringify(channels),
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
 * The read of `groupLinks()` for the group of one link, named by the ID of the link, so it
 * can go in one batch with the read of that link. No row for a link that is deleted, gone, of
 * another domain, or without a group. `k` is the link, read by its row ID, and `l` are the
 * links of its group from the index `links_group_channel`: `CROSS JOIN` keeps that order, so
 * the statement never walks the links of the domain.
 */
export function groupOfLinkStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.* FROM links k CROSS JOIN links l
     WHERE +k.domain_id = ?1 AND k.id = ?2 AND k.deleted_at IS NULL AND k.group_id IS NOT NULL
       AND l.domain_id = ?1 AND l.group_id = k.group_id AND l.deleted_at IS NULL
     ORDER BY ifnull(l.channel, ''), l.id`,
    domainId,
    linkId,
  );
}

/** The tags of every link that `groupOfLinkStatement()` returns, in tag order. */
export function groupTagsOfLinkStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT t.link_id, t.tag FROM links k CROSS JOIN links l CROSS JOIN link_tags t
     WHERE +k.domain_id = ?1 AND k.id = ?2 AND k.deleted_at IS NULL AND k.group_id IS NOT NULL
       AND l.domain_id = ?1 AND l.group_id = k.group_id AND l.deleted_at IS NULL
       AND +t.domain_id = ?1 AND t.link_id = l.id
     ORDER BY t.tag`,
    domainId,
    linkId,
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
