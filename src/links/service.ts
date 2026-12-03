import * as v from "valibot";
import { FINAL_URL_MAX, finalUrl } from "../../shared/build-url";
import { DAY_MS, dayOf } from "../../shared/day";
import {
  HEALTH_FILTERS,
  HEALTH_REASONS,
  HEALTH_STATUSES,
  type HealthFilter,
  type HealthReason,
  type HealthStatus,
} from "../../shared/health";
import { isSequentialKeyword } from "../../shared/importers/yourls/keywords";
import {
  checkDestination as checkDestinationRule,
  checkExpiresAt,
  checkLinkPassword,
  checkMaxClicks,
  checkUtm,
  isoTimeMs,
  LinkRuleError,
  normalizeTagList,
} from "../../shared/link-rules";
import { type ThreatType, threatName } from "../../shared/safe-browsing";
import {
  firstIssue,
  type LinkCreateInput,
  LinkCreateSchema,
  type LinkPatchInput,
  LinkPatchSchema,
  unknownField,
} from "../../shared/schemas";
import {
  normalizeSlug,
  RANDOM_SLUG_ALPHABET,
  RANDOM_SLUG_LENGTH,
  SLUG_PROBLEM_TEXT,
  slugProblem,
} from "../../shared/slug";
import { checkTargeting, parseTargeting, type Targeting } from "../../shared/targeting";
import { applyTemplate } from "../../shared/templates";
import { UTM_FIELDS, type Utm, UtmError, type UtmInput } from "../../shared/utm";
import { hashPassword } from "../auth/password";
import { groupLinks, groupOfLinkStatement, groupTagsOfLinkStatement } from "../db/groups";
import { yourlsReservation } from "../db/import-runs";
import {
  type ChannelListMode,
  changeHitsFlag,
  type DeletedLink,
  findLinkByExternalKey,
  findLinkById,
  findLinkByIdStatement,
  findLinkBySlug,
  insertLink,
  LINK_STATES,
  type LinkChanges,
  type LinkState,
  type ListFilter,
  listLinks,
  listLinksByClicks,
  type NewLink,
  PASSWORD_DAY_MAX,
  type PasswordAudit,
  type PasswordLockRow,
  passwordLockOf,
  passwordLockStatement,
  SAFETY_FILTERS,
  type SafetyFilter,
  type SafetyWrite,
  softDeleteLink,
  type TagRow,
  tagsForLinks,
  tagsForLinksStatement,
  tagsOfRows,
  updateLinkWithEvent,
} from "../db/links";
import { isUniqueViolation } from "../db/query";
import { findTemplate, templateUtm } from "../db/templates";
import type {
  DomainRow,
  LinkImportKind,
  LinkRow,
  LinkSource,
  QueryMode,
  StatusCode,
} from "../db/types";
import type { AppEnv } from "../env";
import {
  checkTargetLists,
  linkTargets,
  NO_SAFETY,
  type SafetyColumns,
  type SafetyContext,
  type SafetyTarget,
  safetyColumns,
  unsafeMessage,
} from "../safety/service";
import { newEventId } from "../webhooks/deliver";
import type { EventField } from "../webhooks/events";

/**
 * One service for links. The admin API, the REST API, and the YOURLS API all use it,
 * so the rules are in one place.
 */

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
    /** Headers of the answer, for example `Retry-After` of a 429. */
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

/**
 * A write that Safe Browsing refused (Q115): a destination of the link matched. `422`,
 * `unsafe_destination`, with the field of the destination and the threat type. No role can
 * override it.
 */
export class UnsafeDestinationError extends ServiceError {
  constructor(
    readonly threat: ThreatType,
    field: string,
  ) {
    super(422, "unsafe_destination", unsafeMessage(threat, field), field);
  }
}

/** The problem of one item of a bulk request (Q78). `index` is its place in the request. */
export interface ItemError {
  index: number;
  status: number;
  field: string | null;
  code: string;
  message: string;
  /** The threat type of an `unsafe_destination` (Safe Browsing). */
  threat?: ThreatType;
}

/**
 * The answer of a bulk request with failed items: all or nothing, so nothing was written,
 * and `items` lists the problem of each failed item.
 */
export class ItemsError extends ServiceError {
  constructor(
    status: number,
    code: string,
    message: string,
    readonly items: ItemError[],
  ) {
    super(status, code, message);
  }
}

export interface Actor {
  userId: number | null;
  source: LinkSource;
  /** The browser and OS of the request (`uaSummary()`), for an audit row. Never the full agent. */
  ua?: string | null;
  /**
   * True for a write of an app with an OAuth access token (docs/plan-phase-6.md, Q182). A link
   * that it makes, and a link whose destination it changes, gets `app_hold`: the checks run
   * sends no request to it until a person saves it in the admin.
   */
  app?: boolean;
}

/**
 * The `app_hold` of a write (Q182): `1` for a link that an app makes or whose destination an
 * app changes; `null` (cleared) for a save of a person in the admin; `undefined` (unchanged)
 * for every other write: a write of an API token or an import, and a change of an app that
 * keeps the destination.
 */
/**
 * True when the links that a request makes are held (Q182; Phase 6 review, R1): a write of an
 * app, or a request with `hold: true`. The MCP script sends it with every `create_link`, so a
 * link that an AI tool makes with an API token is held as one that it makes with OAuth.
 */
export function holdsNewLinks(actor: Actor, input: { hold?: true } | null): boolean {
  return actor.app === true || input?.hold === true;
}

function holdOf(actor: Actor, destinationChanges: boolean): 1 | null | undefined {
  if (actor.app) return destinationChanges ? 1 : undefined;
  return actor.source === "admin" ? null : undefined;
}

/**
 * Hashes a link password (Q102) with `hashPassword()` of src/auth/password.ts: PBKDF2-SHA256
 * at 100,000 iterations over an HMAC with a key from `ENCRYPTION_KEY`, as for an account
 * password. About 7 ms of CPU time, so a request hashes a password at most one time.
 */
export type HashPassword = (password: string) => Promise<string>;

/** The hash function of the routes. Tests pass their own to count the calls. */
export function linkPasswordHasher(env: AppEnv): HashPassword {
  return (password) => hashPassword(env, password);
}

/** The hash function of a request with a password. A route that takes one must pass it. */
export function requireHasher(hash: HashPassword | undefined): HashPassword {
  if (!hash) throw new Error("A link password needs the hash function of the route.");
  return hash;
}

