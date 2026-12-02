import { CHANNEL_POSITION_MAX, type Channel } from "../../shared/channels";
import { all, first, type Param, run, stmt } from "./query";
import type { ChannelRow } from "./types";

/** The channels of one domain (Q71), in the order of the lists. */
export function listChannels(db: D1Database, domainId: number): Promise<ChannelRow[]> {
  return all<ChannelRow>(
    db,
    "SELECT * FROM channels WHERE domain_id = ? ORDER BY position, key",
    domainId,
  );
}

export function findChannel(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<ChannelRow | null> {
  return first<ChannelRow>(
    db,
    "SELECT * FROM channels WHERE domain_id = ? AND key = ?",
    domainId,
    key,
  );
}

/** The channels of a domain with these keys, for a batch. */
export function channelsByKeyStatement(
  db: D1Database,
  domainId: number,
  keys: string[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT c.* FROM json_each(?2) j
     CROSS JOIN channels c
     WHERE c.domain_id = ?1 AND c.key = j.value`,
    domainId,
    JSON.stringify(keys),
  );
}

/** The channels of a domain that have this key or this slug ending. */
export function channelsWithKeyOrSuffix(
  db: D1Database,
  domainId: number,
  key: string,
  suffix: string,
): Promise<Pick<ChannelRow, "key" | "suffix">[]> {
  return all<Pick<ChannelRow, "key" | "suffix">>(
    db,
    "SELECT key, suffix FROM channels WHERE domain_id = ? AND (key = ? OR suffix = ?)",
    domainId,
    key,
    suffix,
  );
}

/**
 * Makes a channel, but only while the domain has fewer than `max` channels. The count is
 * read inside the statement, so two requests at the same time cannot pass the limit. A
 * channel without a position goes to the end of the list. Returns null when the limit is
 * reached. Throws a UNIQUE error when the key or the slug ending is taken.
 */
export function insertChannel(
  db: D1Database,
  domainId: number,
  channel: Channel,
  position: number | null,
  max: number,
  now: number,
): Promise<ChannelRow | null> {
  return first<ChannelRow>(
    db,
    `INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6,
       COALESCE(?7, (SELECT MIN(COALESCE(MAX(p.position) + 1, 0), ?10) FROM channels p
                     WHERE p.domain_id = ?1)),
       ?8
     WHERE (SELECT COUNT(*) FROM channels n WHERE n.domain_id = ?1) < ?9
     RETURNING *`,
    domainId,
    channel.key,
    channel.name,
    channel.source,
    channel.medium,
    channel.suffix,
    position,
    now,
    max,
    CHANNEL_POSITION_MAX,
  );
}

/**
 * Statements that add channels that the domain does not have: one statement for each
 * channel, in the given order, in one batch. A channel whose key or slug ending the domain
 * already has is skipped. The count is read inside each statement, so the batch stops
 * adding at `max` channels. Each statement returns the key of the channel that it added.
 */
export function insertMissingChannelStatements(
  db: D1Database,
  domainId: number,
  channels: readonly Omit<Channel, "position">[],
  max: number,
  now: number,
): D1PreparedStatement[] {
  return channels.map((c) =>
    stmt(
      db,
      `INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6,
         (SELECT MIN(COALESCE(MAX(p.position) + 1, 0), ?9) FROM channels p WHERE p.domain_id = ?1),
         ?7
       WHERE (SELECT COUNT(*) FROM channels n WHERE n.domain_id = ?1) < ?8
         AND NOT EXISTS (SELECT 1 FROM channels x
                         WHERE x.domain_id = ?1 AND (x.key = ?2 OR x.suffix = ?6))
       RETURNING key`,
      domainId,
      c.key,
      c.name,
      c.source,
      c.medium,
      c.suffix,
      now,
      max,
      CHANNEL_POSITION_MAX,
    ),
  );
}

/** The columns of a channel that a change can set. The key never changes. */
export type ChannelChanges = Partial<
  Pick<ChannelRow, "name" | "source" | "medium" | "suffix" | "position">
>;

const CHANGE_COLUMNS = ["name", "source", "medium", "suffix", "position"] as const;

/**
 * Changes only the given columns of one channel, so a change at the same time to another
 * column is kept. Returns the row, or null when there is no such channel. Throws a UNIQUE
 * error when the slug ending is taken. Links that exist do not change.
 */
export function updateChannel(
  db: D1Database,
  domainId: number,
  key: string,
  changes: ChannelChanges,
): Promise<ChannelRow | null> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const col of CHANGE_COLUMNS) {
    if (changes[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(changes[col] ?? null);
    }
  }
  if (sets.length === 0) return findChannel(db, domainId, key);
  return first<ChannelRow>(
    db,
    `UPDATE channels SET ${sets.join(", ")} WHERE domain_id = ? AND key = ? RETURNING *`,
    ...params,
    domainId,
    key,
  );
}

/** Deletes one channel. Links that exist stay as they are. False when there was none. */
export async function deleteChannel(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<boolean> {
  const result = await run(
    db,
    "DELETE FROM channels WHERE domain_id = ? AND key = ?",
    domainId,
    key,
  );
  return result.meta.changes > 0;
}
