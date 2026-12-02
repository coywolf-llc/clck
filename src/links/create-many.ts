import { CHANNELS_PER_REQUEST_MAX } from "../../shared/channels";
import { dayOf, dayStart } from "../../shared/day";
import { type RunStateRow, runStateStatement } from "../../shared/importers/sql";
import { isSequentialKeyword } from "../../shared/importers/yourls/keywords";
import { channelExternalKey, channelSlug, channelSlugProblem } from "../../shared/link-rules";
import {
  AddChannelsSchema,
  EXTERNAL_KEY_MAX,
  type LinkCreateInput,
  LinkCreateSchema,
} from "../../shared/schemas";
import { normalizeSlug, SLUG_PROBLEM_TEXT, slugProblem } from "../../shared/slug";
import type { Utm } from "../../shared/utm";
import { apiRowsFit, clickLimits, type UsageNumbers } from "../budget";
import type { Config } from "../config";
import { channelsByKeyStatement } from "../db/channels";
import {
  channelLinksGate,
  copyMainTagsStatement,
  derivedKeyLinksByIdStatement,
  type GroupJoin,
  groupChannelLinksStatement,
  groupForMainsStatements,
  insertChannelLinksStatement,
  insertGroupsStatement,
  insertMainLinksStatement,
  insertTagsBySlugStatement,
  insertTotalsBySlugStatement,
  linksByExternalKeyStatement,
  linksBySlugStatement,
  type MainRefs,
  mainLinksGate,
  mainLinksStatement,
  mainTagCountsStatement,
  type NewChannelLink,
  type NewGroup,
  type NewMainLink,
  type TagSet,
  tagsBySlugStatement,
} from "../db/groups";
import {
  parseReservation,
  type ReservationRow,
  type YourlsReservation,
  yourlsReservationStatement,
} from "../db/import-runs";
import { passwordAuditBySlugStatement } from "../db/links";
import { stmt } from "../db/query";
import { templatesByIdStatement, templateUtm } from "../db/templates";
import type { ChannelRow, DomainRow, LinkRow, UtmTemplateRow } from "../db/types";
import { activeWithEventStatement } from "../db/webhooks";
import {
  type ApiBudget,
  type ApiRows,
  addApiRows,
  apiBudgetGate,
  readUsage,
} from "../db/write-usage";
import {
  checkTargetLists,
  linkTargets,
  NO_RESULT,
  NO_SAFETY,
  type SafetyColumns,
  type SafetyContext,
  type SafetyTarget,
  safetyColumns,
  unsafeMessage,
} from "../safety/service";
import { newEventId } from "../webhooks/deliver";
import {
  createdEvents,
  linksCreatedStatement,
  linkTextSize,
  type NewLinkText,
} from "../webhooks/events";
import {
  type Actor,
  applyUtm,
  type CheckedRules,
  type CreateResult,
  checkDestination,
  checkFinalUrls,
  checkRules,
  createParsedLink,
  type HashPassword,
  holdsNewLinks,
  type ItemError,
  ItemsError,
  keyDeleted,
  keyIsChannelLink,
  newLinkRules,
  normalizeTags,
  parseInput,
  parseUtm,
  passwordAudit,
  randomSlug,
  requireHasher,
  ruleError,
  ServiceError,
  UnsafeDestinationError,
  unknownTemplate,
  utmColumns,
  utmOf,
  YOURLS_KEYWORD_TEXT,
} from "./service";

/**
 * One code path for a request that makes more than one link (docs/plan-phase-3.md,
 * section 3, "POST /links", "POST /links/bulk", and "Groups"): a main link with channel
 * links (Q73), "Add channel" in the admin, and bulk create (Q78). The single-link path of
 * Phase 1 (`createParsedLink()`) stays as it is.
 *
 * A request has one or more items. Each item is a main link and its channel links. One
 * request (`POST /links`, "Add channel") is one item; a bulk request has up to 100 links in
 * all. Each request runs in rounds:
 *
 * 1. Read (one batch): the main links (by their external keys, or one ID), the channel links
 *    of their groups, the links of the derived keys (`<key>:<channel>`), the channels, the
 *    templates, today's write budget, and the YOURLS keyword numbers (Q54).
 * 2. Decide for each item what must be made (get or create for each key, Q76). A link that
 *    exists is returned as it is. The kinds of the links that are found are checked: a main
 *    key that finds a channel link and a derived key that another link holds get 409.
 * 3. Check the template, the channels, and the link rules, only for items that make a link.
 *    So a publish again works after its template or a channel was deleted.
 * 4. Plan the slugs of every new link, with one read for all of them. A random slug that is
 *    taken is made again. Every slug of the request is there one time.
 * 5. Write one batch: the budget gate (Q79), the row count, the groups, the links, their
 *    `link_totals` rows, their tags, and the outbox rows of their `links.created` events
 *    (Q84, at most 25 links and 64 KB of link text in one event). The statements take lists, so the batch has the
 *    same few statements for 1 or 100 links. The group statements of src/db/groups.ts find
 *    the group inside SQL and have gate statements, so two requests at the same time cannot
 *    split a group.
 * 6. When the batch fails on a constraint (a UNIQUE index or a gate), start the next round:
 *    its read finds what changed and classifies the failure. It never guesses from the error
 *    text. A random slug and a random group ID are made again in each round. After
 *    `MAX_ROUNDS` rounds: 503.
 *
 * One request stops at its first problem. A bulk request is all or nothing: it checks every
 * item, and when items fail, it lists each of them (`ItemsError`) and writes nothing.
 */

/** Rounds of read and write for one request. */
export const MAX_ROUNDS = 3;

/** Random slugs to try in one round when a random main slug or its channel slugs are taken. */
const SLUG_TRIES = 5;

/** The most links of a bulk request, channel links counted (Q78). */
export const BULK_LINKS_MAX = 100;

/**
 * Written rows, an upper bound (measured on the local D1, docs/plan-phase-3.md, section 6).
 * The test of the count compares it with `meta.rows_written`.
 */