export interface LinkView {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  title: string | null;
  status_code: StatusCode;
  query_mode: QueryMode;
  utm: Utm;
  tags: string[];
  note: string | null;
  source: LinkSource;
  external_key: string | null;
  /** The group of a main link and its channel links (Q72), or null. */
  group_id: number | null;
  /** The channel key of a channel link, or null. */
  channel: string | null;
  created_at: string;
  updated_at: string;
  /* The redirect rules (Phase 4). Never the password, the hash, or the lock. */
  /** The expiry, or null. */
  expires_at: string | null;
  /** The click limit, or null. */
  max_clicks: number | null;
  /** The clicks that count toward `max_clicks`: since the limit was set, without bots. */
  counted_clicks: number;
  has_password: boolean;
  preview: boolean;
  path_passthrough: boolean;
  /** Rules and the A/B split (shared/targeting.ts), or null. */
  targeting: Targeting | null;
  /** False when the link no longer redirects: `inactive_reason` says why. */
  active: boolean;
  inactive_reason: InactiveReason | null;
  /** The stored result of the last health check of the destination (Q111). */
  health: HealthView;
  /** The stored Safe Browsing result of the destinations of the link (Q116). */
  safety: SafetyView;
  /** The link-only import that made the link (`csv` or `bitly`), or null (Q130). Read-only. */
  import_kind: LinkImportKind | null;
}

/**
 * The Safe Browsing result of a link: `ok` (no match at `checked_at`), `flagged` (a match, with
 * the threat type), `pending` (made or changed while a key was set, not checked yet:
 * `checked_at` is the time it got this status), or null (never checked: made without a key,
 * or imported). Never "safe": a check can miss a bad page.
 */
export interface SafetyView {
  status: "ok" | "pending" | "flagged" | null;
  threat: ThreatType | null;
  checked_at: string | null;
  /**
   * For `flagged`: until when Google's answer is valid. Visitors get the warning page until
   * then, and the neutral "not checked recently" page after it, until the next check. Null for
   * every other status.
   */
  valid_until: string | null;
}

const SAFETY_STATUSES = ["ok", "pending", "flagged"] as const;

/** The Safe Browsing result of a link row. A stored value that is not a known name is null. */
export function safetyView(
  row: Pick<
    LinkRow,
    "safety_status" | "safety_threat" | "safety_checked_at" | "safety_valid_until"
  >,
): SafetyView {
  const status = (SAFETY_STATUSES as readonly string[]).includes(row.safety_status ?? "")
    ? (row.safety_status as SafetyView["status"])
    : null;
  return {
    status,
    threat: status === "flagged" ? threatName(row.safety_threat) : null,
    checked_at:
      row.safety_checked_at === null ? null : new Date(row.safety_checked_at).toISOString(),
    valid_until:
      status === "flagged" && row.safety_valid_until !== null
        ? new Date(row.safety_valid_until).toISOString()
        : null,
  };
}

/**
 * The last health check of a link, as the checks run stored it. Only a status, the last HTTP
 * status, the hops, a fixed reason, and the time. All null before the first check, and after a
 * change of the destination.
 */
export interface HealthView {
  /** `ok`, `failing`, `broken`, `unknown`, or null (never checked). */
  status: HealthStatus | null;
  /** The HTTP status of the last answer, or null. */
  code: number | null;
  /** The redirects that the check followed, or null. */
  hops: number | null;
  /** A fixed reason when the check had no HTTP status (shared/health.ts), or null. */
  reason: HealthReason | null;
  /** The time of the check, or null. */
  checked_at: string | null;
}

/** The health of a link row. A stored value that is not a known name is null. */
export function healthView(
  row: Pick<
    LinkRow,
    "health_status" | "health_code" | "health_hops" | "health_reason" | "health_checked_at"
  >,
): HealthView {
  const status = (HEALTH_STATUSES as readonly string[]).includes(row.health_status ?? "")
    ? (row.health_status as HealthStatus)
    : null;
  const reason = (HEALTH_REASONS as readonly string[]).includes(row.health_reason ?? "")
    ? (row.health_reason as HealthReason)
    : null;
  return {
    status,
    code: row.health_code,
    hops: row.health_hops,
    reason,
    checked_at:
      row.health_checked_at === null ? null : new Date(row.health_checked_at).toISOString(),
  };
}

/** Why a link no longer redirects. An expiry comes first when both apply. */
export type InactiveReason = "expired" | "limit_reached";

/** Why a link no longer redirects at `now`, or null when it redirects. */
export function inactiveReason(
  row: Pick<LinkRow, "expires_at" | "max_clicks" | "counted_clicks">,
  now: number,
): InactiveReason | null {
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  if (row.max_clicks !== null && row.counted_clicks >= row.max_clicks) return "limit_reached";
  return null;
}

/** `https://<hostname>` for a domain, or the local origin in local mode. */
export type BaseUrl = string;

export function utmOf(
  row: Pick<
    LinkRow,
    "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content" | "utm_extra"
  >,
): Utm {
  let extra: Record<string, string> = {};
  if (row.utm_extra) {
    try {
      extra = JSON.parse(row.utm_extra) as Record<string, string>;
    } catch {
      extra = {};
    }
  }
  return {
    source: row.utm_source,
    medium: row.utm_medium,
    campaign: row.utm_campaign,
    term: row.utm_term,
    content: row.utm_content,
    extra,
  };
}

export function toView(
  row: LinkRow,
  tags: string[],
  baseUrl: BaseUrl,
  now: number = Date.now(),
): LinkView {
  const reason = inactiveReason(row, now);
  return {
    id: row.id,
    slug: row.slug,
    short_url: `${baseUrl}/${row.slug}`,
    destination: row.destination,
    title: row.title,
    status_code: row.status_code,
    query_mode: row.query_mode,
    utm: utmOf(row),
    tags,
    note: row.note,
    source: row.source,
    external_key: row.external_key,
    group_id: row.group_id,
    channel: row.channel,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    expires_at: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    max_clicks: row.max_clicks,
    counted_clicks: row.counted_clicks,
    has_password: row.password_hash !== null,
    preview: row.preview === 1,
    path_passthrough: row.path_passthrough === 1,
    targeting: parseTargeting(row.targeting),
    active: reason === null,
    inactive_reason: reason,
    health: healthView(row),
    safety: safetyView(row),
    import_kind: importKindOf(row.import_kind),
  };
}

/** `links.import_kind` as a known name, or null. */
function importKindOf(value: string | null | undefined): LinkImportKind | null {
  return value === "csv" || value === "bitly" ? value : null;
}

