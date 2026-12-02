import { CHANNELS_PER_REQUEST_MAX } from "../../shared/channels";
import { dayOf, dayStart } from "../../shared/day";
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
import { apiRowsFit, type UsageNumbers } from "../budget";
import type { Config } from "../config";
import { channelsByKeyStatement } from "../db/channels";
import {
  channelLinksGate,
  copyMainTagsStatement,
  derivedKeyLinksStatement,
  groupChannelLinksStatement,
  groupForMainStatements,
  insertChannelLinksStatement,
  insertGroupStatement,
  insertTagsBySlugStatement,
  insertTotalsBySlugStatement,
  linksBySlugStatement,
  type MainRef,
  mainLinkStatement,
  mainTagCountStatement,
  type NewChannelLink,
  tagsBySlugStatement,
} from "../db/groups";
import {
  parseReservation,
  type ReservationRow,
  type YourlsReservation,
  yourlsReservationStatement,
} from "../db/import-runs";
import { insertLinkStatement, tagsForLinks } from "../db/links";
import { templateStatement, templateUtm } from "../db/templates";
import type { ChannelRow, DomainRow, LinkRow, UtmTemplateRow } from "../db/types";
import { type ApiRows, addApiRows, apiBudgetGate, readUsage } from "../db/write-usage";
import {
  type Actor,
  applyUtm,
  type CreateResult,
  checkDestination,
  createParsedLink,
  keyDeleted,
  keyIsChannelLink,
  normalizeTags,
  parseInput,
  parseUtm,
  randomSlug,
  ruleError,
  ServiceError,
  unknownTemplate,
  utmColumns,
  YOURLS_KEYWORD_TEXT,
} from "./service";

/**
 * One code path for a request that makes more than one link (docs/plan-phase-3.md,
 * section 3, "POST /links" and "Groups"): a main link with channel links (Q73), and "Add
 * channel" in the admin. The single-link path of Phase 1 (`createParsedLink()`) stays as it
 * is. Each request runs in rounds:
 *
 * 1. Read (one batch): the main link (by its external key or its ID), the channel links of
 *    its group, the links of the derived keys (`<key>:<channel>`), the channels, the
 *    template, today's write usage, and the YOURLS keyword numbers (Q54).
 * 2. Decide what must be made (get or create for each key, Q76). A link that exists is
 *    returned as it is. The kinds of the links that are found are checked: a main key that
 *    finds a channel link and a derived key that another link holds get 409.
 * 3. Check the template, the channels, and the slugs, only for links that must be made. So
 *    a publish again works after its template or a channel was deleted.
 * 4. Write one batch: the budget gate (Q79), the row count, the group, the links, their
 *    `link_totals` rows, and their tags. The group statements of src/db/groups.ts find the
 *    group inside SQL and have gate statements, so two requests at the same time cannot
 *    split a group.
 * 5. When the batch fails on a constraint (a UNIQUE index or a gate), start the next round:
 *    its read finds what changed and classifies the failure. It never guesses from the error
 *    text. A random slug and a random group ID are made again in each round. After
 *    `MAX_ROUNDS` rounds: 503.
 */

/** Rounds of read and write for one request. */
export const MAX_ROUNDS = 3;

/** Random slugs to try in one round when a random main slug or its channel slugs are taken. */
const SLUG_TRIES = 5;

/**
 * Written rows, an upper bound (measured on the local D1, docs/plan-phase-3.md, section 6).
 * The test of the count compares it with `meta.rows_written`.
 */
export const API_ROWS = {
  /** The link row, the slug, key, and date index rows, the group index row, the `link_totals` row and its index row. */
  link: 7,
  /** A `link_tags` row and its two index rows. */
  tag: 3,
  /** A `destination_groups` row. */
  group: 1,
  /** A main link that exists joins its new group: the row and the group index row. */
  joinGroup: 2,
  /** The `write_usage` row of the count. */
  usage: 1,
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
}

/** A channel whose link was deleted: it is not made again (Q76). */
export interface SkippedChannel {
  channel: string;
  id: number;
  slug: string;
  reason: "deleted";
}

