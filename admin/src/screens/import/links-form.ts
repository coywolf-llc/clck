import type { BitlySettings } from "../../../../shared/importers/bitly/index";
import type { CsvSettings } from "../../../../shared/importers/csv/index";
import type { PlanCollision, SlugChoices } from "../../../../shared/importers/plan";
import type { LinkImportKind } from "../../../../shared/importers/types";
import type { LinksSettings } from "../../import/engine";
import type { ClickChoice, RunView } from "./shared";

/**
 * The form of a CSV or Bitly import, and the importer settings that it makes. The same form
 * and file give the same settings, so the same fingerprint: a run that is open goes on.
 */
export interface LinksForm {
  /** CSV: the time zone of a `created_at` with no offset. */
  timeZone: string;
  /** CSV: "Add tags to links that exist" (Q138). Off. */
  addTags: boolean;
  /** Bitly: the short domain of the run. Empty: none chosen yet. */
  host: string;
  /** Bitly: the order of a day with slashes, when no date of the file decides it. */
  dates: "mdy" | "dmy";
  /** Bitly: a link that is deleted at Bitly keeps its slug taken (default), or is skipped. */
  deleted: "tombstone" | "skip";
  /** Click counts (Q132). Null until the file gives the default. */
  clicks: ClickChoice | null;
  /** Rows to write each day (Q64). Empty: no limit of the run. */
  maxRows: string;
  reserved: "skip" | "rename";
  invalid: "skip" | "rename";
  collisionOthers: "skip" | "rename";
  /** The key that keeps the slug, for each case collision group. No default (Q137). */
  keep: Record<string, string>;
}

export const DEFAULT_LINKS_FORM: LinksForm = {
  timeZone: "UTC",
  addTags: false,
  host: "",
  dates: "mdy",
  deleted: "tombstone",
  clicks: null,
  maxRows: "",
  reserved: "skip",
  invalid: "skip",
  collisionOthers: "skip",
  keep: {},
};

/** The groups with a valid pick. A group without one blocks the import (no default, Q137). */
export function pickedChoices(
  form: LinksForm,
  groups: readonly Pick<PlanCollision, "slug" | "keywords">[],
): NonNullable<SlugChoices["caseCollisions"]> {
  const out: NonNullable<SlugChoices["caseCollisions"]> = {};
  for (const g of groups) {
    const keep = form.keep[g.slug];
    if (keep !== undefined && g.keywords.includes(keep)) {
      Object.defineProperty(out, g.slug, {
        value: { keep, others: form.collisionOthers },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** The importer settings of the form. */
export function settingsOf(
  kind: LinkImportKind,
  form: LinksForm,
  groups: readonly Pick<PlanCollision, "slug" | "keywords">[],
  defaultClicks: ClickChoice,
): LinksSettings {
  const choices: SlugChoices = { reserved: form.reserved, invalid: form.invalid };
  const picked = pickedChoices(form, groups);
  if (Object.keys(picked).length > 0) choices.caseCollisions = picked;
  const clicks = form.clicks ?? defaultClicks;
  if (kind === "csv") {
    const settings: CsvSettings = {
      timeZone: form.timeZone.trim(),
      clicks,
      addTags: form.addTags,
      choices,
    };
    return { kind, settings };
  }
  const settings: BitlySettings = {
    host: form.host === "" ? null : form.host,
    dates: form.dates,
    deleted: form.deleted,
    clicks,
    choices,
  };
  return { kind, settings };
}

/** The form of an open run, so that the same file and settings give the same fingerprint. */
export function formOfRun(run: RunView): LinksForm {
  const s = (run.settings ?? {}) as Partial<CsvSettings & BitlySettings> & {
    maxRowsPerDay?: number;
  };
  const groups = s.choices?.caseCollisions ?? {};
  const first = Object.values(groups)[0];
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback;
  return {
    timeZone: typeof s.timeZone === "string" ? s.timeZone : "UTC",
    addTags: s.addTags === true,
    host: typeof s.host === "string" ? s.host : "",
    dates: pick(s.dates, ["mdy", "dmy"] as const, "mdy"),
    deleted: pick(s.deleted, ["tombstone", "skip"] as const, "tombstone"),
    clicks: pick(s.clicks, ["import", "keep", "reset"] as const, "import"),
    maxRows: s.maxRowsPerDay ? String(s.maxRowsPerDay) : "",
    reserved: pick(s.choices?.reserved, ["skip", "rename"] as const, "skip"),
    invalid: pick(s.choices?.invalid, ["skip", "rename"] as const, "skip"),
    collisionOthers: pick(first?.others, ["skip", "rename"] as const, "skip"),
    keep: Object.fromEntries(Object.entries(groups).map(([slug, g]) => [slug, g.keep])),
  };
}