/** The lock of a link password in the admin answers (`passwordLockView()`). */
export interface PasswordLockView {
  /** The end of the lock while the form is locked, else null. */
  locked_until: string | null;
  /** The wrong passwords in a row. */
  fails: number;
  /**
   * True while the form is locked until 00:00 UTC because the checks of the day that did not
   * end with the right password reached `PASSWORD_DAY_MAX` (Phase 4 review, S1).
   */
  daily_limit: boolean;
}

/**
 * The lock of a link password for the admin (docs/plan-phase-4.md, Q103): `locked_until`
 * while the form of the link is locked, `fails`, the wrong passwords in a row, and
 * `daily_limit`. `row` is the lock row of the link (`passwordLockOf()` in src/db/links.ts), so
 * a link of a group shows the lock of the group. Null for a link without a password. Only in
 * the admin answers: the REST API and webhooks have `has_password` only, and no answer has the
 * password or its hash.
 */
export function passwordLockView(
  row: PasswordLockRow,
  now: number = Date.now(),
): PasswordLockView | null {
  if (row.password_hash === null) return null;
  const day = dayOf(now);
  const daily = row.password_day === day && row.password_day_tries >= PASSWORD_DAY_MAX;
  const until = row.password_locked_until;
  const locked = until !== null && until > now;
  if (locked || daily) {
    const end = Math.max(locked ? (until as number) : 0, daily ? (day + 1) * DAY_MS : 0);
    // A lock that has ended starts the count of wrong passwords again at the next check.
    const fails = until === null || locked ? row.password_fails : 0;
    return { locked_until: new Date(end).toISOString(), fails, daily_limit: daily };
  }
  return { locked_until: null, fails: until === null ? row.password_fails : 0, daily_limit: false };
}

/**
 * The lock of a link for the admin answers: read from its lock row, so a channel link shows the
 * lock of its group (Phase 4 review, S2). One small read, only for a link with a password.
 */
export async function passwordLockFor(
  db: D1Database,
  domainId: number,
  link: Pick<LinkRow, "id" | "password_hash">,
  now: number = Date.now(),
): Promise<PasswordLockView | null> {
  if (link.password_hash === null) return null;
  const row = await passwordLockOf(db, domainId, link.id);
  return row ? passwordLockView(row, now) : null;
}

/** A rule error of shared/link-rules.ts as a 400 answer. */
export function ruleError(e: unknown): unknown {
  return e instanceof LinkRuleError ? new ServiceError(400, e.code, e.message, e.field) : e;
}

/**
 * Throws ServiceError unless the destination is an absolute http or https URL. The rule is
 * in shared/link-rules.ts, so the importers check a destination the same way.
 */
export function checkDestination(destination: string): string {
  try {
    return checkDestinationRule(destination);
  } catch (e) {
    throw ruleError(e);
  }
}

/**
 * The 503 answer for a change of a flagged link whose Safe Browsing check failed (Phase 4
 * review, S3), as the bio save does: nothing is written, so the flag stays until Google answers.
 */
export function safetyUnavailable(): ServiceError {
  return new ServiceError(
    503,
    "safety_unavailable",
    "Google Safe Browsing did not answer, so the new destinations were not checked. Safe Browsing flagged this link before, so nothing was saved. Try again in a minute.",
    undefined,
    { "Retry-After": "60" },
  );
}

/** The 400 answer for a link whose final URL would be too long (Phase 4 review, D3). */
export function finalUrlTooLong(field: string, channel: string | null = null): ServiceError {
  const what = channel === null ? "This link" : `The ${channel} channel link`;
  return new ServiceError(
    400,
    "final_url_too_long",
    `${what} would send an address of more than ${FINAL_URL_MAX.toLocaleString("en-US")} characters with its UTM values, so it would never redirect. Use shorter UTM values or a shorter destination.`,
    field,
  );
}

/**
 * Throws 400 (`final_url_too_long`) when a destination of a link, with the link's UTM values,
 * makes a final URL of more than `FINAL_URL_MAX` characters (Phase 4 review, D3). The redirect
 * gives such a link the not-found behavior on every request, so a create or a change that makes
 * one is refused. Each destination is checked: the link's own, and the one of each targeting
 * rule and A/B variant (`linkTargets()`). A value that is not ASCII is 3 to 12 characters long
 * when encoded, so 5 UTM values of 200 characters can pass the limit. The check has no query of
 * a request and no rest of a path: the redirect checks those when they come.
 *
 * `field` names the field of the answer: the UTM values for the link's own destination (it is at
 * most 2,048 characters, so its UTM values make the address long), or the field of a rule or a
 * variant. `override` names another field for every destination (a channel link, or a group).
 */
export function checkFinalUrls(
  destination: string,
  utm: Utm,
  targeting: string | null,
  override: { field: string; channel: string | null } | null = null,
): void {
  for (const target of linkTargets(destination, targeting)) {
    if (finalUrl(target.url, "drop", utm, "", "") !== null) continue;
    if (override) throw finalUrlTooLong(override.field, override.channel);
    throw finalUrlTooLong(target.field === "destination" ? "utm" : target.field);
  }
}

/** The rule of shared/link-rules.ts (the importers use it too), as a 400 answer. */
export function normalizeTags(tags: string[] | undefined): string[] | undefined {
  if (tags === undefined) return undefined;
  try {
    return normalizeTagList(tags);
  } catch (e) {
    throw ruleError(e);
  }
}

export function utmColumns(utm: Utm) {
  return {
    utm_source: utm.source,
    utm_medium: utm.medium,
    utm_campaign: utm.campaign,
    utm_term: utm.term,
    utm_content: utm.content,
    utm_extra: Object.keys(utm.extra).length > 0 ? JSON.stringify(utm.extra) : null,
  };
}

export function parseUtm(input: UtmInput | null | undefined): Utm {
  try {
    return checkUtm(input);
  } catch (e) {
    throw ruleError(e);
  }
}

/** The redirect rules of a request: each one is undefined when the request does not name it. */
export interface RuleInput {
  expires_at?: string | null | undefined;
  max_clicks?: number | null | undefined;
  password?: unknown;
  preview?: boolean | undefined;
  path_passthrough?: boolean | undefined;
  targeting?: unknown;
}

/** The redirect rules as they are stored, and the password before its hash. */
export interface CheckedRules {
  expires_at?: number | null;
  max_clicks?: number | null;
  /** The new password (to hash), or null to remove it. */
  password?: string | null;
  preview?: 0 | 1;
  path_passthrough?: 0 | 1;
  targeting?: string | null;
}