export const API_ROWS = {
  /** The link row, the slug, key, and date index rows, the group index row, the `link_totals` row and its index row. */
  link: 7,
  /**
   * The row of a channel link in the partial index `links_channel` (Phase 4,
   * migrations/0011). Other links have no row there.
   */
  channel: 1,
  /** A `link_tags` row and its two index rows. */
  tag: 3,
  /** A `destination_groups` row. */
  group: 1,
  /** A main link that exists joins its new group: the row and the group index row. */
  joinGroup: 2,
  /** The `write_usage` row of the count. */
  usage: 1,
  /**
   * The `auth_events` row of a new link password and its index row (Phase 4), for a main link
   * with a password. Its channel links share the audit row of the main link.
   */
  audit: 2,
  /** A webhook outbox row and its two index rows, for each event and webhook (Q84). */
  outbox: 3,
} as const;

/** The random values of a request. Tests replace them. */
export interface GroupRandom {
  /** A random slug (`randomSlug()`). */
  slug(): string;
  /** A random group ID from 1 to 2^53 - 1. */
  groupId(): number;
}

export const randomValues: GroupRandom = {
  slug: randomSlug,
  groupId: () => {
    const [hi = 0, lo = 0] = crypto.getRandomValues(new Uint32Array(2));
    return (hi & 0x1f_ffff) * 2 ** 32 + lo || 1;
  },
};

export interface ManyOptions {
  config: Pick<Config, "d1WriteBudget">;
  random?: GroupRandom;
  now?: () => number;
  /**
   * Hashes a link password (`linkPasswordHasher()`). A request with a password hashes it one
   * time, also over several rounds, and every link of the item gets the same hash.
   */
  hash?: HashPassword;
  /**
   * The Safe Browsing check of new main links (Q115, `requestSafety()`). Without it, or
   * without a key, no request is made and new links have no result (NULL).
   */
  safety?: SafetyContext;
}

/** Bulk create has the budget of an import, which keeps room for the clicks of the day. */
export interface BulkOptions extends ManyOptions {
  config: Pick<Config, "d1WriteBudget" | "maxClicksPerDay">;
}

/** A channel whose link was deleted: it is not made again (Q76). */
export interface SkippedChannel {
  channel: string;
  id: number;
  slug: string;
  reason: "deleted";
}

/** The links of one item: a main link and its channel links. */
export interface ItemResult {
  /** The main link first, then the channel links in the order of the request. */
  links: CreateResult[];
  skipped: SkippedChannel[];
}

export interface ManyResult extends ItemResult {
  /** Webhook outbox rows that the request wrote (Q84). The route starts their delivery. */
  outbox: number;
}

/** The answer of a bulk request: one result for each item, in the order of the request. */
export interface BulkResult {
  items: ItemResult[];
  /** Webhook outbox rows that the request wrote, for all items. */
  outbox: number;
}

/**
 * The channel keys of a request: trimmed, each one time, in the given order. 400 for more
 * than `CHANNELS_PER_REQUEST_MAX`.
 */
export function channelKeys(list: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const key = raw.trim();
    if (!out.includes(key)) out.push(key);
  }
  if (out.length > CHANNELS_PER_REQUEST_MAX) {
    throw new ServiceError(
      400,
      "invalid_request",
      `A request can name at most ${CHANNELS_PER_REQUEST_MAX} channels.`,
      "channels",
    );
  }
  return out;
}

/**
 * `POST /links` of the REST API and the admin API. With channels, the request makes a main
 * link and one link for each channel, in one group (Q73). Without channels, it is the
 * single-link path of Phase 1, also with a template.
 */
export async function createLinks(
  db: D1Database,
  domain: DomainRow,
  rawInput: unknown,
  actor: Actor,
  options: ManyOptions,
): Promise<ManyResult> {
  const input = parseInput(LinkCreateSchema, rawInput);
  const keys = channelKeys(input.channels);
  if (keys.length === 0) {
    const { outbox, ...link } = await createParsedLink(
      db,
      domain,
      input,
      actor,
      options.hash,
      options.safety,
    );
    return { links: [link], skipped: [], outbox };
  }
  const item = itemOf(0, input, keys, actor);
  const { items, outbox } = await run(
    db,
    domain,
    { items: [item], bulk: false },
    fullBudget(options),
    options,
  );
  return { ...(items[0] as ItemResult), outbox };
}

/**
 * "Add channel" in the admin: channel links for a main link that exists. Makes the group
 * when the link has none. 400 for a channel link (`not_a_main_link`). Counted in `api_rows`.
 */
export async function addChannels(
  db: D1Database,
  domain: DomainRow,
  mainId: number,
  rawInput: unknown,
  actor: Actor,
  options: ManyOptions,
): Promise<ManyResult> {
  const input = parseInput(AddChannelsSchema, rawInput);
  const keys = channelKeys(input.channels);
  if (!Number.isSafeInteger(mainId) || mainId < 1) throw notFound();
  const item: Item = { index: 0, ref: { id: mainId }, input: null, keys, template: null, actor };
  const { items, outbox } = await run(
    db,
    domain,
    { items: [item], bulk: false },
    fullBudget(options),
    options,
  );
  return { ...(items[0] as ItemResult), outbox };
}

/**
 * `POST /links/bulk` (Q78): `{ "links": [ … ] }`, each item as for `POST /links`. At most
 * `BULK_LINKS_MAX` links after the channel links are counted. All or nothing: an item that
 * fails any check fails the request, the error lists every failed item, and nothing is
 * written. An item whose key exists returns its links, as `POST /links` does, so a request
 * can run again after a failure. Every slug and every key of the request, channel slugs
 * and derived keys included, must be there one time (`duplicate_in_request`, for both
 * items). The rows are counted against the budget of an import (Q79): 429 when they do not
 * fit. `actorFor` gives the source of the links of an item, from its external key.
 */
