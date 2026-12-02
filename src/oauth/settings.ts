import { SWITCH_TEXT, type SwitchKey } from "../../shared/oauth";

/**
 * The owner's switches of Phase 6 (docs/plan-phase-6.md, "The owner's switches", Q153). Each is
 * a row of `settings` with the value `on`, or no row: all are off after the update, so an
 * install that does not use apps has no new surface. `oauth` is for the install (`domain_id`
 * 0); `mcp`, `mcp_create`, and `mcp_update` are for one domain. Each change needs a fresh
 * session and writes its audit row (Task 4).
 */

export interface SwitchInfo {
  key: SwitchKey;
  /** `install`: `domain_id` 0. `domain`: one row for each domain. */
  scope: "install" | "domain";
  label: string;
  /** What the switch turns on, as the Apps screen says it. */
  text: string;
  /** The audit types (src/auth/events.ts). */
  on: `${SwitchKey}_turned_on`;
  off: `${SwitchKey}_turned_off`;
}

export const SWITCHES: Readonly<Record<SwitchKey, SwitchInfo>> = {
  oauth: {
    key: "oauth",
    scope: "install",
    ...SWITCH_TEXT.oauth,
    on: "oauth_turned_on",
    off: "oauth_turned_off",
  },
  mcp: {
    key: "mcp",
    scope: "domain",
    ...SWITCH_TEXT.mcp,
    on: "mcp_turned_on",
    off: "mcp_turned_off",
  },
  mcp_create: {
    key: "mcp_create",
    scope: "domain",
    ...SWITCH_TEXT.mcp_create,
    on: "mcp_create_turned_on",
    off: "mcp_create_turned_off",
  },
  mcp_update: {
    key: "mcp_update",
    scope: "domain",
    ...SWITCH_TEXT.mcp_update,
    on: "mcp_update_turned_on",
    off: "mcp_update_turned_off",
  },
};

export const SWITCH_KEYS = Object.keys(SWITCHES) as SwitchKey[];

/** The switches of one domain. */
export const DOMAIN_SWITCHES: readonly SwitchKey[] = ["mcp", "mcp_create", "mcp_update"];

/** True for the name of a switch. */
export function isSwitchKey(value: unknown): value is SwitchKey {
  return typeof value === "string" && (SWITCH_KEYS as string[]).includes(value);
}