/**
 * The link password of a request: undefined when it is not named, null to remove it, or the
 * new password. The value is never in a message: a value that is not text gets a fixed one.
 */
export function checkPasswordField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value !== null && typeof value !== "string") {
    throw new ServiceError(400, "invalid_password", "The password must be text.", "password");
  }
  try {
    return checkLinkPassword(value);
  } catch (e) {
    throw ruleError(e);
  }
}

/**
 * Checks the redirect rules of a request (Phase 4): the expiry (at least 1 minute after
 * `now`), the click limit, the password, preview, path passthrough, and targeting. Only the
 * fields that the request names are in the result. 400 for a value that breaks a rule.
 */
export function checkRules(input: RuleInput, now: number): CheckedRules {
  const out: CheckedRules = {};
  try {
    if (input.expires_at !== undefined) out.expires_at = checkExpiresAt(input.expires_at, now);
    if (input.max_clicks !== undefined) out.max_clicks = checkMaxClicks(input.max_clicks);
  } catch (e) {
    throw ruleError(e);
  }
  const password = checkPasswordField(input.password);
  if (password !== undefined) out.password = password;
  if (input.preview !== undefined) out.preview = input.preview ? 1 : 0;
  if (input.path_passthrough !== undefined) out.path_passthrough = input.path_passthrough ? 1 : 0;
  if (input.targeting !== undefined) {
    const checked = checkTargeting(input.targeting);
    if (!checked.ok) throw new ServiceError(400, checked.code, checked.message, checked.field);
    out.targeting = checked.json;
  }
  return out;
}

/** The rule columns of a new link (no password hash yet): the defaults for what is not named. */
export function newLinkRules(
  rules: CheckedRules,
): Pick<NewLink, "expires_at" | "max_clicks" | "preview" | "path_passthrough" | "targeting"> {
  return {
    expires_at: rules.expires_at ?? null,
    max_clicks: rules.max_clicks ?? null,
    preview: rules.preview ?? 0,
    path_passthrough: rules.path_passthrough ?? 0,
    targeting: rules.targeting ?? null,
  };
}

/** The audit row of a new or changed link password, or null. */
export function passwordAudit(
  type: PasswordAudit["type"],
  actor: Actor,
  domain: Pick<DomainRow, "hostname">,
): PasswordAudit {
  return { type, userId: actor.userId, ua: actor.ua ?? null, hostname: domain.hostname };
}

export function randomSlug(): string {
  const out: string[] = [];
  const n = RANDOM_SLUG_ALPHABET.length;
  const limit = 256 - (256 % n); // rejection sampling: no bias
  while (out.length < RANDOM_SLUG_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < RANDOM_SLUG_LENGTH)
        out.push(RANDOM_SLUG_ALPHABET[b % n] as string);
    }
  }
  return out.join("");
}

export type SlugCheck =
  | { available: true; slug: string }
  | {
      available: false;
      reason: "taken" | "taken_deleted" | "taken_yourls" | "reserved" | "invalid";
      message: string;
    };

/** The text for a slug that YOURLS gave out before (Q54). */
export const YOURLS_KEYWORD_TEXT =
  "The YOURLS install of this domain gave out this slug before. It cannot be used again.";

/**
 * True when YOURLS could have given out the slug before an import (its number is below the
 * stored `next_id`, Q54). Such a slug that is not a link stays unused, so an old short link
 * never points to a new place. Domains without an import have no numbers.
 */
async function isYourlsKeyword(db: D1Database, domain: DomainRow, slug: string): Promise<boolean> {
  const reservation = await yourlsReservation(db, domain.id);
  if (!reservation) return false;
  return isSequentialKeyword(
    slug,
    reservation.nextId,
    reservation.convert,
    domain.case_sensitive === 1,
  );
}

/** "Available", or the reason a slug cannot be used on this domain. */
export async function checkSlug(
  db: D1Database,
  domain: DomainRow,
  slug: string,
): Promise<SlugCheck> {
  const problem = slugProblem(slug);
  if (problem === "reserved") {
    return { available: false, reason: "reserved", message: SLUG_PROBLEM_TEXT.reserved };
  }
  if (problem) return { available: false, reason: "invalid", message: SLUG_PROBLEM_TEXT[problem] };
  const normalized = normalizeSlug(slug, domain.case_sensitive === 1);
  const existing = await findLinkBySlug(db, domain.id, normalized);
  if (existing) {
    return existing.deleted_at === null
      ? { available: false, reason: "taken", message: "This slug is taken." }
      : {
          available: false,
          reason: "taken_deleted",
          message: "This slug belonged to a deleted link. It cannot be used again.",
        };
  }
  if (await isYourlsKeyword(db, domain, normalized)) {
    return { available: false, reason: "taken_yourls", message: YOURLS_KEYWORD_TEXT };
  }
  return { available: true, slug: normalized };
}

/** The answer for a field that a route does not know: `400 unknown_field`. */
export function unknownFieldError(field: string): ServiceError {
  return new ServiceError(
    400,
    "unknown_field",
    `The field ${field.slice(0, 100)} is not known here. Nothing was saved.`,
    field.slice(0, 100),
  );
}

/**
 * Refuses a body with a key that is not in `known` (`400 unknown_field`). For the routes
 * that read their fields without a schema.
 */
export function onlyKnownFields(body: Record<string, unknown>, known: readonly string[]): void {
  const unknown = Object.keys(body).find((k) => !known.includes(k));
  if (unknown !== undefined) throw unknownFieldError(unknown);
}

/**
 * Parses and checks unknown input with a valibot schema. A field that a strict schema does
 * not know is `400 unknown_field`.
 */
export function parseInput<T extends v.GenericSchema>(schema: T, input: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, input);
  if (!result.success) {
    const unknown = unknownField(result.issues);
    if (unknown !== null) throw unknownFieldError(unknown);
    const { field, message } = firstIssue(result.issues);
    throw new ServiceError(400, "invalid_request", message, field);
  }
  return result.output;
}

export interface CreateResult {
  link: LinkRow;
  tags: string[];
  /** False when an existing link was returned for the same external key. */
  created: boolean;
}

/**
 * A result with the number of webhook outbox rows that the write made (Q84). The route
 * starts their delivery after the response (`deliverAfterResponse()`).
 */
export interface WithOutbox {
  outbox: number;
}

