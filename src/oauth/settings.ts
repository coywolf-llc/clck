import type { SwitchKey } from "../../shared/oauth";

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
    label: "Apps (OAuth)",
    text: "Apps can ask a user to approve access to one domain. Off: the approval screen, the token endpoints, the metadata, and every app token stop. Grants stay, and work again when it is on.",
    on: "oauth_turned_on",
    off: "oauth_turned_off",
  },
  mcp: {
    key: "mcp",
    scope: "domain",
    label: "AI tools endpoint (MCP)",
    text: "AI tools can read the links and clicks of this domain at /api/mcp, with a token that a user approved.",
    on: "mcp_turned_on",
    off: "mcp_turned_off",
  },
  mcp_create: {
    key: "mcp_create",
    scope: "domain",
    label: "AI tools can make links",
    text: "AI tools can make links. A link that an AI tool makes is not health-checked until a person saves it, so that a tool cannot make this install send a request to an address of its choice.",
    on: "mcp_create_turned_on",
    off: "mcp_create_turned_off",
  },
  mcp_update: {
    key: "mcp_update",
    scope: "domain",
    label: "AI tools can change titles, notes, and tags",
    text: "AI tools can change the title, the note, and the tags of a link. They cannot change where a link goes, and cannot delete a link.",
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