export async function createBulk(
  db: D1Database,
  domain: DomainRow,
  body: Record<string, unknown>,
  actorFor: (externalKey: string | null) => Actor,
  options: BulkOptions,
): Promise<BulkResult> {
  const list = body.links;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ServiceError(400, "invalid_request", "links must be a list of links.", "links");
  }
  if (list.length > BULK_LINKS_MAX) throw tooManyLinks(list.length);
  const errors = new ItemErrors(true);
  const items: Item[] = [];
  list.forEach((raw, index) => {
    errors.run(index, () => {
      const input = parseInput(LinkCreateSchema, raw);
      // 100 password hashes are about 700 ms of CPU time (Q102): a password is set on each
      // link with a change instead.
      if (input.password !== undefined && input.password !== null) throw passwordInBulk();
      const keys = channelKeys(input.channels);
      items.push(itemOf(index, input, keys, actorFor(input.external_key ?? null)));
    });
  });
  const links = items.reduce((n, item) => n + 1 + item.keys.length, 0);
  if (links > BULK_LINKS_MAX) throw tooManyLinks(links);
  // Every main key and derived key of the request is there one time. The keys are known
  // before any read.
  const keyOwner = new Map<string, number>();
  for (const item of items) {
    const key = item.ref && "key" in item.ref ? item.ref.key : null;
    if (key === null) continue;
    for (const k of [key, ...item.keys.map((c) => channelExternalKey(key, c))]) {
      const other = keyOwner.get(k);
      if (other === undefined) {
        keyOwner.set(k, item.index);
      } else if (other !== item.index) {
        errors.add(other, duplicateKey(k, item.index));
        errors.add(item.index, duplicateKey(k, other));
      }
    }
  }
  // The items that passed these checks go on to the read, so that the error lists the
  // problems of every item.
  if (items.every((item) => errors.has(item.index))) errors.throwIfAny();
  const budget: ApiBudget = { kind: "import", limits: clickLimits(options.config) };
  const req: Request = { items, bulk: true, failed: errors.list };
  return run(db, domain, req, budget, options);
}

/** The 400 answer for a bulk item with a password. The message never has the password. */
function passwordInBulk(): ServiceError {
  return new ServiceError(
    400,
    "password_in_bulk",
    "Bulk create does not take a password. Make the link, then set its password with PATCH /links/{id}.",
    "password",
  );
}

/** The 400 answer for a bulk request with too many links. */
function tooManyLinks(n: number): ServiceError {
  return new ServiceError(
    400,
    "too_many_links",
    `A bulk request can make at most ${BULK_LINKS_MAX} links, channel links counted. This one names ${n}.`,
    "links",
  );
}

/** One item of a request: a main link and its channel links. */
interface Item {
  /** The position of the item in a bulk request, for the error list. 0 for one request. */
  index: number;
  /** How the main link is named. Null: a new main link without an external key. */
  ref: { key: string } | { id: number } | null;
  /** The fields of a new main link. Null for "Add channel": the main link exists. */
  input: LinkCreateInput | null;
  keys: string[];
  template: number | null;
  actor: Actor;
  /**
   * The hash of the item's link password, made the first time a round needs it, so a request
   * that runs more than one round hashes one time. Undefined until then.
   */
  passwordHash?: string;
  /** The Safe Browsing result of the item's new main link, made one time like the hash. */
  safety?: SafetyColumns;
}

function itemOf(index: number, input: LinkCreateInput, keys: string[], actor: Actor): Item {
  return {
    index,
    ref: input.external_key ? { key: input.external_key } : null,
    input,
    keys,
    template: input.template ?? null,
    actor,
  };
}

interface Request {
  items: Item[];
  /** Bulk create: every failed item is listed (`ItemsError`). One request stops at its first problem. */
  bulk: boolean;
  /** The problems of items that failed before the read (bulk create). */
  failed?: ItemError[];
}

interface State {
  /** The main links of the items, deleted or not. */
  mains: LinkRow[];
  /** The channel links of the groups of the main links, deleted or not. */
  groupLinks: LinkRow[];
  /** The links of the derived keys, deleted or not. */
  keyLinks: LinkRow[];
  /** The number of tags of each main link, by ID. */
  mainTags: Map<number, number>;
  channels: Map<string, ChannelRow>;
  templates: Map<number, UtmTemplateRow>;
  /** Today's write usage, for the full budget. */
  usage: UsageNumbers | null;
  /** The rows that the budget of an import allows today, for bulk create. */
  allowed: number | null;
  reservation: YourlsReservation | null;
  /** Webhooks of the domain that are on and have `links.created`: each gets the events. */
  createdHooks: number;
}

interface Decision {
  /** The main link that exists, or null when it must be made. */
  main: LinkRow | null;
  /** The external key of the main link, for the derived keys. */
  mainKey: string | null;
  /** The channel links that exist, by channel key. */
  found: Map<string, LinkRow>;
  /** The channels whose links must be made, in the order of the request. */
  toMake: string[];
  skipped: SkippedChannel[];
}

/** An item that makes links, after its checks: the values of its new links. */
interface Planned {
  item: Item;
  decision: Decision;
  template: Utm | null;
  channels: ChannelRow[];
  destination: string;
  tags: string[];
  /** The slug that the client chose, normalized, or null. */
  fixed: string | null;
  /** The main slug: of the main link that exists, the fixed slug, or a random one. */
  mainSlug: string;
  channelLinks: NewChannelLink[];
  /** The redirect rules of a new main link (Phase 4). Channel links copy them in SQL. */
  rules: CheckedRules;
}

function notFound(): ServiceError {
  return new ServiceError(404, "not_found", "There is no such link on this domain.");
}

/** The 429 answer when a counted write does not fit in today's budget (Q79). */
export function budgetReached(now: number): ServiceError {
  const at = dayStart(dayOf(now) + 1);
  return new ServiceError(
    429,
    "budget_reached",
    "Today's write budget is used up. Try again after 00:00 UTC.",
    undefined,
    { "Retry-After": String(Math.max(1, Math.ceil((at - now) / 1000))) },
  );
}

function fullBudget(options: ManyOptions): ApiBudget {
  return { kind: "full", budget: options.config.d1WriteBudget };
}

/**
 * The problems of the items of a request. One request (`bulk` false) throws its first
 * problem at once. A bulk request keeps the first problem of each failed item, and
 * `throwIfAny()` throws them all as one `ItemsError`.
 */
class ItemErrors {
  readonly list: ItemError[];
  constructor(
    private readonly bulk: boolean,
    failed: readonly ItemError[] = [],
  ) {
    this.list = [...failed];
  }

  /** Runs `fn` for an item. A 400, 404, or 409 fails the item. False when it failed. */
  run(index: number, fn: () => void): boolean {
    return (
      this.value(index, () => {
        fn();
        return true;
      }) === true
    );
  }

