import type { SwitchKey } from "../../shared/oauth";
import { switchOnSql } from "./oauth-grants";
import { first, stmt } from "./query";
import type { DomainRow } from "./types";

/*
 * The owner's switches of Phase 6 in `settings` (Q153, src/oauth/settings.ts): a row with the
 * value `on`, or no row. `oauth` has `domain_id` 0 (the install); `mcp`, `mcp_create`, and
 * `mcp_update` have the ID of a domain. `deleteDomainStatements()` deletes the rows of a domain.
 */

export interface DomainSwitches {
  id: number;
  hostname: string;
  is_primary: 0 | 1;
  mcp: 0 | 1;
  mcp_create: 0 | 1;
  mcp_update: 0 | 1;
}

export interface SwitchState {
  oauth: boolean;
  domains: DomainSwitches[];
}

/** A domain of the install with the switches that decide what its OAuth paths answer. */
export interface HostSwitches {
  id: number;
  hostname: string;
  is_primary: 0 | 1;
  /** The install's `oauth` switch. */
  oauth: 0 | 1;
  mcp: 0 | 1;
  mcp_create: 0 | 1;
  mcp_update: 0 | 1;
}

/**
 * The domain of a hostname with the install's `oauth` switch and the domain's MCP switches,
 * in one statement (the one D1 call of a `/.well-known/*` request). Null for a hostname that
 * is not a domain of the install.
 */
export function hostSwitches(db: D1Database, hostname: string): Promise<HostSwitches | null> {
  return first<HostSwitches>(
    db,
    `SELECT d.id, d.hostname, d.is_primary,
       ${switchOnSql("0", "oauth")} AS oauth,
       ${switchOnSql("d.id", "mcp")} AS mcp,
       ${switchOnSql("d.id", "mcp_create")} AS mcp_create,
       ${switchOnSql("d.id", "mcp_update")} AS mcp_update
     FROM domains d WHERE d.hostname = ?1`,
    hostname,
  );
}

/** A domain row with the install's `oauth` switch and the domain's MCP switches. */
export type McpHost = DomainRow & Pick<HostSwitches, "oauth" | "mcp" | "mcp_create" | "mcp_update">;

/**
 * The whole domain row of a hostname with the switches, in one statement: the first D1 call of
 * an `/api/mcp` request (docs/plan-phase-6.md, "Cost of one `tools/call`"). The tools need the
 * domain row, and the endpoint answers `404` from the switches before it reads a token. Null
 * for a hostname that is not a domain of the install.
 */
export function mcpHost(db: D1Database, hostname: string): Promise<McpHost | null> {
  return first<McpHost>(
    db,
    `SELECT d.*,
       ${switchOnSql("0", "oauth")} AS oauth,
       ${switchOnSql("d.id", "mcp")} AS mcp,
       ${switchOnSql("d.id", "mcp_create")} AS mcp_create,
       ${switchOnSql("d.id", "mcp_update")} AS mcp_update
     FROM domains d WHERE d.hostname = ?1`,
    hostname,
  );
}

/** True when the install's `oauth` switch is on. One small read. */
export async function oauthSwitchOn(db: D1Database): Promise<boolean> {
  const row = await first<{ on: number }>(db, `SELECT ${switchOnSql("0", "oauth")} AS "on"`);
  return row?.on === 1;
}

/** Every switch: the install's, and each domain's. One batch, one row for each domain. */
export async function readSwitches(db: D1Database): Promise<SwitchState> {
  const [install, domains] = await db.batch([
    db.prepare(
      `SELECT EXISTS (SELECT 1 FROM settings w
                      WHERE w.domain_id = 0 AND w.key = 'oauth' AND w.value = 'on') AS oauth`,
    ),
    db.prepare(
      `SELECT d.id, d.hostname, d.is_primary,
         EXISTS (SELECT 1 FROM settings a
                 WHERE a.domain_id = d.id AND a.key = 'mcp' AND a.value = 'on') AS mcp,
         EXISTS (SELECT 1 FROM settings b
                 WHERE b.domain_id = d.id AND b.key = 'mcp_create' AND b.value = 'on') AS mcp_create,
         EXISTS (SELECT 1 FROM settings e
                 WHERE e.domain_id = d.id AND e.key = 'mcp_update' AND e.value = 'on') AS mcp_update
       FROM domains d ORDER BY d.is_primary DESC, d.hostname`,
    ),
  ]);
  const oauth = (install?.results[0] as { oauth?: number } | undefined)?.oauth === 1;
  return { oauth, domains: (domains?.results ?? []) as DomainSwitches[] };
}

/**
 * Turns one switch on or off, in one batch with its audit row: `<key>_turned_on` or
 * `<key>_turned_off`, written first and only when the state changes, with the hostname as the
 * target for a domain's switch (none for `oauth`). `domainId` is 0 for `oauth`. Nothing is
 * written for a domain that does not exist. Returns true when the state changed.
 */
export async function writeSwitch(
  db: D1Database,
  key: SwitchKey,
  domainId: number,
  on: boolean,
  audit: { userId: number; ua: string | null; now: number },
): Promise<boolean> {
  const exists = "(?1 = 0 OR EXISTS (SELECT 1 FROM domains x WHERE x.id = ?1))";
  const isOn = `EXISTS (SELECT 1 FROM settings w
                        WHERE w.domain_id = ?1 AND w.key = ?2 AND w.value = 'on')`;
  const [logged] = await db.batch([
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, ?2 || CASE WHEN ?4 = 1 THEN '_turned_on' ELSE '_turned_off' END, ?5, ?6,
         (SELECT h.hostname FROM domains h WHERE h.id = ?1)
       WHERE ${exists} AND ${isOn} <> ?4`,
      domainId,
      key,
      audit.userId,
      on ? 1 : 0,
      audit.now,
      audit.ua,
    ),
    on
      ? stmt(
          db,
          `INSERT INTO settings (domain_id, key, value)
           SELECT ?1, ?2, 'on' WHERE ${exists}
           ON CONFLICT (domain_id, key) DO UPDATE SET value = 'on'`,
          domainId,
          key,
        )
      : stmt(db, "DELETE FROM settings WHERE domain_id = ?1 AND key = ?2", domainId, key),
  ]);
  return (logged?.meta.changes ?? 0) > 0;
}