/**
 * Makes a link. With an external key, the same key returns the existing link and
 * changes nothing. The key of a deleted link is refused (409), and so is the key of a
 * channel link (409, Q76). This is the single-link path of Phase 1: a request with channels
 * goes through `createLinks()` in src/links/create-many.ts.
 */
export async function createLink(
  db: D1Database,
  domain: DomainRow,
  rawInput: unknown,
  actor: Actor,
  hash?: HashPassword,
  safety: SafetyContext = NO_SAFETY,
): Promise<CreateResult & WithOutbox> {
  return createParsedLink(db, domain, parseInput(LinkCreateSchema, rawInput), actor, hash, safety);
}

/**
 * The Safe Browsing check before a write of one link (Q115): every destination of the link.
 * A match throws `UnsafeDestinationError` (422). Else the values to store: `ok`, `pending`
 * when the check failed, or NULL without a key (`safety` is `NO_SAFETY` or has no key).
 */
export async function checkBeforeWrite(
  safety: SafetyContext,
  targets: SafetyTarget[],
  now: number,
): Promise<SafetyColumns> {
  const outcome = await checkTargetLists(safety, [targets]);
  if (outcome.kind === "off") return safetyColumns("off", now);
  if (outcome.kind === "failed") return safetyColumns("failed", now);
  const hit = outcome.hits[0];
  if (hit) throw new UnsafeDestinationError(hit.threat, hit.field);
  return safetyColumns("ok", now);
}

/** The 400 answer for a template that the domain does not have (Q76). */
export function unknownTemplate(): ServiceError {
  return new ServiceError(
    400,
    "unknown_template",
    "There is no such UTM template on this domain.",
    "template",
  );
}

/**
 * `createLink()` with input that passed the schema. A template (Q75) is read only when the
 * link must be made: a request whose key has a link returns it, also when the template was
 * deleted since.
 */
export async function createParsedLink(
  db: D1Database,
  domain: DomainRow,
  input: LinkCreateInput,
  actor: Actor,
  hash?: HashPassword,
  safety: SafetyContext = NO_SAFETY,
): Promise<CreateResult & WithOutbox> {
  if (input.external_key) {
    const existing = await existingForKey(db, domain.id, input.external_key);
    if (existing) return { ...existing, outbox: 0 };
  }

  const destination = checkDestination(input.destination);
  parseUtm(input.utm);
  const rules = checkRules(input, Date.now());
  const tags = normalizeTags(input.tags) ?? [];
  let template: Utm | null = null;
  if (input.template) {
    const row = await findTemplate(db, domain.id, input.template);
    if (!row) throw unknownTemplate();
    template = templateUtm(row);
  }
  const base = {
    destination,
    title: input.title || null,
    status_code: input.status_code ?? domain.default_status,
    query_mode: input.query_mode ?? "pass",
    note: input.note || null,
    source: actor.source,
    external_key: input.external_key ?? null,
    created_by: actor.userId,
    app_hold: holdsNewLinks(actor, input) ? (1 as const) : null,
  };

  const wanted = input.slug ? input.slug : null;
  if (wanted !== null) {
    const check = await checkSlug(db, domain, wanted);
    if (!check.available) {
      const status =
        check.reason === "taken" ||
        check.reason === "taken_deleted" ||
        check.reason === "taken_yourls"
          ? 409
          : 400;
      throw new ServiceError(status, `slug_${check.reason}`, check.message, "slug");
    }
  }

  // The final URL of each destination (review D3), with the UTM values that the link will
  // have. `{slug}` of a template is filled with the slug that is asked for, or with a random
  // slug: every random slug has the same length, and a slug needs no encoding.
  const probeSlug =
    wanted !== null ? normalizeSlug(wanted, domain.case_sensitive === 1) : randomSlug();
  checkFinalUrls(destination, applyUtm(template, input.utm, probeSlug), rules.targeting ?? null);

  // Safe Browsing (Q115), after every other check: a match refuses the link (422), a failed
  // check makes it `pending`. The URL never leaves the Worker, only hash prefixes.
  const checked = await checkBeforeWrite(
    safety,
    linkTargets(destination, rules.targeting ?? null),
    Date.now(),
  );

  // The password is hashed one time, after every other check, and before the first try.
  const passwordHash = rules.password ? await requireHasher(hash)(rules.password) : null;
  const audit = passwordHash ? passwordAudit("link_password_set", actor, domain) : null;

  // A random slug that YOURLS gave out before (Q54) is not used: another one is tried.
  const reservation = wanted === null ? await yourlsReservation(db, domain.id) : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug =
      wanted !== null ? normalizeSlug(wanted, domain.case_sensitive === 1) : randomSlug();
    if (
      reservation &&
      isSequentialKeyword(
        slug,
        reservation.nextId,
        reservation.convert,
        domain.case_sensitive === 1,
      )
    ) {
      continue;
    }
    // `{slug}` in a template value becomes this slug (Q75). `utm` wins over the template.
    const utm = applyUtm(template, input.utm, slug);
    try {
      const { link, outbox } = await insertLink(
        db,
        domain.id,
        {
          ...base,
          ...utmColumns(utm),
          ...newLinkRules(rules),
          password_hash: passwordHash,
          slug,
          ...checked,
        },
        tags,
        Date.now(),
        newEventId(),
        audit,
      );
      return { link, tags, created: true, outbox };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Another request used the same external key at the same time.
      if (input.external_key) {
        const existing = await existingForKey(db, domain.id, input.external_key);
        if (existing) return { ...existing, outbox: 0 };
      }
      if (wanted !== null) throw new ServiceError(409, "slug_taken", "This slug is taken.", "slug");
      // A random slug was taken: try another one.
    }
  }
  throw new ServiceError(503, "no_free_slug", "No free random slug was found. Try again.");
}

/**
 * The UTM values of a new main link: the template's values with `{slug}` filled in, and
 * the request's `utm`, which wins field by field (Q75). 400 when the result breaks a UTM
 * rule (for example too many custom parameters).
 */
export function applyUtm(
  template: Utm | null,
  utm: UtmInput | null | undefined,
  slug: string,
): Utm {
  try {
    return applyTemplate(template, utm, slug);
  } catch (e) {
    if (e instanceof UtmError) throw new ServiceError(400, "invalid_utm", e.message, e.field);
    throw e;
  }
}

/** The 409 answer for a main key that belongs to a channel link (Q76). */
export function keyIsChannelLink(): ServiceError {
  return new ServiceError(
    409,
    "external_key_is_channel_link",
    "This external key belongs to a channel link. A channel link cannot be a main link.",
    "external_key",
  );
}