  /** The value of `fn` for an item, or undefined when the item failed. */
  value<T>(index: number, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (e) {
      const error = ruleError(e);
      if (!(error instanceof ServiceError) || ![400, 404, 409].includes(error.status)) {
        throw error;
      }
      this.add(index, error);
      return undefined;
    }
  }

  /** A problem of an item. The first problem of an item is kept. */
  add(index: number, error: ServiceError): void {
    if (!this.bulk) throw error;
    if (this.has(index)) return;
    this.list.push({
      index,
      status: error.status,
      field: error.field ?? null,
      code: error.code,
      message: error.message,
    });
  }

  has(index: number): boolean {
    return this.list.some((e) => e.index === index);
  }

  /**
   * Throws the problems of a bulk request: 400 when one of them is a 400, else 409. The code
   * is the code of the items when they all have the same one, else `items_failed`.
   */
  throwIfAny(): void {
    if (this.list.length === 0) return;
    const list = [...this.list].sort((x, y) => x.index - y.index);
    const status = list.some((e) => e.status !== 409) ? 400 : 409;
    const codes = new Set(list.map((e) => e.code));
    const code = codes.size === 1 ? (list[0]?.code ?? "items_failed") : "items_failed";
    const n = list.length;
    throw new ItemsError(
      status,
      code,
      `${n} ${n === 1 ? "item" : "items"} of the request cannot be made. Nothing was made.`,
      list,
    );
  }
}

function duplicateKey(key: string, other: number): ServiceError {
  return new ServiceError(
    400,
    "duplicate_in_request",
    `Item ${other} of this request has the same external key, ${key}. Each link needs its own key.`,
    "external_key",
  );
}

function duplicateSlug(slug: string, channel: string | null, other: number): ServiceError {
  const what =
    channel === null ? `The slug ${slug}` : `The slug ${slug} of the ${channel} channel link`;
  return new ServiceError(
    400,
    "duplicate_in_request",
    `${what} is also a slug of item ${other} of this request.`,
    "slug",
  );
}

/** The main links of a request, as refs for the reads, or null when no item names one. */
function mainRefs(items: Item[]): MainRefs | null {
  const keys: string[] = [];
  for (const item of items) {
    if (!item.ref) continue;
    // "Add channel" names its one main link by ID.
    if ("id" in item.ref) return { by: "id", id: item.ref.id };
    keys.push(item.ref.key);
  }
  return keys.length > 0 ? { by: "key", keys } : null;
}

async function run(
  db: D1Database,
  domain: DomainRow,
  req: Request,
  budget: ApiBudget,
  options: ManyOptions,
): Promise<BulkResult> {
  const clock = options.now ?? Date.now;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const now = clock();
    const state = await readState(db, domain, req, budget, now);
    const errors = new ItemErrors(req.bulk, req.failed);
    const decided: { item: Item; decision: Decision }[] = [];
    for (const item of req.items) {
      if (errors.has(item.index)) continue;
      errors.run(item.index, () => {
        decided.push({ item, decision: decide(item, mainOf(item, state), state) });
      });
    }
    const writes = decided.some((d) => !d.decision.main || d.decision.toMake.length > 0);
    if (writes || errors.list.length > 0) {
      const result = await makeRound(db, domain, state, decided, errors, budget, options, now);
      if (result) return result;
      continue;
    }
    // Every link exists: return them as they are. Nothing is written.
    const answers = decided.map(({ item, decision }) => ({
      links: [decision.main as LinkRow, ...item.keys.flatMap((k) => decision.found.get(k) ?? [])],
      skipped: decision.skipped,
    }));
    const slugs = answers.flatMap((a) => a.links.map((l) => l.slug));
    const tags = (
      await tagsBySlugStatement(db, domain.id, slugs).all<{ link_id: number; tag: string }>()
    ).results;
    return {
      items: answers.map((a) => ({
        links: a.links.map((link) => ({
          link,
          tags: tags.filter((t) => t.link_id === link.id).map((t) => t.tag),
          created: false,
        })),
        skipped: a.skipped,
      })),
      outbox: 0,
    };
  }
  // Random values or a race that did not end in time: the client sends the request again.
  throw new ServiceError(503, "try_again", "The links changed at the same time. Try again.");
}

async function readState(
  db: D1Database,
  domain: DomainRow,
  req: Request,
  budget: ApiBudget,
  now: number,
): Promise<State> {
  const d = domain.id;
  const today = dayOf(now);
  let budgetRead: D1PreparedStatement;
  if (budget.kind === "import") {
    const s = runStateStatement({ domainId: d, runId: 0, today, limits: budget.limits });
    budgetRead = stmt(db, s.sql, ...s.params);
  } else {
    budgetRead = readUsage(db, today);
  }
  const statements: D1PreparedStatement[] = [
    channelsByKeyStatement(db, d, [...new Set(req.items.flatMap((i) => i.keys))]),
    budgetRead,
    yourlsReservationStatement(db, d),
    templatesByIdStatement(db, d, [...new Set(req.items.flatMap((i) => i.template ?? []))]),
    activeWithEventStatement(db, d, "links.created"),
  ];
  const refs = mainRefs(req.items);
  if (refs) {
    const derived =
      refs.by === "key"
        ? linksByExternalKeyStatement(
            db,
            d,
            req.items.flatMap((i) =>
              i.ref && "key" in i.ref
                ? i.keys.map((c) => channelExternalKey((i.ref as { key: string }).key, c))
                : [],
            ),
          )
        : derivedKeyLinksByIdStatement(db, d, refs.id, req.items[0]?.keys ?? []);
    statements.push(
      mainLinksStatement(db, d, refs),
      groupChannelLinksStatement(db, d, refs),
      derived,
      mainTagCountsStatement(db, d, refs),
    );
  }
  const results = await db.batch(statements);
  const rows = <T>(i: number) => (results[i]?.results ?? []) as T[];
  return {
    channels: new Map(rows<ChannelRow>(0).map((c) => [c.key, c])),
    usage: budget.kind === "full" ? (rows<UsageNumbers>(1)[0] ?? null) : null,
    allowed: budget.kind === "import" ? (rows<RunStateRow>(1)[0]?.allowed ?? 0) : null,
    reservation: parseReservation(rows<ReservationRow>(2)),
    templates: new Map(rows<UtmTemplateRow>(3).map((t) => [t.id, t])),
    createdHooks: rows<{ n: number }>(4)[0]?.n ?? 0,
    mains: refs ? rows<LinkRow>(5) : [],
    groupLinks: refs ? rows<LinkRow>(6) : [],
    keyLinks: refs ? rows<LinkRow>(7) : [],
    mainTags: new Map(refs ? rows<{ id: number; n: number }>(8).map((r) => [r.id, r.n]) : []),
  };
}

