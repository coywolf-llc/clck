import { all, first, stmt } from "./query";
import type { Reader } from "./replica";
import type { DomainRow } from "./types";

export function findDomainByHostname(db: Reader, hostname: string): Promise<DomainRow | null> {
  return findDomainByHostnameStatement(db, hostname).first<DomainRow>();
}

/**
 * The read of `findDomainByHostname()` as a statement, for a batch (the root of a domain) or
 * for a read that needs `meta` (a link with a slug that breaks the rules, src/app.ts).
 */
export function findDomainByHostnameStatement(db: Reader, hostname: string): D1PreparedStatement {
  return stmt(db, "SELECT * FROM domains WHERE hostname = ?", hostname);
}

export function findDomainById(db: D1Database, id: number): Promise<DomainRow | null> {
  return first<DomainRow>(db, "SELECT * FROM domains WHERE id = ?", id);
}

export function listDomains(db: D1Database): Promise<DomainRow[]> {
  return all<DomainRow>(db, "SELECT * FROM domains ORDER BY is_primary DESC, hostname");
}

/**
 * The slugs that still redirect among the first `limit` slugs on the domain that start with
 * `prefix`. These are the candidates for the 404 page, which shows only the near matches.
 * Never show this list as it is: it would let anyone list slugs by prefix.
 *
 * A deleted link, an expired link (`expires_at <= now`), and a link at its click limit are
 * left out (Phase 4, Q125): they no longer redirect. The inner `LIMIT` comes first, so the
 * read stops after `limit` slugs of the prefix (spec section 7), also when many of them are
 * deleted or expired.
 */
