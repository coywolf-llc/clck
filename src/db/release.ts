import { isReleaseCode, type ReleaseCode } from "../../shared/version";
import { stmt } from "./query";

/*
 * The update check in `settings` (docs/spec.md sections 12 and 13), both rows of the install
 * (`domain_id` 0):
 * - `update_check`: the owner's switch. The check is on for every install. The row is there,
 *   with the value `off`, only after the owner turned the check off.
 * - `release_status`: the last answer of the check (src/cron/release.ts), as JSON with three
 *   numbers, a fixed code, and two times. Never a header, a URL, or a message of the answer.
 */

/** The stored value of `release_status`. */
export interface ReleaseStatus {
  /** When the last check ran. */
  checked_at: number;
  /** The result of the last check. */
  code: ReleaseCode;
  /** When a check last got an answer (`ok` or `none`). Null before that. */
  ok_at: number | null;
  /** The latest release on GitHub, from the last check with an answer. Null for none. */
  major: number | null;
  minor: number | null;
  patch: number | null;
}

/** The switch and the last result. */
export interface UpdateState {
  /** The check is on: no `update_check` row with the value `off`. */
  check: boolean;
  status: ReleaseStatus | null;
}

/** The two rows of the update check: one read of the primary key. */
export function updateStateStatement(db: D1Database): D1PreparedStatement {
  return stmt(
    db,
    "SELECT key, value FROM settings WHERE domain_id = 0 AND key IN ('update_check', 'release_status')",
  );
}

const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPart = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 99_999;

/** A stored `release_status`, or null when it is missing or any field is not valid. */
export function parseReleaseStatus(value: string | null | undefined): ReleaseStatus | null {
  if (!value) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isTime(r.checked_at) || !isReleaseCode(r.code)) return null;
  if (r.ok_at !== null && !isTime(r.ok_at)) return null;
  const parts = [r.major, r.minor, r.patch];
  const none = parts.every((p) => p === null);
  if (!none && !parts.every(isPart)) return null;
  return {
    checked_at: r.checked_at,
    code: r.code,
    ok_at: r.ok_at as number | null,
    major: none ? null : (r.major as number),
    minor: none ? null : (r.minor as number),
    patch: none ? null : (r.patch as number),
  };
}

/** The state from the rows of `updateStateStatement()`. */
export function parseUpdateState(rows: { key: string; value: string }[]): UpdateState {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return {
    check: byKey.get("update_check") !== "off",
    status: parseReleaseStatus(byKey.get("release_status")),
  };
}

/** The switch and the last result, in one read (for `/admin/api/me`). */
export async function readUpdateState(db: D1Database): Promise<UpdateState> {
  const { results } = await updateStateStatement(db).all<{ key: string; value: string }>();
  return parseUpdateState(results ?? []);
}

/** Writes the result of a check. One row. */
export function writeReleaseStatus(db: D1Database, status: ReleaseStatus): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value) VALUES (0, 'release_status', ?1)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
    JSON.stringify({
      checked_at: status.checked_at,
      code: status.code,
      ok_at: status.ok_at,
      major: status.major,
      minor: status.minor,
      patch: status.patch,
    }),
  );
}

/**
 * Turns the update check on or off, in one batch with its audit row (`update_check_turned_on`
 * or `update_check_turned_off`, no target), written first and only when the state changes. On
 * deletes the `off` row. The last result stays. Returns true when the state changed.
 */
export async function writeUpdateCheck(
  db: D1Database,
  on: boolean,
  audit: { userId: number; ua: string | null; now: number },
): Promise<boolean> {
  const isOn = `NOT EXISTS (SELECT 1 FROM settings w
                            WHERE w.domain_id = 0 AND w.key = 'update_check' AND w.value = 'off')`;
  const [logged] = await db.batch([
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?1, CASE WHEN ?2 = 1 THEN 'update_check_turned_on' ELSE 'update_check_turned_off' END,
         ?3, ?4, NULL
       WHERE (${isOn}) <> ?2`,
      audit.userId,
      on ? 1 : 0,
      audit.now,
      audit.ua,
    ),
    on
      ? stmt(db, "DELETE FROM settings WHERE domain_id = 0 AND key = 'update_check'")
      : stmt(
          db,
          `INSERT INTO settings (domain_id, key, value) VALUES (0, 'update_check', 'off')
           ON CONFLICT (domain_id, key) DO UPDATE SET value = 'off'`,
        ),
  ]);
  return (logged?.meta.changes ?? 0) > 0;
}