/** The main link of an item in the state, deleted or not, or null. */
function mainOf(item: Item, state: State): LinkRow | null {
  const ref = item.ref;
  if (!ref) return null;
  const found =
    "key" in ref
      ? state.mains.find((m) => m.external_key === ref.key)
      : state.mains.find((m) => m.id === ref.id);
  return found ?? null;
}

/** Get or create for the main key and each channel key (Q76), with the kind checks. */
function decide(item: Item, main: LinkRow | null, state: State): Decision {
  if (item.ref && "key" in item.ref && main) {
    if (main.deleted_at !== null) throw keyDeleted();
    if (main.channel !== null) throw keyIsChannelLink();
  }
  if (item.ref && "id" in item.ref) {
    if (!main || main.deleted_at !== null) throw notFound();
    if (main.channel !== null) {
      throw new ServiceError(
        400,
        "not_a_main_link",
        "This is a channel link. Add channels to its main link.",
      );
    }
  }
  const mainKey = main ? main.external_key : item.ref && "key" in item.ref ? item.ref.key : null;
  const found = new Map<string, LinkRow>();
  const toMake: string[] = [];
  const skipped: SkippedChannel[] = [];
  for (const c of item.keys) {
    const inGroup =
      main && main.group_id !== null
        ? state.groupLinks.find((l) => l.group_id === main.group_id && l.channel === c)
        : undefined;
    const key = mainKey === null ? null : channelExternalKey(mainKey, c);
    const holder = key === null ? undefined : state.keyLinks.find((l) => l.external_key === key);
    // The derived key belongs to a link that is not this channel of this group: another
    // request used that text as its own key. Nothing is made.
    if (holder && holder.id !== inGroup?.id) {
      throw new ServiceError(
        409,
        "external_key_taken",
        `Another link has the external key ${key}. It is the key of the ${c} channel link of this link, so the channel link cannot be made.`,
        "external_key",
      );
    }
    if (inGroup && inGroup.deleted_at !== null) {
      skipped.push({ channel: c, id: inGroup.id, slug: inGroup.slug, reason: "deleted" });
    } else if (inGroup) {
      found.set(c, inGroup);
    } else {
      toMake.push(c);
    }
  }
  return { main, mainKey, found, toMake, skipped };
}

/** The 409 or 400 answer for a slug of a new link that cannot be used. */
function slugError(
  slug: string,
  reason: "taken" | "taken_deleted" | "taken_yourls",
  channel: string | null,
): ServiceError {
  const text =
    reason === "taken"
      ? "is taken."
      : reason === "taken_deleted"
        ? "belonged to a deleted link. It cannot be used again."
        : `cannot be used. ${YOURLS_KEYWORD_TEXT}`;
  const what =
    channel === null ? `The slug ${slug}` : `The slug ${slug} of the ${channel} channel link`;
  return new ServiceError(409, `slug_${reason}`, `${what} ${text}`, "slug");
}

/**
 * The final URL of each destination of a channel link (review D3): the destinations of its main
 * link, with the UTM values of the main link and the channel's `utm_source` and `utm_medium`.
 * 400 (`final_url_too_long`, field `channels`) when one is too long.
 */
function checkChannelUrls(
  destination: string,
  mainUtm: Utm,
  targeting: string | null,
  l: Pick<NewChannelLink, "channel" | "source" | "medium">,
): void {
  const utm: Utm = { ...mainUtm, source: l.source, medium: l.medium ?? mainUtm.medium };
  checkFinalUrls(destination, utm, targeting, { field: "channels", channel: l.channel });
}

/**
 * The checks of an item that makes links, only for the links that it makes (Q76): the
 * template, the channels, the length of the derived keys, and the rules of a new main link.
 */
function checkItem(
  item: Item,
  decision: Decision,
  state: State,
  caseSensitive: boolean,
  now: number,
): Planned {
  const { main, mainKey, toMake } = decision;
  let template: Utm | null = null;
  if (item.template !== null) {
    const row = state.templates.get(item.template);
    if (!row) throw unknownTemplate();
    template = templateUtm(row);
  }
  const channels: ChannelRow[] = [];
  for (const c of toMake) {
    const row = state.channels.get(c);
    if (!row) {
      throw new ServiceError(
        400,
        "unknown_channel",
        `There is no channel ${JSON.stringify(c)} on this domain.`,
        "channels",
      );
    }
    if (mainKey !== null && channelExternalKey(mainKey, c).length > EXTERNAL_KEY_MAX) {
      throw new ServiceError(
        400,
        "external_key_too_long",
        `With channels, the external key, ":", and the channel key can have at most ${EXTERNAL_KEY_MAX} characters.`,
        "external_key",
      );
    }
    channels.push(row);
  }
  const input = item.input;
  let fixed: string | null = null;
  let destination = "";
  let tags: string[] = [];
  let rules: CheckedRules = {};
  if (!main) {
    if (!input) throw notFound();
    destination = checkDestination(input.destination);
    parseUtm(input.utm);
    rules = checkRules(input, now);
    tags = normalizeTags(input.tags) ?? [];
    if (input.slug) {
      const problem = slugProblem(input.slug);
      if (problem) {
        throw new ServiceError(
          400,
          problem === "reserved" ? "slug_reserved" : "slug_invalid",
          SLUG_PROBLEM_TEXT[problem],
          "slug",
        );
      }
      fixed = normalizeSlug(input.slug, caseSensitive);
    }
  }
  return {
    item,
    decision,
    template,
    channels,
    destination,
    tags,
    fixed,
    mainSlug: main ? main.slug : (fixed ?? ""),
    channelLinks: [],
    rules,
  };
}

/** The slugs of the links that an item makes. */
function newSlugsOf(p: Planned): string[] {
  return [...(p.decision.main ? [] : [p.mainSlug]), ...p.channelLinks.map((l) => l.slug)];
}