export async function slugsWithPrefix(
  db: Reader,
  domainId: number,
  prefix: string,
  limit: number,
  now: number = Date.now(),
): Promise<string[]> {
  // Slugs are ASCII letters, digits, "-", "_", and ".". "~" sorts after all of them,
  // so this is a range read on the (domain_id, slug) index.
  const rows = await all<{ slug: string }>(
    db,
    `SELECT slug FROM (
       SELECT slug, deleted_at, expires_at, max_clicks, counted_clicks FROM links
       WHERE domain_id = ?1 AND slug >= ?2 AND slug < ?3
       ORDER BY slug LIMIT ?4
     )
     WHERE deleted_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?5)
       AND (max_clicks IS NULL OR counted_clicks < max_clicks)
     ORDER BY slug`,
    domainId,
    prefix,
    `${prefix}~`,
    limit,
    now,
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

/**
 * Makes `hostname` the primary domain when it is not. `known` is the row of the hostname that
 * the caller read already (null when there is none); without it, the row is read here. The
 * write batch runs only when the row is missing or not primary. Returns true when it ran, so
 * a caller that read the domains before reads them again.
 */
export async function ensurePrimaryDomain(
  db: D1Database,
  hostname: string,
  now = Date.now(),
  known?: Pick<DomainRow, "is_primary"> | null,
): Promise<boolean> {
  if (!hostname) return false;
  const row = known === undefined ? await findDomainByHostname(db, hostname) : known;
  if (row?.is_primary === 1) return false;
  await db.batch(ensurePrimaryStatements(db, hostname, now));
  return true;
}

export async function insertDomain(
  db: D1Database,
  hostname: string,
  now = Date.now(),
): Promise<DomainRow> {
  const row = await first<DomainRow>(
    db,
    "INSERT INTO domains (hostname, is_primary, created_at) VALUES (?, 0, ?) RETURNING *",
    hostname,
    now,
  );
  if (!row) throw new Error("The domain was not saved.");
  return row;
}

export interface DomainSettings {
  case_sensitive?: 0 | 1;
  root_mode?: DomainRow["root_mode"];
  root_url?: string | null;
  root_status?: 301 | 302;
  not_found_mode?: DomainRow["not_found_mode"];
  default_status?: DomainRow["default_status"];
  /** A Fathom site ID that passed `isFathomSiteId()` (shared/schemas.ts), or null. */
  fathom_site_id?: string | null;
  /** A Fathom event name that passed `fathomEventProblem()`, or null. */
  fathom_event?: string | null;
}

const SETTING_COLUMNS = [
  "case_sensitive",
  "root_mode",
  "root_url",
  "root_status",
  "not_found_mode",
  "default_status",
  "fathom_site_id",
  "fathom_event",
] as const;

/**
 * The `UPDATE … RETURNING *` of the settings that are set, or null when none is. The root mode
 * `bio` needs a published link-in-bio page of the domain (docs/plan-phase-4.md, "Root (step
 * 6)"): without one, the statement changes no row and returns none, also when the page is
 * unpublished at the same moment.
 */
export function updateDomainStatement(
  db: D1Database,
  id: number,
  settings: DomainSettings,
): D1PreparedStatement | null {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const col of SETTING_COLUMNS) {
    if (settings[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(settings[col] ?? null);
    }
  }
  if (sets.length === 0) return null;
  if (settings.root_mode === "bio") {
    return stmt(
      db,
      `UPDATE domains SET ${sets.join(", ")}
       WHERE id = ? AND EXISTS (SELECT 1 FROM bio_pages WHERE domain_id = ? AND published = 1)
       RETURNING *`,
      ...params,
      id,
      id,
    );
  }
  return stmt(db, `UPDATE domains SET ${sets.join(", ")} WHERE id = ? RETURNING *`, ...params, id);
}

export async function updateDomain(
  db: D1Database,
  id: number,
  settings: DomainSettings,
): Promise<DomainRow | null> {
  const statement = updateDomainStatement(db, id, settings);
  if (statement === null) return findDomainById(db, id);
  return statement.first<DomainRow>();
}

/** True when the domain has links, deleted or not. */
export async function domainHasLinks(db: D1Database, domainId: number): Promise<boolean> {
  return (
    (await first<{ one: number }>(
      db,
      "SELECT 1 AS one FROM links WHERE domain_id = ? LIMIT 1",
      domainId,
    )) !== null
  );
}

/**
 * The statements that delete a domain. Every statement has the same guard: the domain is
 * not the primary domain, it has no links (deleted links count), and it has no grant of an
 * app (Phase 6: the grants end first, in counted steps). So when a link or a grant arrives
 * between the check and the batch, nothing is deleted: not the tokens, not the settings, not
 * the memberships and invite roles, and not the domain. The domain row goes last, so the
 * guards before it hold. The foreign key of `oauth_grants.domain_id` refuses the delete too.
 *
 * An invite must give a role on at least one domain. So an open invite that has no
 * `invite_domains` row left after this domain's rows are deleted is revoked in the same
 * batch, with an `invite_revoked` audit event of `actor` (written before the revoke).
 */
export function deleteDomainStatements(
  db: D1Database,
  domainId: number,
  actor: { userId: number | null; now: number; ua: string | null },
): D1PreparedStatement[] {
  const orphan = (alias: string) =>
    `${alias}.accepted_at IS NULL AND ${alias}.revoked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM invite_domains idm WHERE idm.invite_id = ${alias}.id)`;
  // `?1` is the domain in every statement.
  const guard = `EXISTS (SELECT 1 FROM domains WHERE id = ?1 AND is_primary = 0)
       AND NOT EXISTS (SELECT 1 FROM links WHERE domain_id = ?1)
       AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE domain_id = ?1)`;
  return [
    stmt(db, `DELETE FROM user_domains WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM invite_domains WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'invite_revoked', ?3, ?4, i.email FROM invites i
       WHERE ${orphan("i")} AND ${guard}`,
      domainId,
      actor.userId,
      actor.now,
      actor.ua,
    ),
    stmt(
      db,
      `UPDATE invites SET revoked_at = ?2, challenge = NULL, challenge_expires_at = NULL
       WHERE ${orphan("invites")} AND ${guard}`,
      domainId,
      actor.now,
    ),
    stmt(db, `DELETE FROM api_tokens WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM settings WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM import_runs WHERE domain_id = ?1 AND ${guard}`, domainId),
    // "Your sites" (Share to CLCK), before the templates that they name.
    stmt(db, `DELETE FROM sites WHERE domain_id = ?1 AND ${guard}`, domainId),
    // Phase 3: templates, channels, and groups. A domain without links has no group in
    // use, but a row is deleted all the same, so no row is left without its domain.
    stmt(db, `DELETE FROM utm_templates WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM channels WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM destination_groups WHERE domain_id = ?1 AND ${guard}`, domainId),
    // Webhooks and their deliveries. A domain without links has no link event, but it can
    // have webhooks and test events.
    stmt(db, `DELETE FROM webhook_deliveries WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM webhooks WHERE domain_id = ?1 AND ${guard}`, domainId),
    // Phase 4: the bio page and its items (the items first, though the page deletes them
    // too), and the Fathom numbers. A domain without links can have a page with URL items.
    stmt(db, `DELETE FROM bio_items WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM bio_pages WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM fathom_daily WHERE domain_id = ?1 AND ${guard}`, domainId),
    // Phase 6: the call limits of the domain's users (the grants are gone: the guard).
    stmt(db, `DELETE FROM oauth_usage WHERE domain_id = ?1 AND ${guard}`, domainId),
    stmt(db, `DELETE FROM domains WHERE id = ?1 AND ${guard}`, domainId),
  ];
}

/**
 * Deletes a domain that has no links (deleted links count too) and no grant: its API tokens,
 * its call limits, its settings, its memberships and invite roles, its import runs, its sites, its UTM templates, channels,
 * groups, webhooks, and webhook deliveries, its bio page and items, its Fathom numbers, and
 * the domain row. An open
 * invite that has no other domain is revoked. Returns false when the domain has links or a
 * grant, or is primary.
 */
export async function deleteDomainWithoutLinks(
  db: D1Database,
  domainId: number,
  actor: { userId: number | null; now: number; ua: string | null },
): Promise<boolean> {
  if (await domainHasLinks(db, domainId)) return false;
  await db.batch(deleteDomainStatements(db, domainId, actor));
  return (await findDomainById(db, domainId)) === null;
}