export interface ManyResult {
  /** The main link first, then the channel links in the order of the request. */
  links: CreateResult[];
  skipped: SkippedChannel[];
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
    return { links: [await createParsedLink(db, domain, input, actor)], skipped: [] };
  }
  return run(
    db,
    domain,
    {
      ref: input.external_key ? { key: input.external_key } : null,
      input,
      keys,
      template: input.template ?? null,
    },
    actor,
    options,
  );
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
  return run(
    db,
    domain,
    { ref: { id: mainId }, input: null, keys, template: null },
    actor,
    options,
  );
}

interface ManyRequest {
  /** How the main link is named. Null: a new main link without an external key. */
  ref: MainRef | null;
  /** The fields of a new main link. Null for "Add channel": the main link exists. */
  input: LinkCreateInput | null;
  keys: string[];
  template: number | null;
}

interface State {
  main: LinkRow | null;
  /** The channel links of the main link's group, deleted or not. */
  groupLinks: LinkRow[];
  /** The links of the derived keys, deleted or not. */
  keyLinks: LinkRow[];
  /** The main link's number of tags. */
  mainTags: number;
  channels: Map<string, ChannelRow>;
  template: UtmTemplateRow | null;
  usage: UsageNumbers | null;
  reservation: YourlsReservation | null;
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

/** One planned write: the slugs and the values of the new links. */
interface Planned {
  mainSlug: string;
  channelLinks: NewChannelLink[];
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

async function run(
  db: D1Database,
  domain: DomainRow,
  req: ManyRequest,
  actor: Actor,
  options: ManyOptions,
): Promise<ManyResult> {
  const clock = options.now ?? Date.now;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const now = clock();
    const state = await readState(db, domain, req, now);
    const decision = decide(req, state);
    if (!decision.main || decision.toMake.length > 0) {
      const result = await makeRound(db, domain, req, state, decision, actor, options, now);
      if (result) return result;
      continue;
    }
    // Every link exists: return them as they are. Nothing is written.
    const links = [decision.main, ...req.keys.flatMap((k) => decision.found.get(k) ?? [])];
    const tags = await tagsForLinks(
      db,
      domain.id,
      links.map((l) => l.id),
    );
    return {
      links: links.map((link) => ({ link, tags: tags.get(link.id) ?? [], created: false })),
      skipped: decision.skipped,
    };
  }
  // Random values or a race that did not end in time: the client sends the request again.
  throw new ServiceError(503, "try_again", "The links changed at the same time. Try again.");
}

async function readState(
  db: D1Database,
  domain: DomainRow,
  req: ManyRequest,
  now: number,
): Promise<State> {
  const d = domain.id;
  const statements: D1PreparedStatement[] = [
    channelsByKeyStatement(db, d, req.keys),
    readUsage(db, dayOf(now)),
    yourlsReservationStatement(db, d),
  ];
  if (req.template !== null) statements.push(templateStatement(db, d, req.template));
  const refAt = statements.length;
  if (req.ref) {
    statements.push(
      mainLinkStatement(db, d, req.ref),
      groupChannelLinksStatement(db, d, req.ref),
      derivedKeyLinksStatement(db, d, req.ref, req.keys),
      mainTagCountStatement(db, d, req.ref),
    );
  }
  const results = await db.batch(statements);
  const rows = <T>(i: number) => (results[i]?.results ?? []) as T[];
  return {
    channels: new Map(rows<ChannelRow>(0).map((c) => [c.key, c])),
    usage: rows<UsageNumbers>(1)[0] ?? null,
    reservation: parseReservation(rows<ReservationRow>(2)),
    template: req.template !== null ? (rows<UtmTemplateRow>(3)[0] ?? null) : null,
    main: req.ref ? (rows<LinkRow>(refAt)[0] ?? null) : null,
    groupLinks: req.ref ? rows<LinkRow>(refAt + 1) : [],
    keyLinks: req.ref ? rows<LinkRow>(refAt + 2) : [],
    mainTags: req.ref ? (rows<{ n: number }>(refAt + 3)[0]?.n ?? 0) : 0,
  };
}

/** Get or create for the main key and each channel key (Q76), with the kind checks. */
function decide(req: ManyRequest, state: State): Decision {
  const main = state.main;
  if (req.ref && "key" in req.ref && main) {
    if (main.deleted_at !== null) throw keyDeleted();
    if (main.channel !== null) throw keyIsChannelLink();
  }
  if (req.ref && "id" in req.ref) {
    if (!main || main.deleted_at !== null) throw notFound();
    if (main.channel !== null) {
      throw new ServiceError(
        400,
        "not_a_main_link",
        "This is a channel link. Add channels to its main link.",
      );
    }
  }
  const mainKey = main ? main.external_key : req.ref && "key" in req.ref ? req.ref.key : null;
  const found = new Map<string, LinkRow>();
  const toMake: string[] = [];
  const skipped: SkippedChannel[] = [];
  for (const c of req.keys) {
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
 * One write round. Returns the result, or null when the round must start again (the batch
 * failed on a constraint, or the slug read found a link that the request itself names).
 */
async function makeRound(
  db: D1Database,
  domain: DomainRow,
  req: ManyRequest,
  state: State,
  decision: Decision,
  actor: Actor,
  options: ManyOptions,
  now: number,
): Promise<ManyResult | null> {
  const d = domain.id;
  const caseSensitive = domain.case_sensitive === 1;
  const random = options.random ?? randomValues;
  const { main, mainKey, toMake } = decision;

  // Checks only for links that must be made (Q76).
  let template: Utm | null = null;
  if (req.template !== null) {
    if (!state.template) throw unknownTemplate();
    template = templateUtm(state.template);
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
  const input = req.input;
  let fixed: string | null = null;
  let destination = "";
  let tags: string[] = [];
  if (!main) {
    if (!input) throw notFound();
    destination = checkDestination(input.destination);
    parseUtm(input.utm);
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

  // The slugs: a random main slug is made again when it, or a channel slug made from it, is
  // taken. A slug that the client fixed, or a channel slug made from it or from the slug of
  // a main link that exists, gets 409.
  const ownKeys = new Set<string>();
  if (mainKey !== null) {
    ownKeys.add(mainKey);
    for (const c of toMake) ownKeys.add(channelExternalKey(mainKey, c));
  }
  let planned: Planned | null = null;
  for (let attempt = 0; attempt < SLUG_TRIES && !planned; attempt++) {
    const mainSlug = main ? main.slug : (fixed ?? random.slug());
    const channelLinks: NewChannelLink[] = channels.map((ch) => {
      const slug = normalizeSlug(channelSlug(mainSlug, ch.suffix), caseSensitive);
      const problem = channelSlugProblem(slug, ch.key);
      if (problem) throw ruleError(problem);
      return {
        slug,
        channel: ch.key,
        external_key: mainKey === null ? null : channelExternalKey(mainKey, ch.key),
        source: ch.source,
        medium: ch.medium,
      };
    });
    const newSlugs = [...(main ? [] : [mainSlug]), ...channelLinks.map((l) => l.slug)];
    // Every slug and every key of the request is there one time. For one main link the
    // rules already make this so (slug endings are unique on a domain, a channel key counts
    // one time), so this only guards the rule; bulk create checks it across its items.
    const keyList = [
      ...(mainKey === null ? [] : [mainKey]),
      ...channelLinks.flatMap((l) => l.external_key ?? []),
    ];
    if (new Set(newSlugs).size !== newSlugs.length || new Set(keyList).size !== keyList.length) {
      throw new ServiceError(
        400,
        "duplicate_in_request",
        "Two links of this request have the same slug or the same external key.",
      );
    }
    const channelOf = (slug: string) => channelLinks.find((l) => l.slug === slug)?.channel ?? null;
    const yourls = state.reservation;
    const reserved = yourls
      ? newSlugs.find((slug) =>
          isSequentialKeyword(slug, yourls.nextId, yourls.convert, caseSensitive),
        )
      : undefined;
    let problem: ServiceError | null = null;
    if (reserved !== undefined) {
      problem = slugError(reserved, "taken_yourls", channelOf(reserved));
    } else {
      const taken = (await linksBySlugStatement(db, d, newSlugs).all<LinkRow>()).results;
      // Another request made a link that this request names (its key) after the read:
      // start the next round, which returns it.
      if (taken.some((l) => l.external_key !== null && ownKeys.has(l.external_key))) return null;
      const first = taken[0];
      if (first) {
        problem = slugError(
          first.slug,
          first.deleted_at === null ? "taken" : "taken_deleted",
          channelOf(first.slug),
        );
      }
    }
    if (!problem) {
      planned = { mainSlug, channelLinks };
    } else if (main || fixed !== null) {
      throw problem;
    }
  }
  if (!planned) {
    throw new ServiceError(503, "no_free_slug", "No free random slug was found. Try again.");
  }

  // The count (Q79), checked before the write and again by the gate inside the batch.
  const { mainSlug, channelLinks } = planned;
  const newLinks = channelLinks.length + (main ? 0 : 1);
  const count: ApiRows = {
    rows:
      API_ROWS.usage +
      newLinks * (API_ROWS.link + (main ? 0 : API_ROWS.tag * tags.length)) +
      (main ? (main.group_id === null ? API_ROWS.group + API_ROWS.joinGroup : 0) : API_ROWS.group),
    perMainTag: main ? API_ROWS.tag * channelLinks.length : 0,
    domainId: d,
    mainSlug: main ? main.slug : null,
  };
  if (!apiRowsFit(options.config, state.usage, count.rows + count.perMainTag * state.mainTags)) {
    throw budgetReached(now);
  }

  const day = dayOf(now);
  const groupId = random.groupId();
  const channelSlugs = channelLinks.map((l) => l.slug);
  const statements: D1PreparedStatement[] = [
    apiBudgetGate(db, day, options.config.d1WriteBudget, count),
    addApiRows(db, day, count),
  ];
  if (!main) {
    if (!input) throw notFound();
    statements.push(
      insertGroupStatement(db, d, groupId, mainSlug, destination, now),
      insertLinkStatement(
        db,
        d,
        {
          slug: mainSlug,
          destination,
          title: input.title || null,
          status_code: input.status_code ?? domain.default_status,
          query_mode: input.query_mode ?? "pass",
          // `{slug}` in a template value becomes the main slug (Q75). `utm` wins.
          ...utmColumns(applyUtm(template, input.utm, mainSlug)),
          note: input.note || null,
          source: actor.source,
          external_key: mainKey,
          created_by: actor.userId,
        },
        now,
        groupId,
      ),
    );
  } else if (main.group_id === null) {
    // Read before, so the gate fails the batch when another request made a group since.
    statements.push(...groupForMainStatements(db, d, mainSlug, groupId, day, now));
  }
  if (channelLinks.length > 0) {
    statements.push(
      insertChannelLinksStatement(db, d, mainSlug, channelLinks, actor, now),
      channelLinksGate(db, d, mainSlug, channelSlugs, day),
    );
  }
  const newSlugs = [...(main ? [] : [mainSlug]), ...channelSlugs];
  statements.push(insertTotalsBySlugStatement(db, d, newSlugs));
  if (!main && tags.length > 0) {
    statements.push(insertTagsBySlugStatement(db, d, newSlugs, tags));
  } else if (main && channelSlugs.length > 0) {
    statements.push(copyMainTagsStatement(db, d, mainSlug, channelSlugs));
  }
  // Task 9 adds the `links.created` outbox statement here, in the same batch.

  // The links of the answer, as they are after the write.
  const slugOf = new Map(channelLinks.map((l) => [l.channel, l.slug]));
  const answer = [
    mainSlug,
    ...req.keys.flatMap((c) => slugOf.get(c) ?? decision.found.get(c)?.slug ?? []),
  ];
  const readAt = statements.length;
  statements.push(linksBySlugStatement(db, d, answer), tagsBySlugStatement(db, d, answer));

  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (e) {
    if (isConstraintError(e)) return null;
    throw e;
  }
  const rows = (results[readAt]?.results ?? []) as LinkRow[];
  const tagRows = (results[readAt + 1]?.results ?? []) as { link_id: number; tag: string }[];
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const made = new Set(newSlugs);
  const links: CreateResult[] = [];
  for (const slug of answer) {
    const link = bySlug.get(slug);
    if (!link) throw new Error("A link of the answer was not read.");
    links.push({
      link,
      tags: tagRows.filter((t) => t.link_id === link.id).map((t) => t.tag),
      created: made.has(slug),
    });
  }
  return { links, skipped: decision.skipped };
}

/** True when a D1 error is a constraint failure: a UNIQUE index or a gate statement. */
function isConstraintError(error: unknown): boolean {
  return error instanceof Error && /constraint failed/i.test(error.message);
}
