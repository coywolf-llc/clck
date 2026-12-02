/**
 * The vars of `wrangler.jsonc` that set limits, read and checked in one place.
 * A value that is missing or not valid falls back to its default. The defaults fit the
 * Workers Free plan (docs/plan-phase-2.md, Q38 and Q48).
 *
 * This file uses no Workers types, so the Node.js tests can import it.
 */

export const CONFIG_DEFAULTS = {
  RAW_CLICK_RETENTION_DAYS: 90,
  D1_WRITE_BUDGET: 90_000,
  MAX_CLICKS_PER_DAY: 7_500,
  STORAGE_GUARD_MB: 400,
} as const;

/** The allowed range of each number var. `0` means "no limit" or "off" where the minimum is 0. */
export const CONFIG_RANGES = {
  RAW_CLICK_RETENTION_DAYS: { min: 2, max: 3650 },
  D1_WRITE_BUDGET: { min: 0, max: 1_000_000_000 },
  MAX_CLICKS_PER_DAY: { min: 0, max: 1_000_000_000 },
  STORAGE_GUARD_MB: { min: 0, max: 1_000_000_000 },
} as const;

export type NumberVar = keyof typeof CONFIG_DEFAULTS;

/** The vars that this file reads. `AppEnv` fits this type. */
export type ConfigVars = Partial<Record<NumberVar | "UNIQUE_VISITORS" | "LINK_HEALTH", unknown>>;

export interface Config {
  /** Days of raw clicks to keep. 2 to 3650. */
  rawClickRetentionDays: number;
  /** Rows that this install may write to D1 in one UTC day. 0 means no budget. */
  d1WriteBudget: number;
  /** Clicks to record in one UTC day. 0 means no limit. */
  maxClicksPerDay: number;
  /** The database size in MB at which the daily job warns and deletes old data. 0 means off. */
  storageGuardMb: number;
  /** True only when UNIQUE_VISITORS is `on`. Any other value means off, so no IP use. */
  uniqueVisitors: boolean;
  /**
   * False only when LINK_HEALTH is `off` (docs/plan-phase-4.md, Q128). Then the app sends no
   * request to a link destination at all. Any other value, and a missing var, mean on,
   * because the spec has the daily health check.
   */
  linkHealth: boolean;
}

/**
 * A whole number in its range, from a string of digits or a number, or the default.
 * Signs, decimals, exponents, and hex are not valid.
 */
export function numberVar(name: NumberVar, value: unknown): number {
  const { min, max } = CONFIG_RANGES[name];
  let n: number | null = null;
  if (typeof value === "number" && Number.isSafeInteger(value)) n = value;
  else if (typeof value === "string" && /^\d{1,10}$/.test(value.trim())) n = Number(value.trim());
  return n !== null && n >= min && n <= max ? n : CONFIG_DEFAULTS[name];
}

export function readConfig(vars: ConfigVars): Config {
  const unique = vars.UNIQUE_VISITORS;
  const health = vars.LINK_HEALTH;
  return {
    rawClickRetentionDays: numberVar("RAW_CLICK_RETENTION_DAYS", vars.RAW_CLICK_RETENTION_DAYS),
    d1WriteBudget: numberVar("D1_WRITE_BUDGET", vars.D1_WRITE_BUDGET),
    maxClicksPerDay: numberVar("MAX_CLICKS_PER_DAY", vars.MAX_CLICKS_PER_DAY),
    storageGuardMb: numberVar("STORAGE_GUARD_MB", vars.STORAGE_GUARD_MB),
    uniqueVisitors: typeof unique === "string" && unique.trim().toLowerCase() === "on",
    linkHealth: !(typeof health === "string" && health.trim().toLowerCase() === "off"),
  };
}