/** The 409 answer for the external key of a deleted link. */
export function keyDeleted(): ServiceError {
  return new ServiceError(
    409,
    "external_key_deleted",
    "A deleted link has this external key. It cannot be used again.",
    "external_key",
  );
}

async function existingForKey(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<CreateResult | null> {
  const existing = await findLinkByExternalKey(db, domainId, key);
  if (!existing) return null;
  if (existing.deleted_at !== null) throw keyDeleted();
  if (existing.channel !== null) throw keyIsChannelLink();
  const tags = (await tagsForLinks(db, domainId, [existing.id])).get(existing.id) ?? [];
  return { link: existing, tags, created: false };
}

export async function getLink(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<{ link: LinkRow; tags: string[] } | null> {
  const found = await readLink(db, domainId, id, {});
  return found ? { link: found.link, tags: found.tags } : null;
}

/** One link for the admin: the link, its tags, the lock of its password, and its group. */
export interface AdminLink {
  link: LinkRow;
  tags: string[];
  /** The lock of the link password (`passwordLockView()`), or null without a password. */
  lock: PasswordLockView | null;
  /**
   * With `group`: the links of the link's group that are not deleted, the main link first,
   * and the tags of each. Null for a link without a group, and without `group`.
   */
  group: { links: LinkRow[]; tags: Map<number, string[]> } | null;
}

/**
 * One link for the admin, in one D1 call: the link, its tags, and the lock row of its password
 * need only the ID of the link, so they go in one `db.batch()`. With `group`, the links of its
 * group and their tags go in the same batch too. Null when the link is deleted, gone, or of
 * another domain: then nothing of the other reads is used.
 */
export async function getAdminLink(
  db: D1Database,
  domainId: number,
  id: number,
  options: { group?: boolean; now?: number } = {},
): Promise<AdminLink | null> {
  return readLink(db, domainId, id, { lock: true, group: options.group }, options.now);
}

async function readLink(
  db: D1Database,
  domainId: number,
  id: number,
  parts: { lock?: boolean; group?: boolean },
  now: number = Date.now(),
): Promise<AdminLink | null> {
  // An ID that is not a number is the ID of no link: nothing is read.
  if (!Number.isSafeInteger(id)) return null;
  const statements = [
    findLinkByIdStatement(db, domainId, id),
    tagsForLinksStatement(db, domainId, [id]),
  ];
  const lockAt = parts.lock ? statements.push(passwordLockStatement(db, domainId, id)) - 1 : -1;
  const groupAt = parts.group
    ? statements.push(
        groupOfLinkStatement(db, domainId, id),
        groupTagsOfLinkStatement(db, domainId, id),
      ) - 2
    : -1;
  const results = await db.batch(statements);
  const rows = <T>(at: number): T[] => (at < 0 ? [] : ((results[at]?.results ?? []) as T[]));
  const link = rows<LinkRow>(0)[0];
  if (!link) return null;
  const lockRow = link.password_hash === null ? undefined : rows<PasswordLockRow>(lockAt)[0];
  const groupRows = link.group_id === null ? [] : rows<LinkRow>(groupAt);
  return {
    link,
    tags: tagsOfRows(rows<TagRow>(1)).get(id) ?? [],
    lock: lockRow ? passwordLockView(lockRow, now) : null,
    group:
      parts.group && link.group_id !== null
        ? { links: groupRows, tags: tagsOfRows(rows<TagRow>(groupAt + 1)) }
        : null,
  };
}

/**
 * The slug and the external key of a link never change. A template and channels are used
 * only when a link is made.
 */
const FIXED_KEYS = ["slug", "external_key", "template", "channels", "hold"] as const;

const FIXED_TEXT: Record<(typeof FIXED_KEYS)[number], string> = {
  slug: "The slug of a link cannot change. Delete the link and make a new one.",
  external_key: "The external_key of a link cannot change. Delete the link and make a new one.",
  template: "A template is used only when a link is made. Change the UTM values instead.",
  channels: "Channel links are made with the link, or with Add channel.",
  hold: "The hold of a link is set only when a link is made. A person clears it by saving the link in the admin.",
};

/**
 * The UTM values after a partial change: only the fields in `patch` change. A field set
 * to null or "" is removed. `extra`, when present, replaces the custom parameters.
 */
function mergeUtm(before: Utm, patch: UtmInput | null): Utm {
  if (patch === null) return parseUtm(null);
  const merged: UtmInput = { ...before };
  for (const f of UTM_FIELDS) {
    if (patch[f] !== undefined) merged[f] = patch[f];
  }
  if (patch.extra !== undefined) merged.extra = patch.extra;
  return parseUtm(merged);
}

/**
 * Changes a link. Only the fields in the patch change. A destination change writes one
 * destination_history row. A patch with `slug`, `external_key`, `template`, or `channels`
 * is refused. A destination change of a link in a group moves the whole group: every link
 * of the group gets the new destination and one history row, in one batch (Q77). The
 * group is found inside the batch (`updateLink()`), never from the row read here.
 */
export async function changeLink(
  db: D1Database,
  domain: DomainRow,
  id: number,
  rawPatch: unknown,
  actor: Actor,
  hash?: HashPassword,
  safety: SafetyContext = NO_SAFETY,
): Promise<{ link: LinkRow; tags: string[] } & WithOutbox> {
  for (const key of FIXED_KEYS) {
    if (typeof rawPatch === "object" && rawPatch !== null && key in rawPatch) {
      throw new ServiceError(400, "field_not_changeable", FIXED_TEXT[key], key);
    }
  }
  const patch: LinkPatchInput = parseInput(LinkPatchSchema, rawPatch);
  const now = Date.now();
  const before = await findLinkById(db, domain.id, id);
  if (!before) throw new ServiceError(404, "not_found", "There is no such link on this domain.");

  const changes: LinkChanges = {};
  // The admin form sends the destination with every save. The destination that the link
  // has is no change: no history row, no group statement, and no `destination` in the event.
  // A destination that was stored before a rule was added (a user name before the host, Phase
  // 4 review, K2) is not checked again while it stays as it is: the link keeps working, and
  // its other values can change.
  if (patch.destination !== undefined && patch.destination !== before.destination) {
    const destination = checkDestination(patch.destination);
    if (destination !== before.destination) changes.destination = destination;
  }
  if (patch.title !== undefined) changes.title = patch.title || null;
  if (patch.note !== undefined) changes.note = patch.note || null;
  if (patch.status_code !== undefined) changes.status_code = patch.status_code;
  if (patch.query_mode !== undefined) changes.query_mode = patch.query_mode;
  const utmAfter = patch.utm !== undefined ? mergeUtm(utmOf(before), patch.utm) : utmOf(before);
  if (patch.utm !== undefined) Object.assign(changes, utmColumns(utmAfter));
  // The expiry that the link has is no change, also when it has passed: the admin form
  // sends it with every save.
  const sameExpiry =
    typeof patch.expires_at === "string" &&
    isoTimeMs(patch.expires_at.trim()) === before.expires_at;
  const rules = checkRules(
    { ...patch, expires_at: sameExpiry ? undefined : patch.expires_at },
    now,
  );
  if (rules.expires_at !== undefined && rules.expires_at !== before.expires_at) {
    changes.expires_at = rules.expires_at;
  }
  if (rules.max_clicks !== undefined && rules.max_clicks !== before.max_clicks) {
    changes.max_clicks = rules.max_clicks;
  }
  if (rules.preview !== undefined && rules.preview !== before.preview) {
    changes.preview = rules.preview;
  }
  if (rules.path_passthrough !== undefined && rules.path_passthrough !== before.path_passthrough) {
    changes.path_passthrough = rules.path_passthrough;
  }
  if (rules.targeting !== undefined && rules.targeting !== before.targeting) {
    changes.targeting = rules.targeting;
  }
  const tags = normalizeTags(patch.tags);
  const beforeTags =
    tags === undefined ? [] : ((await tagsForLinks(db, domain.id, [id])).get(id) ?? []);

  // The final URL of each destination of the link as it will be (review D3). A destination
  // change of a group moves every link of the group (Q77), so each of them is checked with its
  // own UTM values: a channel link has its own utm_source.
  if (
    changes.destination !== undefined ||
    patch.utm !== undefined ||
    changes.targeting !== undefined
  ) {
    const destination = changes.destination ?? before.destination;
    const targeting = changes.targeting !== undefined ? changes.targeting : before.targeting;
    checkFinalUrls(destination, utmAfter, targeting);
    if (changes.destination !== undefined && before.group_id !== null) {
      for (const other of await groupLinks(db, domain.id, before.group_id)) {
        if (other.id === before.id || other.deleted_at !== null) continue;
        checkFinalUrls(destination, utmOf(other), null, {
          field: "destination",
          channel: other.channel,
        });
      }
    }
  }

  // Safe Browsing (Q115): a change of the destination or of the targeting checks every
  // destination of the link as it will be. A match refuses the change (422). Without a key the
  // result is cleared: it was made for other destinations.
  if (changes.destination !== undefined || changes.targeting !== undefined) {
    const destination = changes.destination ?? before.destination;
    const targeting = changes.targeting !== undefined ? changes.targeting : before.targeting;
    const checked = await checkBeforeWrite(safety, linkTargets(destination, targeting), now);
    // Review S3: a failed check never ends a flag. A flagged link that the change would make
    // `pending` (or a flagged link of its group, for a destination change) is refused, and the
    // batch checks it again (`keepFlags`), for a flag that the checks run set meanwhile.
    const failed = safety.key !== null && checked.safety_status === "pending";
    if (failed && before.safety_status === "flagged") throw safetyUnavailable();
    const write: SafetyWrite = {
      status: checked.safety_status,
      other: safety.key === null ? null : "pending",
      checkedAt: checked.safety_checked_at,
      destination,
      targeting,
      keepFlags: failed,
    };
    changes.safety = write;
  }

  // A new password is hashed one time, after every other check. Removing a password that the
  // link does not have is no change.
  let audit: PasswordAudit | null = null;
  if (typeof rules.password === "string") {
    changes.password_hash = await requireHasher(hash)(rules.password);
    audit = passwordAudit("link_password_set", actor, domain);
  } else if (rules.password === null && before.password_hash !== null) {
    changes.password_hash = null;
    audit = passwordAudit("link_password_removed", actor, domain);
  }

  // Q182: an app that changes the destination holds the link (and its group, whose
  // destination moves with it); a save of a person in the admin clears the hold.
  const hold = holdOf(actor, changes.destination !== undefined);
  if (hold !== undefined) changes.app_hold = hold;
  // A person clears the hold of the destination that this request read, and of no other
  // (Phase 6 review, R3): an app can write another destination before the batch runs.
  if (hold === null) changes.hold_seen = before.destination;

  let updated: Awaited<ReturnType<typeof updateLinkWithEvent>>;
  try {
    updated = await updateLinkWithEvent(
      db,
      domain.id,
      { id: before.id },
      changes,
      tags,
      actor.userId,
      actor.source,
      now,
      { id: newEventId(), others: changedFields(before, changes, beforeTags, tags) },
      audit,
    );
  } catch (e) {
    // The gate of a failed check (review S3) refused the batch: a link became flagged.
    const group = changes.destination !== undefined;
    if (
      changes.safety?.keepFlags &&
      e instanceof Error &&
      /constraint failed/i.test(e.message) &&
      (await changeHitsFlag(db, domain.id, before.id, group))
    ) {
      throw safetyUnavailable();
    }
    throw e;
  }
  const { link, outbox } = updated;
  if (!link) throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  const finalTags = tags ?? (await tagsForLinks(db, domain.id, [id])).get(id) ?? [];
  return { link, tags: finalTags, outbox };
}

/**
 * The fields of a change that a `links.updated` event names, other than the destination
 * (the outbox statement checks the destination inside SQL): the fields whose new value is
 * not the value that was read. `note` is private, so a change of the note alone makes no
 * event.
 */
function changedFields(
  before: LinkRow,
  changes: LinkChanges,
  beforeTags: string[],
  tags: string[] | undefined,
): EventField[] {
  const out: EventField[] = [];
  if (changes.title !== undefined && changes.title !== before.title) out.push("title");
  if (changes.status_code !== undefined && changes.status_code !== before.status_code) {
    out.push("status_code");
  }
  if (changes.query_mode !== undefined && changes.query_mode !== before.query_mode) {
    out.push("query_mode");
  }
  const utmKeys = [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_extra",
  ] as const;
  if (utmKeys.some((k) => changes[k] !== undefined && changes[k] !== before[k])) out.push("utm");
  if (tags !== undefined) {
    const a = [...new Set(beforeTags)].sort().join("\n");
    const b = [...new Set(tags)].sort().join("\n");
    if (a !== b) out.push("tags");
  }
  // The redirect rules (Phase 4). `password` names a new or removed password: the event never
  // has the password, the hash, or the lock.
  for (const k of [
    "expires_at",
    "max_clicks",
    "preview",
    "path_passthrough",
    "targeting",
  ] as const) {
    if (changes[k] !== undefined && changes[k] !== before[k]) out.push(k);
  }
  if (changes.password_hash !== undefined) out.push("password");
  return out;
}

/**
 * Deletes a link (soft delete). Deleting a main link also deletes its channel links in the
 * same batch (Q98), with one `links.deleted` event that names them all. Returns the deleted
 * links, the link first, and the number of outbox rows.
 */
export async function removeLink(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<{ links: DeletedLink[] } & WithOutbox> {
  const deleted = await softDeleteLink(db, domainId, id, Date.now(), newEventId());
  if (deleted.links.length === 0) {
    throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  }
  return deleted;
}

/** The order of a links list: newest first, or most all-time clicks first (Q52). */
export const LINK_SORTS = ["newest", "clicks"] as const;
export type LinkSort = (typeof LINK_SORTS)[number];

export interface ListQuery {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  /** A group ID (text from a query string). */
  group?: string | undefined;
  /** A channel key. */
  channel?: string | undefined;
  /** Default `all`. */
  channels?: ChannelListMode | undefined;
  /** `active`, `expired`, or `limit_reached` (text from a query string). */
  state?: string | undefined;
  /** `ok`, `failing`, `broken`, `unknown`, or `unchecked` (text from a query string). */
  health?: string | undefined;
  /** `flagged` or `pending` (text from a query string). */
  safety?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  /** Default "newest". */
  sort?: LinkSort | undefined;
  /** The largest page. Default 100. */
  maxLimit?: number | undefined;
}

export function encodeCursor(row: LinkRow): string {
  return btoa(`${row.created_at}:${row.id}`).replace(/=+$/, "");
}

function cursorText(cursor: string): string {
  try {
    return atob(cursor);
  } catch {
    return "";
  }
}

function invalidCursor(): ServiceError {
  return new ServiceError(400, "invalid_cursor", "The cursor is not valid.", "cursor");
}

/** The position of a list cursor. Throws ServiceError (400) when the cursor is not valid. */
export function decodeCursor(cursor: string): { createdAt: number; id: number } {
  const m = /^(\d+):(\d+)$/.exec(cursorText(cursor));
  if (!m) throw invalidCursor();
  return { createdAt: Number(m[1]), id: Number(m[2]) };
}

/** The cursor of the order "clicks": `c:<all-time clicks>:<id>`. */
function encodeClicksCursor(clicks: number, id: number): string {
  return btoa(`c:${clicks}:${id}`).replace(/=+$/, "");
}

function decodeClicksCursor(cursor: string): { clicks: number; id: number } {
  const m = /^c:(\d{1,15}):(\d{1,15})$/.exec(cursorText(cursor));
  if (!m) throw invalidCursor();
  return { clicks: Number(m[1]), id: Number(m[2]) };
}

/** The `state` filter: a state of `LINK_STATES`, or 400. */
function stateFilter(value: string | undefined): LinkState | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!(LINK_STATES as readonly string[]).includes(text)) {
    throw new ServiceError(
      400,
      "invalid_state",
      "The state is active, expired, or limit_reached.",
      "state",
    );
  }
  return text as LinkState;
}

/** The `health` filter: a value of `HEALTH_FILTERS`, or 400. */
function healthFilter(value: string | undefined): HealthFilter | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!(HEALTH_FILTERS as readonly string[]).includes(text)) {
    throw new ServiceError(
      400,
      "invalid_health",
      "The health is ok, failing, broken, unknown, or unchecked.",
      "health",
    );
  }
  return text as HealthFilter;
}