/** True when the main slug of an item is random: a new main link without a slug. */
function isRandom(p: Planned): boolean {
  return !p.decision.main && p.fixed === null;
}

/** The channel of a new link of an item, by slug, or null for its main link. */
function channelOf(p: Planned, slug: string): string | null {
  return p.channelLinks.find((l) => l.slug === slug)?.channel ?? null;
}

/**
 * The slugs of the new links of every item. A random main slug is made again when it, or a
 * channel slug made from it, is taken, reserved by YOURLS, or used by another item. A slug
 * that the client fixed, or a channel slug made from it or from the slug of a main link
 * that exists, fails its item: 409 when a link or YOURLS has it, 400 when another item of
 * the request has it.
 *
 * Returns false when the round must start again: the slug read found a link that the
 * request itself names (by its key), which another request made after the read.
 */
async function planSlugs(
  db: D1Database,
  domain: DomainRow,
  planned: Planned[],
  state: State,
  errors: ItemErrors,
  random: GroupRandom,
): Promise<boolean> {
  const caseSensitive = domain.case_sensitive === 1;
  const ownKeys = new Set<string>();
  for (const p of planned) {
    const key = p.decision.mainKey;
    if (key === null) continue;
    // The key of a main link that the read found is not in the set: a slug that this link
    // has is a plain conflict, in every round. With it, the round started again until the
    // answer was 503 (review finding G3).
    if (!p.decision.main) ownKeys.add(key);
    for (const c of p.decision.toMake) ownKeys.add(channelExternalKey(key, c));
  }
  const alive = () => planned.filter((p) => !errors.has(p.item.index));
  let fresh = new Set(planned.filter(isRandom));
  for (let attempt = 0; attempt < SLUG_TRIES; attempt++) {
    for (const p of alive()) if (fresh.has(p)) p.mainSlug = random.slug();
    fresh = new Set();
    for (const p of alive()) {
      errors.run(p.item.index, () => {
        p.channelLinks = p.channels.map((ch) => {
          const slug = normalizeSlug(channelSlug(p.mainSlug, ch.suffix), caseSensitive);
          const problem = channelSlugProblem(slug, ch.key);
          if (problem) throw problem;
          const key = p.decision.mainKey;
          return {
            slug,
            channel: ch.key,
            external_key: key === null ? null : channelExternalKey(key, ch.key),
            source: ch.source,
            medium: ch.medium,
            main: p.mainSlug,
            link_source: p.item.actor.source,
            created_by: p.item.actor.userId,
            app_hold: holdsNewLinks(p.item.actor, p.item.input) ? 1 : null,
          };
        });
      });
    }
    // Every slug of the request is there one time. Inside one item the rules already make
    // this so (slug endings are unique on a domain, a channel key counts one time). Across
    // the items of a bulk request, a random slug is made again and a fixed one fails.
    const owner = new Map<string, Planned>();
    for (const p of alive()) {
      for (const slug of newSlugsOf(p)) {
        const other = owner.get(slug);
        if (!other) {
          owner.set(slug, p);
        } else if (other === p) {
          errors.add(
            p.item.index,
            new ServiceError(
              400,
              "duplicate_in_request",
              "Two links of this request have the same slug or the same external key.",
            ),
          );
        } else if (isRandom(p)) {
          fresh.add(p);
        } else if (isRandom(other)) {
          fresh.add(other);
        } else {
          errors.add(other.item.index, duplicateSlug(slug, channelOf(other, slug), p.item.index));
          errors.add(p.item.index, duplicateSlug(slug, channelOf(p, slug), other.item.index));
        }
      }
    }
    if (fresh.size > 0) continue;
    // A slug that the YOURLS install of the domain gave out before (Q54).
    const yourls = state.reservation;
    if (yourls) {
      for (const p of alive()) {
        const reserved = newSlugsOf(p).find((slug) =>
          isSequentialKeyword(slug, yourls.nextId, yourls.convert, caseSensitive),
        );
        if (reserved === undefined) continue;
        if (isRandom(p)) fresh.add(p);
        else errors.add(p.item.index, slugError(reserved, "taken_yourls", channelOf(p, reserved)));
      }
      if (fresh.size > 0) continue;
    }
    const slugs = alive().flatMap(newSlugsOf);
    if (slugs.length === 0) return true;
    const taken = (await linksBySlugStatement(db, domain.id, slugs).all<LinkRow>()).results;
    // Another request made a link that this request names (its key) after the read: start
    // the next round, which returns it.
    if (taken.some((l) => l.external_key !== null && ownKeys.has(l.external_key))) return false;
    for (const link of taken) {
      const p = owner.get(link.slug);
      if (!p || errors.has(p.item.index)) continue;
      if (isRandom(p)) {
        fresh.add(p);
      } else {
        const reason = link.deleted_at === null ? "taken" : "taken_deleted";
        errors.add(p.item.index, slugError(link.slug, reason, channelOf(p, link.slug)));
      }
    }
    if (fresh.size === 0) return true;
  }
  throw new ServiceError(503, "no_free_slug", "No free random slug was found. Try again.");
}

/**
 * One write round for the items that make links. Returns the answer for every item, or
 * null when the round must start again (the batch failed on a constraint, or the slug read
 * found a link that the request itself names).
 */
