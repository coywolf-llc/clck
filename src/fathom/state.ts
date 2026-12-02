/**
 * The `fathom_state` setting of a domain (docs/plan-phase-4.md, section 2): the days of Fathom
 * numbers that are stored, and the code of the last call. The checks run writes it
 * (src/cron/fathom.ts), and the reports read it. Only days, a time, and a fixed code.
 */

/** The codes of `fathom_state`. */
export const FATHOM_STATE_CODES = [
  "ok",
  "capped",
  "event_error",
  "auth",
  "site",
  "rate",
  "large",
  "budget",
  "error",
] as const;
export type FathomStateCode = (typeof FATHOM_STATE_CODES)[number];

/** The stored `fathom_state` of a domain. `day` and `from` are null before the first read. */
export interface FathomState {
  /** The newest day read. */
  day: number | null;
  /** The oldest day read. Every day from `from` to `day` is stored. */
  from: number | null;
  code: FathomStateCode;
  /** The time of the last call. */
  at: number;
  /**
   * The most older days that one call reads for this domain, after an answer of more days was
   * too long for the run (Phase 4 review, K3). Missing: no limit but the 31 days.
   */
  span?: number;
}

function dayOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A stored `fathom_state`, or null when it is missing or not valid. */
export function parseFathomState(text: string | null | undefined): FathomState | null {
  if (typeof text !== "string") return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const day = dayOrNull(o.day);
  const from = dayOrNull(o.from);
  const at = dayOrNull(o.at);
  if (!(FATHOM_STATE_CODES as readonly unknown[]).includes(o.code) || at === null) return null;
  // Both days, or neither, with `from` not after `day`.
  if ((day === null) !== (from === null) || (day !== null && from !== null && from > day)) {
    return null;
  }
  const span =
    typeof o.span === "number" && Number.isSafeInteger(o.span) && o.span >= 1 ? o.span : null;
  return {
    day,
    from,
    code: o.code as FathomStateCode,
    at,
    ...(span === null ? {} : { span }),
  };
}