/** The `safety` filter: `flagged` or `pending`, or 400. */
function safetyFilter(value: string | undefined): SafetyFilter | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!(SAFETY_FILTERS as readonly string[]).includes(text)) {
    throw new ServiceError(400, "invalid_safety", "The safety is flagged or pending.", "safety");
  }
  return text as SafetyFilter;
}

/** The `group` filter: a group ID, or 400. */
function groupFilter(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new ServiceError(400, "invalid_group", "The group is a group ID.", "group");
  }
  return Number(text);
}

export async function searchLinks(
  db: D1Database,
  domainId: number,
  query: ListQuery,
): Promise<{ links: { link: LinkRow; tags: string[] }[]; nextCursor: string | null }> {
  const page = await searchLinkRows(db, domainId, query);
  const tags = await tagsForLinks(
    db,
    domainId,
    page.rows.map((r) => r.id),
  );
  return {
    links: page.rows.map((link) => ({ link, tags: tags.get(link.id) ?? [] })),
    nextCursor: page.nextCursor,
  };
}

/**
 * The links of one page of `searchLinks()`, without their tags, so that a caller can read
 * the tags together with its other reads of the page (the links list of the admin reads
 * them with the click numbers: one wait for the database instead of two).
 */
export async function searchLinkRows(
  db: D1Database,
  domainId: number,
  query: ListQuery,
): Promise<{ rows: LinkRow[]; nextCursor: string | null }> {
  const max = query.maxLimit ?? 100;
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50) || 50, 1), max);
  const byClicks = query.sort === "clicks";
  const filter: ListFilter = {
    q: query.q?.trim() || undefined,
    tag: query.tag?.trim().toLowerCase() || undefined,
    source: query.source?.trim() || undefined,
    campaign: query.campaign?.trim().toLowerCase() || undefined,
    group: groupFilter(query.group),
    channel: query.channel?.trim() || undefined,
    channels: query.channels,
    state: stateFilter(query.state),
    health: healthFilter(query.health),
    safety: safetyFilter(query.safety),
    now: Date.now(),
    before: query.cursor && !byClicks ? decodeCursor(query.cursor) : undefined,
    afterClicks: query.cursor && byClicks ? decodeClicksCursor(query.cursor) : undefined,
    limit,
  };
  let rows: LinkRow[];
  let next: ((last: LinkRow) => string) | null;
  if (byClicks) {
    const sorted = await listLinksByClicks(db, domainId, filter);
    const clicksOf = new Map(sorted.map((r) => [r.id, r.sort_clicks]));
    rows = sorted;
    next = (last) => encodeClicksCursor(clicksOf.get(last.id) ?? 0, last.id);
  } else {
    rows = await listLinks(db, domainId, filter);
    next = encodeCursor;
  }
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { rows: page, nextCursor: rows.length > limit && last ? next(last) : null };
}