async function makeRound(
  db: D1Database,
  domain: DomainRow,
  state: State,
  decided: { item: Item; decision: Decision }[],
  errors: ItemErrors,
  budget: ApiBudget,
  options: ManyOptions,
  now: number,
): Promise<BulkResult | null> {
  const d = domain.id;
  const random = options.random ?? randomValues;

  // Checks only for links that must be made (Q76).
  const planned: Planned[] = [];
  for (const { item, decision } of decided) {
    if (decision.main && decision.toMake.length === 0) continue;
    errors.run(item.index, () => {
      planned.push(checkItem(item, decision, state, domain.case_sensitive === 1, now));
    });
  }
  if (!(await planSlugs(db, domain, planned, state, errors, random))) return null;

  // The new rows, and their count (Q79): an upper bound, never lower than the rows written.
  const groups: NewGroup[] = [];
  const mains: NewMainLink[] = [];
  const joins: GroupJoin[] = [];
  const channelLinks: NewChannelLink[] = [];
  const tagSets: TagSet[] = [];
  const copyTo: NewChannelLink[] = [];
  const groupIds = new Set<number>();
  const newGroupId = () => {
    let id = random.groupId();
    while (groupIds.has(id)) id = random.groupId();
    groupIds.add(id);
    return id;
  };
  const count: ApiRows = { rows: API_ROWS.usage, copies: [], domainId: d };
  let copied = 0;
  // New main links with a link password: their hash is made after the budget check.
  const withPassword: { item: Item; password: string; main: NewMainLink }[] = [];
  // New main links and their destinations, for the Safe Browsing check after the budget check.
  const newMains: { item: Item; main: NewMainLink; targets: SafetyTarget[] }[] = [];
  // The new links in the order of the answer, with the size of their text in a webhook body,
  // for the `links.created` events (Q81).
  const texts: NewLinkText[] = [];
  const channelText = (
    base: Partial<LinkRow>,
    l: NewChannelLink,
    extraTags: number,
    tags: string[],
  ) =>
    texts.push({
      slug: l.slug,
      size: linkTextSize(
        {
          ...base,
          slug: l.slug,
          utm_source: l.source,
          utm_medium: l.medium ?? base.utm_medium ?? null,
          external_key: l.external_key,
          channel: l.channel,
          source: l.link_source,
        },
        tags,
        domain.hostname,
        extraTags,
      ),
    });
  for (const p of planned) {
    if (errors.has(p.item.index)) continue;
    const main = p.decision.main;
    const input = p.item.input;
    if (!main && input) {
      // `{slug}` in a template value becomes the main slug (Q75). `utm` wins. The final URL of
      // each destination of the main link and of each channel link must fit (review D3).
      const targeting = newLinkRules(p.rules).targeting ?? null;
      const utm = errors.value(p.item.index, () => {
        const u = applyUtm(p.template, input.utm, p.mainSlug);
        checkFinalUrls(p.destination, u, targeting);
        for (const l of p.channelLinks) checkChannelUrls(p.destination, u, targeting, l);
        return u;
      });
      if (!utm) continue;
      const groupId = p.channelLinks.length > 0 ? newGroupId() : null;
      const password = p.rules.password ?? null;
      const fields = {
        slug: p.mainSlug,
        destination: p.destination,
        title: input.title || null,
        status_code: input.status_code ?? domain.default_status,
        query_mode: input.query_mode ?? "pass",
        ...utmColumns(utm),
        source: p.item.actor.source,
        external_key: p.decision.mainKey,
        ...newLinkRules(p.rules),
        // Only `has_password` is in a body: any text counts the same.
        password_hash: password === null ? null : "",
      };
      texts.push({ slug: p.mainSlug, size: linkTextSize(fields, p.tags, domain.hostname) });
      for (const l of p.channelLinks) channelText(fields, l, 0, p.tags);
      const newMain: NewMainLink = {
        slug: p.mainSlug,
        destination: p.destination,
        title: input.title || null,
        status_code: input.status_code ?? domain.default_status,
        query_mode: input.query_mode ?? "pass",
        ...utmColumns(utm),
        note: input.note || null,
        source: p.item.actor.source,
        external_key: p.decision.mainKey,
        created_by: p.item.actor.userId,
        app_hold: holdsNewLinks(p.item.actor, p.item.input) ? 1 : null,
        group_id: groupId,
        ...newLinkRules(p.rules),
        password_hash: null,
      };
      mains.push(newMain);
      newMains.push({
        item: p.item,
        main: newMain,
        targets: linkTargets(p.destination, newMain.targeting),
      });
      if (password !== null) {
        withPassword.push({ item: p.item, password, main: newMain });
        count.rows += API_ROWS.audit;
      }
      if (groupId !== null) {
        groups.push({ id: groupId, name: p.mainSlug, destination: p.destination });
        count.rows += API_ROWS.group;
      }
      if (p.tags.length > 0) tagSets.push({ slugs: newSlugsOf(p), tags: p.tags });
      count.rows +=
        (1 + p.channelLinks.length) * (API_ROWS.link + API_ROWS.tag * p.tags.length) +
        p.channelLinks.length * API_ROWS.channel;
    } else if (main) {
      // The final URL of each new channel link of a main link that exists (review D3).
      const fits = errors.run(p.item.index, () => {
        for (const l of p.channelLinks) {
          checkChannelUrls(main.destination, utmOf(main), main.targeting, l);
        }
      });
      if (!fits) continue;
      if (main.group_id === null) {
        // Read before, so the gate fails the batch when another request made a group since.
        joins.push({ slug: main.slug, group: newGroupId() });
        count.rows += API_ROWS.group + API_ROWS.joinGroup;
      }
      copyTo.push(...p.channelLinks);
      count.rows += p.channelLinks.length * (API_ROWS.link + API_ROWS.channel);
      for (const l of p.channelLinks) channelText(main, l, state.mainTags.get(main.id) ?? 0, []);
      // The tags of the main link are copied inside SQL, and counted there too.
      const perTag = API_ROWS.tag * p.channelLinks.length;
      count.copies.push({ slug: main.slug, rows: perTag });
      copied += perTag * (state.mainTags.get(main.id) ?? 0);
    }
    channelLinks.push(...p.channelLinks);
  }
  errors.throwIfAny();

  // The `links.created` events (Q81): one outbox row for each event and webhook, written in
  // this batch. Their rows count too: inside SQL by the webhooks of the domain, and here by
  // the webhooks that the read found.
  const events = createdEvents(texts, newEventId());
  count.outbox = API_ROWS.outbox * events.length;

  // The count, checked before the write and again by the gate inside the batch.
  const rows = count.rows + copied + count.outbox * state.createdHooks;
  const fits =
    budget.kind === "full"
      ? apiRowsFit(options.config, state.usage, rows)
      : rows <= (state.allowed ?? 0);
  if (!fits) throw budgetReached(now);

  // Safe Browsing (Q115), after every other check and the budget, one time for an item.
  await checkNewMains(newMains, budget, options, now);

  // A link password is hashed one time for its item, also over rounds, and only now: after
  // every check and the budget. The main link stores the hash, and its channel links copy it
  // inside SQL, so the links of an item share one hash.
  for (const w of withPassword) {
    w.item.passwordHash ??= await requireHasher(options.hash)(w.password);
    w.main.password_hash = w.item.passwordHash;
  }

  const day = dayOf(now);
  const statements: D1PreparedStatement[] = [
    apiBudgetGate(db, day, budget, count),
    addApiRows(db, day, count),
  ];
  if (groups.length > 0) statements.push(insertGroupsStatement(db, d, groups, now));
  if (mains.length > 0) {
    statements.push(
      insertMainLinksStatement(db, d, mains, now),
      mainLinksGate(db, d, mains, day, now),
    );
  }
  if (joins.length > 0) statements.push(...groupForMainsStatements(db, d, joins, day, now));
  if (channelLinks.length > 0) {
    statements.push(
      insertChannelLinksStatement(db, d, channelLinks, now),
      channelLinksGate(db, d, channelLinks, day),
    );
  }
  const newSlugs = planned.flatMap(newSlugsOf);
  statements.push(insertTotalsBySlugStatement(db, d, newSlugs));
  if (tagSets.length > 0) statements.push(insertTagsBySlugStatement(db, d, tagSets));
  if (copyTo.length > 0) statements.push(copyMainTagsStatement(db, d, copyTo));
  // The audit row of each new main link with a password (its channel links share it).
  for (const w of withPassword) {
    statements.push(
      passwordAuditBySlugStatement(
        db,
        d,
        [w.main.slug],
        passwordAudit("link_password_set", w.item.actor, domain),
        now,
      ),
    );
  }
  const outboxAt = statements.length;
  if (events.length > 0) statements.push(linksCreatedStatement(db, d, events, now));

  // The links of the answer, as they are after the write: every item, in order.
  const plannedOf = new Map(planned.map((p) => [p.item, p]));
  const answers = decided.map(({ item, decision }) => {
    const p = plannedOf.get(item);
    const slugOf = new Map(p?.channelLinks.map((l) => [l.channel, l.slug]));
    return [
      p ? p.mainSlug : (decision.main as LinkRow).slug,
      ...item.keys.flatMap((c) => slugOf.get(c) ?? decision.found.get(c)?.slug ?? []),
    ];
  });
  const answerSlugs = answers.flat();
  const readAt = statements.length;
  statements.push(
    linksBySlugStatement(db, d, answerSlugs),
    tagsBySlugStatement(db, d, answerSlugs),
  );

  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (e) {
    if (isConstraintError(e)) return null;
    throw e;
  }
  const linkRows = (results[readAt]?.results ?? []) as LinkRow[];
  const tagRows = (results[readAt + 1]?.results ?? []) as { link_id: number; tag: string }[];
  const bySlug = new Map(linkRows.map((r) => [r.slug, r]));
  const made = new Set(newSlugs);
  return {
    items: answers.map((slugs, i) => ({
      links: slugs.map((slug) => {
        const link = bySlug.get(slug);
        if (!link) throw new Error("A link of the answer was not read.");
        return {
          link,
          tags: tagRows.filter((t) => t.link_id === link.id).map((t) => t.tag),
          created: made.has(slug),
        };
      }),
      skipped: decided[i]?.decision.skipped ?? [],
    })),
    outbox: events.length > 0 ? (results[outboxAt]?.meta.changes ?? 0) : 0,
  };
}

/**
 * The Safe Browsing check of the new main links of a round (Q115). Their channel links copy
 * the result of their main link inside SQL: they have the same destination and targeting.
 *
 * - No key: no request, the links have no result (NULL).
 * - One request (`POST /links` with channels): one check for the destinations of the link. A
 *   match refuses the request with `422` (`UnsafeDestinationError`). A failed check makes the
 *   links `pending`.
 * - Bulk create with the Paid plan values (`D1_WRITE_BUDGET=0`): the destinations of every new
 *   link are checked in the request. One match refuses the whole request (`422`, every item
 *   that matched is listed), as bulk create is all or nothing.
 * - Bulk create with the Free plan values: no request. 100 links can need 3,000 hashes, too much
 *   CPU time for one request there. The links are `pending`, and the checks run checks them.
 *
 * The result is kept on the item, so a request of more rounds checks one time.
 */
async function checkNewMains(
  newMains: { item: Item; main: NewMainLink; targets: SafetyTarget[] }[],
  budget: ApiBudget,
  options: ManyOptions,
  now: number,
): Promise<void> {
  const safety = options.safety ?? NO_SAFETY;
  const todo = newMains.filter((m) => m.item.safety === undefined);
  if (todo.length > 0) {
    const bulk = budget.kind === "import";
    if (safety.key === null) {
      for (const m of todo) m.item.safety = NO_RESULT;
    } else if (bulk && options.config.d1WriteBudget !== 0) {
      for (const m of todo) m.item.safety = safetyColumns("later", now);
    } else {
      const outcome = await checkTargetLists(
        safety,
        todo.map((m) => m.targets),
      );
      if (outcome.kind === "checked") {
        const hits = todo.flatMap((m, i) => {
          const hit = outcome.hits[i];
          return hit ? [{ item: m.item, hit }] : [];
        });
        const first = hits[0];
        if (first && !bulk) throw new UnsafeDestinationError(first.hit.threat, first.hit.field);
        if (first) {
          const n = hits.length;
          throw new ItemsError(
            422,
            "unsafe_destination",
            `${n} ${n === 1 ? "item" : "items"} of the request may have an unsafe destination. Advisory provided by Google. Nothing was made.`,
            hits.map(({ item, hit }) => ({
              index: item.index,
              status: 422,
              field: hit.field,
              code: "unsafe_destination",
              message: unsafeMessage(hit.threat, hit.field),
              threat: hit.threat,
            })),
          );
        }
      }
      const kind = outcome.kind === "checked" ? "ok" : outcome.kind;
      for (const m of todo) m.item.safety = safetyColumns(kind, now);
    }
  }
  for (const m of newMains) Object.assign(m.main, m.item.safety ?? NO_RESULT);
}

/** True when a D1 error is a constraint failure: a UNIQUE index or a gate statement. */
function isConstraintError(error: unknown): boolean {
  return error instanceof Error && /constraint failed/i.test(error.message);
}
