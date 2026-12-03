import { dayOf, formatDay } from "../../../shared/day";
import { fathomEventProblem, isFathomSiteId } from "../../../shared/schemas";
import { canStartSlug, normalizeSlug } from "../../../shared/slug";
import { UTM_FIELDS, type UtmField } from "../../../shared/utm";
import { visibleDomains } from "../../auth/access";
import { createApiToken, parseScopes } from "../../auth/api-tokens";
import { logEvent } from "../../auth/events";
import { readConfig } from "../../config";
import { deleteApiTokenWithAudit, listApiTokens } from "../../db/api-tokens";
import { bioPublished } from "../../db/bio";
import {
  type DomainSettings,
  deleteDomainStatements,
  domainHasLinks,
  findDomainByHostname,
  findDomainById,
  insertDomain,
  updateDomain,
  updateDomainStatement,
} from "../../db/domains";
import {
  deleteFathomStatements,
  FATHOM_SITE_CHANGE_ROWS,
  FATHOM_STATE_ROWS,
  fathomRowCountStatement,
  fathomSiteAuditStatement,
  resetFathomStateStatement,
} from "../../db/fathom";
import { channelLinkCounts } from "../../db/groups";
import {
  type ChannelListMode,
  clearPasswordLock,
  countBrokenLinks,
  countFlaggedLinks,
  findLinkById,
  jumpLinks,
  listAllDomainLinks,
  tagsForLinks,
  utmValues,
} from "../../db/links";
import { countGrantSet, endGrantSetStatements, GRANT_DELETE_STEP } from "../../db/oauth-grants";
import { fathomStates } from "../../db/reports";
import type { DomainRow } from "../../db/types";
import { memberCounts } from "../../db/user-domains";
import { addApiRows, apiBudgetGate } from "../../db/write-usage";
import type { AppEnv } from "../../env";
import { type FathomState, parseFathomState } from "../../fathom/state";
import { queueCheck } from "../../health/service";
import { domainBaseUrl } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { isLocalMode, primaryHostname } from "../../http/host";
import { BULK_DELETE_BODY_MAX, removeLinks } from "../../links/bulk-delete";
import { BULK_TAGS_BODY_MAX, changeTags } from "../../links/bulk-tags";
import { addChannels, budgetReached, createLinks, type ManyResult } from "../../links/create-many";
import {
  type BaseUrl,
  changeLink,
  checkSlug,
  decodeCursor,
  encodeCursor,
  getAdminLink,
  LINK_SORTS,
  type LinkSort,
  linkPasswordHasher,
  onlyKnownFields,
  passwordLockFor,
  removeLink,
  ServiceError,
  searchLinkRows,
  toView,
} from "../../links/service";
import { runGated, StepRace } from "../../oauth/grants";
import { listStatsPart, runParts } from "../../reports/service";
import { requestSafety, safetyKey } from "../../safety/service";
import { deliverAfterResponse } from "../../webhooks/deliver";
import type { AdminApp } from "./index";
import {
  isOwner,
  jsonBody,
  noFields,
  requireDomainRole,
  requireDomainSession,
  requireFresh,
  requireOwner,
  requireSession,
} from "./index";

/** The largest page of the links list with `stats=1`: one range read for each link. */
const LIST_STATS_MAX = 50;

const CHANNEL_LIST_MODES: readonly ChannelListMode[] = ["fold", "only", "all"];

/**
 * The admin answer of a request that made links: `link` (the main link), `links` (all, the
 * main link first, each with `created`), and `skipped`. `201` when a link was made.
 */
function madeLinks(result: ManyResult, base: BaseUrl): Response {
  const links = result.links.map((l) => ({ ...toView(l.link, l.tags, base), created: l.created }));
  return json(
    { link: links[0], links, skipped: result.skipped },
    result.links.some((l) => l.created) ? 201 : 200,
  );
}

export function domainView(d: DomainRow) {
  return {
    id: d.id,
    hostname: d.hostname,
    isPrimary: d.is_primary === 1,
    caseSensitive: d.case_sensitive === 1,
    rootMode: d.root_mode,
    rootUrl: d.root_url,
    rootStatus: d.root_status,
    notFoundMode: d.not_found_mode,
    defaultStatus: d.default_status,
    // The Fathom site and the conversion event (Q118, Q121). Not secret: the site ID is in the
    // tracking code of the site. Never the token.
    fathomSiteId: d.fathom_site_id,
    fathomEvent: d.fathom_event,
    createdAt: new Date(d.created_at).toISOString(),
  };
}

/** The `fathom_state` of a domain for the owner: days as text, the time, and the code. */
function fathomStateView(state: FathomState | null) {
  if (!state) return null;
  return {
    through: state.day === null ? null : formatDay(state.day),
    from: state.from === null ? null : formatDay(state.from),
    code: state.code,
    at: new Date(state.at).toISOString(),
  };
}

/** A hostname typed by a user, lowercase and in ASCII (punycode), or null. */
export function normalizeHostname(env: AppEnv, value: unknown): string | null {
  if (typeof value !== "string") return null;
  let host: string;
  try {
    const raw = value
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "");
    if (!raw || /[:@\s]/.test(raw)) return null;
    host = new URL(`http://${raw}`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
  const labels = host.split(".");
  if (host.length > 253 || !labels.every((l) => label.test(l))) return null;
  if (labels.length < 2 && !(isLocalMode(env) && host === "localhost")) return null;
  return host;
}

/**
 * The URL of a root redirect: an absolute `http` or `https` URL with no user name and no
 * password before the host, as the destination of a link (`checkDestination()`). With them,
 * `https://bank.example@other.example/` would show one host and go to another. Throws
 * ServiceError (`invalid_root_url`).
 */
function checkRootUrl(value: unknown): string {
  const invalid = (message: string) =>
    new ServiceError(400, "invalid_root_url", message, "rootUrl");
  const protocol = () => invalid("Type a URL that starts with http:// or https://.");
  if (typeof value !== "string") throw protocol();
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw protocol();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw protocol();
  if (url.username !== "" || url.password !== "") {
    throw invalid(
      "The URL cannot have a user name or a password before the host (the part that ends with @).",
    );
  }
  return url.href;
}

function parseSettings(body: Record<string, unknown>, domain: DomainRow): DomainSettings {
  const s: DomainSettings = {};
  if (body.rootMode !== undefined) {
    if (body.rootMode !== "redirect" && body.rootMode !== "bio" && body.rootMode !== "not_found") {
      throw new ServiceError(
        400,
        "invalid_root",
        "The root can be a redirect, the link-in-bio page, or not found.",
        "rootMode",
      );
    }
    s.root_mode = body.rootMode;
  }
  if (body.rootUrl !== undefined) {
    if (body.rootUrl === null || body.rootUrl === "") s.root_url = null;
    // The stored URL, sent back as it is (the admin form sends it with each save, also when
    // the root is not a redirect): it stays without the check, so a URL from before a rule of
    // `checkRootUrl()` does not block the other settings. A new or changed URL is checked.
    else if (domain.root_url !== null && body.rootUrl === domain.root_url) {
      s.root_url = domain.root_url;
    } else s.root_url = checkRootUrl(body.rootUrl);
  }
  if (body.rootStatus !== undefined) {
    if (body.rootStatus !== 301 && body.rootStatus !== 302) {
      throw new ServiceError(
        400,
        "invalid_status",
        "The root redirect is 301 or 302.",
        "rootStatus",
      );
    }
    s.root_status = body.rootStatus;
  }
  if (body.notFoundMode !== undefined) {
    if (body.notFoundMode !== "page" && body.notFoundMode !== "redirect_root") {
      throw new ServiceError(
        400,
        "invalid_not_found",
        "Choose the 404 page or a redirect to the root.",
        "notFoundMode",
      );
    }
    s.not_found_mode = body.notFoundMode;
  }
  if (body.defaultStatus !== undefined) {
    if (body.defaultStatus !== 301 && body.defaultStatus !== 302) {
      throw new ServiceError(
        400,
        "invalid_status",
        "The default status is 301 or 302.",
        "defaultStatus",
      );
    }
    s.default_status = body.defaultStatus;
  }
  if (body.caseSensitive !== undefined) {
    if (typeof body.caseSensitive !== "boolean") {
      throw new ServiceError(
        400,
        "invalid_case",
        "caseSensitive is true or false.",
        "caseSensitive",
      );
    }
    s.case_sensitive = body.caseSensitive ? 1 : 0;
  }
  if (body.fathomSiteId !== undefined) {
    // Only `^[A-Za-z0-9]{1,32}$`, as it is typed: no trim, so a space is refused too.
    if (body.fathomSiteId === null || body.fathomSiteId === "") s.fathom_site_id = null;
    else if (isFathomSiteId(body.fathomSiteId)) s.fathom_site_id = body.fathomSiteId;
    else {
      throw new ServiceError(
        400,
        "invalid_fathom_site",
        "A Fathom site ID has 1 to 32 letters and digits only, for example CDBUGS.",
        "fathomSiteId",
      );
    }
  }
  if (body.fathomEvent !== undefined) {
    const text = typeof body.fathomEvent === "string" ? body.fathomEvent.trim() : null;
    if (body.fathomEvent === null || text === "") s.fathom_event = null;
    else {
      const problem = text === null ? "The event name is text." : fathomEventProblem(text);
      if (problem !== null) {
        throw new ServiceError(400, "invalid_fathom_event", problem, "fathomEvent");
      }
      s.fathom_event = text;
    }
  }
  const mode = s.root_mode ?? domain.root_mode;
  const url = s.root_url !== undefined ? s.root_url : domain.root_url;
  if (mode === "redirect" && !url) {
    throw new ServiceError(400, "invalid_root_url", "A redirect needs a URL.", "rootUrl");
  }
  return s;
}

/**
 * Saves the settings of a domain with a new Fathom site (Q121), or without one. The stored
 * Fathom numbers and `fathom_state` of the domain are of the old site, so they are deleted in
 * the same batch, after the `fathom_site_changed` audit row. The rows count in `api_rows`
 * behind the gate of the full `D1_WRITE_BUDGET` (Q79): 429 when they do not fit today, and
 * then nothing changes.
 */
async function changeFathomSite(
  env: AppEnv,
  domain: DomainRow,
  settings: DomainSettings,
  actor: { userId: number; ua: string | null },
): Promise<DomainRow> {
  const db = env.DB;
  const now = Date.now();
  const day = dayOf(now);
  const counted = await fathomRowCountStatement(db, domain.id).first<{ n: number }>();
  const count = {
    rows: Number(counted?.n ?? 0) + FATHOM_STATE_ROWS + FATHOM_SITE_CHANGE_ROWS,
    copies: [],
    domainId: domain.id,
  };
  const update = updateDomainStatement(db, domain.id, settings);
  let results: D1Result[];
  try {
    results = await db.batch([
      apiBudgetGate(db, day, { kind: "full", budget: readConfig(env).d1WriteBudget }, count),
      addApiRows(db, day, count),
      fathomSiteAuditStatement(db, { ...actor, now, hostname: domain.hostname }),
      ...deleteFathomStatements(db, domain.id),
      ...(update ? [update] : []),
    ]);
  } catch (e) {
    if (e instanceof Error && /constraint failed/i.test(e.message)) throw budgetReached(now);
    throw e;
  }
  return (results[results.length - 1]?.results[0] as DomainRow | undefined) ?? domain;
}

/** The root mode `bio` without a published link-in-bio page of the domain. */
function bioNotPublished(): ServiceError {
  return new ServiceError(
    409,
    "bio_not_published",
    "Publish the link-in-bio page of this domain first. Then it can be the root.",
    "rootMode",
  );
}

/** Domains, links, and API tokens (spec section 12). */
export function manageRoutes(app: AdminApp): void {
  // A route of one domain reads the session and the access to the domain in one D1 call. It
  // is registered first, so the session middlewares after it use the session that it read.
  // One registration is enough: in Hono a path that ends with `/*` also matches the path
  // without it, so this covers `/domains/5` (`PATCH`, `DELETE`) and each path under it. A
  // second registration for `/domains/:domainId` ran the same D1 call two times for
  // `/domains/5` (test/worker/round-trips.test.ts proves the cover and the one call).
  app.use("/domains/:domainId/*", requireDomainSession);
  app.use("/domains", requireSession());
  app.use("/domains/*", requireSession());
  app.use("/links", requireSession());

  const base = (c: { env: AppEnv; req: { url: string } }, d: Pick<DomainRow, "hostname">) =>
    domainBaseUrl(c.env, new URL(c.req.url), d);

  // Domains: only the domains of the user, each with the user's role (Q44). The owner also
  // gets `members`: the number of users with access, the owner included, and `fathomState`:
  // the Fathom days that are stored and the code of the last call (Q121), or null.
  app.get("/domains", async (c) => {
    const session = c.get("session");
    const list = await visibleDomains(c.env.DB, session.user);
    if (!isOwner(session)) {
      return json({ domains: list.map((d) => ({ ...domainView(d.domain), role: d.role })) });
    }
    const [counts, states] = await Promise.all([
      memberCounts(c.env.DB),
      fathomStates(c.env.DB).all<{ domain_id: number; value: string }>(),
    ]);
    const fathom = new Map(
      states.results.map((s) => [s.domain_id, fathomStateView(parseFathomState(s.value))]),
    );
    return json({
      domains: list.map((d) => ({
        ...domainView(d.domain),
        role: d.role,
        members: 1 + (counts.get(d.domain.id) ?? 0),
        fathomState: fathom.get(d.domain.id) ?? null,
      })),
    });
  });

  app.post("/domains", requireOwner, async (c) => {
    const body = await jsonBody(c.req.raw);
    const hostname = normalizeHostname(c.env, body.hostname);
    if (!hostname)
      return jsonError(400, "invalid_hostname", "Type a domain name, for example example.com.");
    if (await findDomainByHostname(c.env.DB, hostname)) {
      return jsonError(409, "domain_exists", "This domain is already added.");
    }
    return json({ domain: domainView(await insertDomain(c.env.DB, hostname)) }, 201);
  });

  app.patch("/domains/:domainId", requireOwner, async (c) => {
    const domain = c.get("domain");
    const settings = parseSettings(await jsonBody(c.req.raw), domain);
    // The link-in-bio page as the root (Q122): only with a published page of the domain. The
    // update has the same condition (`updateDomainStatement()`), for a page that is
    // unpublished at the same moment.
    const toBio = settings.root_mode === "bio" && domain.root_mode !== "bio";
    if (toBio && !(await bioPublished(c.env.DB, domain.id))) throw bioNotPublished();
    if (
      settings.case_sensitive !== undefined &&
      settings.case_sensitive !== domain.case_sensitive &&
      (await domainHasLinks(c.env.DB, domain.id))
    ) {
      return jsonError(
        409,
        "has_links",
        "Slug case can change only while the domain has no links.",
      );
    }
    const siteChanged =
      settings.fathom_site_id !== undefined && settings.fathom_site_id !== domain.fathom_site_id;
    const eventChanged =
      settings.fathom_event !== undefined && settings.fathom_event !== domain.fathom_event;
    const checked = (row: DomainRow | null | undefined): DomainRow => {
      if (settings.root_mode === "bio" && row?.root_mode !== "bio") throw bioNotPublished();
      return row ?? domain;
    };
    if (siteChanged) {
      const actor = { userId: c.get("session").user_id, ua: c.get("ua") };
      return json({
        domain: domainView(checked(await changeFathomSite(c.env, domain, settings, actor))),
      });
    }
    if (eventChanged) {
      // A new conversion event: the next checks run reads the last 31 days again, so their
      // conversions are of the new event. Older stored days keep the numbers of the old one.
      const update = updateDomainStatement(c.env.DB, domain.id, settings);
      const [result] = await c.env.DB.batch([
        ...(update ? [update] : []),
        resetFathomStateStatement(c.env.DB, domain.id),
      ]);
      return json({ domain: domainView(checked(result?.results[0] as DomainRow | undefined)) });
    }
    const updated = await updateDomain(c.env.DB, domain.id, settings);
    return json({ domain: domainView(checked(updated)) });
  });

  // Removes a domain from CLCK (the D1 row, its API tokens, and its settings). Only a
  // domain without links, and never the primary domain. The owner types the hostname.
  // This does not detach the Workers custom domain: `npm run cf -- domains remove` does.
  app.delete("/domains/:domainId", requireOwner, requireFresh, async (c) => {
    const domain = c.get("domain");
    const body = await jsonBody(c.req.raw);
    if (domain.is_primary === 1 || domain.hostname === primaryHostname(c.env)) {
      return jsonError(409, "primary_domain", "The primary domain cannot be removed.");
    }
    if ((typeof body.confirm === "string" ? body.confirm.trim() : "") !== domain.hostname) {
      return jsonError(400, "confirm_mismatch", `To confirm, type ${domain.hostname} exactly.`);
    }
    const actor = { userId: c.get("session").user_id, now: Date.now(), ua: c.get("ua") };
    const hasLinks = () =>
      jsonError(
        409,
        "has_links",
        "This domain has links, also deleted ones, so it cannot be removed.",
      );
    // A domain with links stays: its app grants are never ended for nothing.
    if (await domainHasLinks(c.env.DB, domain.id)) return hasLinks();
    // Phase 6, "Deletes of many grants": the app grants of the domain end first, at most 100
    // in one request, in a counted step behind the budget gate (`429` and no change when the
    // rows do not fit). While grants are left, the answer is `202` and the same request goes
    // on. The last step and the removal are one batch.
    const grants = await countGrantSet(c.env.DB, domain.id, { kind: "domain" });
    const take = Math.min(grants, GRANT_DELETE_STEP);
    const steps =
      take === 0
        ? []
        : endGrantSetStatements(
            c.env.DB,
            domain.id,
            { kind: "domain" },
            take,
            { day: dayOf(actor.now), d1WriteBudget: readConfig(c.env).d1WriteBudget },
            { ...actor, target: domain.hostname },
          );
    if (grants > take) {
      await runGated(c.env.DB, steps, actor.now);
      return json({ done: false, grantsLeft: grants - take }, 202);
    }
    await runGated(
      c.env.DB,
      [...steps, ...deleteDomainStatements(c.env.DB, domain.id, actor)],
      actor.now,
    );
    if (await findDomainById(c.env.DB, domain.id)) {
      // The guards of the batch kept the domain (Phase 6 review, O4). Read why: a link, or a
      // grant that was approved after the count. A grant is not a link: the step goes on.
      if (await domainHasLinks(c.env.DB, domain.id)) return hasLinks();
      const left = await countGrantSet(c.env.DB, domain.id, { kind: "domain" });
      if (left > 0) return json({ done: false, grantsLeft: left }, 202);
      throw new StepRace();
    }
    await logEvent(
      c.env.DB,
      c.get("session").user_id,
      "domain_removed",
      c.get("ua"),
      Date.now(),
      domain.hostname,
    );
    return new Response(null, { status: 204 });
  });

  // Links of one domain. `sort=clicks` orders by all-time clicks (Q52). `stats=1` adds the
  // all-time clicks and the clicks of the last 14 days of each link (at most 50 links).
  app.get("/domains/:domainId/links", async (c) => {
    const domain = c.get("domain");
    const q = c.req.query();
    const sort = q.sort === undefined || q.sort === "" ? "newest" : q.sort;
    if (!(LINK_SORTS as readonly string[]).includes(sort)) {
      return jsonError(400, "invalid_sort", "The order is newest or clicks.");
    }
    // Channel links are folded under their main link by default (Q92). A search always
    // reads all links.
    const mode = q.channels === undefined || q.channels === "" ? "fold" : q.channels;
    if (!(CHANNEL_LIST_MODES as readonly string[]).includes(mode)) {
      return jsonError(400, "invalid_channels", "channels is fold, only, or all.");
    }
    const channels = q.q?.trim() ? "all" : (mode as ChannelListMode);
    const withStats = q.stats === "1";
    // Each wait for D1 is a round trip from the Worker to the database (about 35 ms on a
    // live install), so the reads of this list wait two times, not four: first the page with
    // the counts of the "broken destinations" and "Flagged" filter buttons (index reads of
    // those links only), then the tags, the number of channel links of each main link, and
    // the click numbers of the links of the page.
    const pageRead = searchLinkRows(c.env.DB, domain.id, {
      q: q.q,
      tag: q.tag,
      source: q.source,
      campaign: q.campaign,
      channels,
      state: q.state,
      health: q.health,
      safety: q.safety,
      cursor: q.cursor,
      limit: q.limit ? Number(q.limit) : undefined,
      sort: sort as LinkSort,
      maxLimit: withStats ? LIST_STATS_MAX : undefined,
    });
    const [page, broken, flaggedCount] = await Promise.all([
      pageRead,
      countBrokenLinks(c.env.DB, domain.id),
      countFlaggedLinks(c.env.DB, domain.id),
    ]);
    const ids = page.rows.map((r) => r.id);
    const mains = page.rows.filter((r) => r.group_id !== null && r.channel === null);
    const [tags, counts, statsParts] = await Promise.all([
      tagsForLinks(c.env.DB, domain.id, ids),
      channelLinkCounts(
        c.env.DB,
        domain.id,
        mains.map((r) => r.group_id as number),
      ),
      withStats
        ? runParts(c.env.DB, [listStatsPart(c.env.DB, domain.id, ids, dayOf(Date.now()))] as const)
        : null,
    ]);
    const b = base(c, domain);
    const links = page.rows.map((row) => ({
      ...toView(row, tags.get(row.id) ?? [], b),
      // Q182: an app made the link or changed its destination, and no person saved it since.
      app_hold: row.app_hold === 1,
      channel_links:
        row.group_id !== null && row.channel === null ? (counts.get(row.group_id) ?? 0) : 0,
    }));
    // `flagged_valid`: the flagged links whose flag Google's answer still covers. The admin
    // shows Google's advisory only for those (follow-up 1 of the Phase 4 review).
    const flagged = flaggedCount.flagged;
    const flagged_valid = flaggedCount.valid;
    if (!withStats) {
      return json({ links, nextCursor: page.nextCursor, broken, flagged, flagged_valid });
    }
    if (!statsParts) throw new Error("The click numbers of the list were not read.");
    const [stats] = statsParts;
    return json({
      links: links.map((l) => ({ ...l, stats: stats.links.get(l.id) ?? null })),
      nextCursor: page.nextCursor,
      statsRange: { from: stats.from, to: stats.to },
      broken,
      flagged,
      flagged_valid,
    });
  });

  // A new link. With `channels`, also one link for each channel, in one group (Q73). The
  // redirect rules and a link password need the editor role too (Q124). With a Safe Browsing
  // key, the destinations are checked first: a match is `422` (Q115).
  app.post("/domains/:domainId/links", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const result = await createLinks(
      c.env.DB,
      domain,
      await jsonBody(c.req.raw),
      { userId: c.get("session").user_id, source: "admin", ua: c.get("ua") },
      {
        config: readConfig(c.env),
        hash: linkPasswordHasher(c.env),
        safety: requestSafety(c.env),
      },
    );
    deliverAfterResponse(c.executionCtx, c.env, domain.id, result.outbox);
    return madeLinks(result, base(c, domain));
  });

  // "Add channel": channel links for a main link that exists. Makes the group when the link
  // has none. 400 for a channel link. Counted in the write budget (Q79).
  app.post("/domains/:domainId/links/:id/channels", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const result = await addChannels(
      c.env.DB,
      domain,
      Number(c.req.param("id")),
      await jsonBody(c.req.raw),
      { userId: c.get("session").user_id, source: "admin" },
      { config: readConfig(c.env) },
    );
    deliverAfterResponse(c.executionCtx, c.env, domain.id, result.outbox);
    return madeLinks(result, base(c, domain));
  });

  // The command palette (Q89): up to 8 links of the domain whose slug starts with `q`. A
  // range on the index of the slugs, so a pause in typing reads a few rows, never every
  // link of the domain (the search of the links list does that). Any member of the domain.
  // Registered before `/links/:id`, which would take "jump" as an ID.
  app.get("/domains/:domainId/links/jump", async (c) => {
    const domain = c.get("domain");
    const q = c.req.query("q") ?? "";
    if (q === "") return jsonError(400, "invalid_query", "Type the start of a slug.");
    // No slug starts with other text, so it reads nothing.
    if (!canStartSlug(q)) return json({ links: [] });
    const rows = await jumpLinks(
      c.env.DB,
      domain.id,
      normalizeSlug(q, domain.case_sensitive === 1),
    );
    const b = base(c, domain);
    return json({
      links: rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        short_url: `${b}/${r.slug}`,
        title: r.title,
        destination: r.destination,
        channel: r.channel,
      })),
    });
  });

  // One link. A link in a group also has `group`: the group ID and its links that are not
  // deleted, the main link first.
  app.get("/domains/:domainId/links/:id", async (c) => {
    const domain = c.get("domain");
    // One D1 call: the link, its tags, the lock of its password, and the links of its group
    // with their tags.
    const found = await getAdminLink(c.env.DB, domain.id, Number(c.req.param("id")), {
      group: true,
    });
    if (!found) return jsonError(404, "not_found", "There is no such link on this domain.");
    const b = base(c, domain);
    // `app_hold` (Q182): the form shows "Made by an app. Not checked until you save it."
    const link = { ...toView(found.link, found.tags, b), app_hold: found.link.app_hold === 1 };
    const { group, lock } = found;
    if (found.link.group_id === null || group === null) {
      return json({ link, group: null, password_lock: lock });
    }
    return json({
      link,
      group: {
        id: found.link.group_id,
        links: group.links.map((r) => toView(r, group.tags.get(r.id) ?? [], b)),
      },
      password_lock: lock,
    });
  });

  app.patch("/domains/:domainId/links/:id", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const changed = await changeLink(
      c.env.DB,
      domain,
      Number(c.req.param("id")),
      await jsonBody(c.req.raw),
      { userId: c.get("session").user_id, source: "admin", ua: c.get("ua") },
      linkPasswordHasher(c.env),
      requestSafety(c.env),
    );
    deliverAfterResponse(c.executionCtx, c.env, domain.id, changed.outbox);
    return json({
      link: {
        ...toView(changed.link, changed.tags, base(c, domain)),
        app_hold: changed.link.app_hold === 1,
      },
    });
  });

  // "Unlock now" (Q103): clears the lock of a link password, its count of wrong passwords, and
  // its reservations. The `link_lock_cleared` audit row is written first, in the same batch.
  // 409 for a link without a password.
  app.post("/domains/:domainId/links/:id/unlock", requireDomainRole("editor"), async (c) => {
    // No field: a body with one is refused before anything is read or written.
    await noFields(c.req.raw);
    const domain = c.get("domain");
    const id = Number(c.req.param("id"));
    const before = Number.isSafeInteger(id) ? await findLinkById(c.env.DB, domain.id, id) : null;
    if (!before) return jsonError(404, "not_found", "There is no such link on this domain.");
    if (before.password_hash === null) {
      return jsonError(409, "no_password", "This link has no password.");
    }
    const now = Date.now();
    const audit = {
      type: "link_lock_cleared",
      userId: c.get("session").user_id,
      ua: c.get("ua"),
      hostname: domain.hostname,
    } as const;
    const row = await clearPasswordLock(c.env.DB, domain.id, id, audit, now);
    if (!row) return jsonError(404, "not_found", "There is no such link on this domain.");
    const tags = (await tagsForLinks(c.env.DB, domain.id, [id])).get(id) ?? [];
    return json({
      link: toView(row, tags, base(c, domain), now),
      password_lock: await passwordLockFor(c.env.DB, domain.id, row, now),
    });
  });

  // "Check on the next run" (Q113): the link is first in the next checks run, for link health
  // (`LINK_HEALTH` on) and for Safe Browsing (a key is set). It sends no request: no request to
  // a link destination ever runs inside a user's request, and the Safe Browsing check of the
  // link waits for the run too. A `pending` link keeps its time, so the 24 hours of the "not
  // checked yet" page still count (Q116). 409 when both are off.
  app.post("/domains/:domainId/links/:id/check", requireDomainRole("editor"), async (c) => {
    // One field, and no other: the destination that the page showed (Phase 6 review, R2).
    const body = await jsonBody(c.req.raw);
    onlyKnownFields(body, ["destination"]);
    const shown = body.destination;
    if (typeof shown !== "string" || shown === "") {
      throw new ServiceError(
        400,
        "invalid_request",
        "Send destination: the destination of the link as the page shows it.",
        "destination",
      );
    }
    const domain = c.get("domain");
    const steps = { health: readConfig(c.env).linkHealth, safety: safetyKey(c.env) !== null };
    if (!steps.health && !steps.safety) {
      return jsonError(
        409,
        "health_off",
        "Link health is off on this install (LINK_HEALTH), and no Safe Browsing key is set. Nothing is checked.",
      );
    }
    const id = Number(c.req.param("id"));
    const known = Number.isSafeInteger(id);
    if (known && (await queueCheck(c.env.DB, domain.id, id, steps, shown))) {
      return json({ queued: true, health: steps.health, safety: steps.safety });
    }
    // Nothing was written. Read why: no such link, or another destination than the page showed
    // (an app or another person changed it). A hold is never cleared for a destination that
    // the person did not see.
    const now = known ? await findLinkById(c.env.DB, domain.id, id) : null;
    if (!now || now.deleted_at !== null) {
      return jsonError(404, "not_found", "There is no such link on this domain.");
    }
    return jsonError(
      409,
      "destination_changed",
      "The destination of this link changed after this page was loaded. Nothing was queued. Read the destination as it is now, then ask again.",
    );
  });

  app.delete("/domains/:domainId/links/:id", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const removed = await removeLink(c.env.DB, domain.id, Number(c.req.param("id")));
    deliverAfterResponse(c.executionCtx, c.env, domain.id, removed.outbox);
    return new Response(null, { status: 204 });
  });

  // "Delete" of the bulk bar of the links list: up to 100 links of the domain, channel links
  // counted, all or nothing, counted in the write budget. Admin only: no REST route and no
  // MCP tool deletes links in bulk.
  app.post("/domains/:domainId/links/delete", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const result = await removeLinks(
      c.env.DB,
      domain,
      await jsonBody(c.req.raw, BULK_DELETE_BODY_MAX),
      { userId: c.get("session").user_id, ua: c.get("ua") },
      { config: readConfig(c.env) },
    );
    deliverAfterResponse(c.executionCtx, c.env, domain.id, result.outbox);
    return json({ deleted: result.deleted, missing: result.missing });
  });

  // "Edit tags" of the bulk bar of the links list: up to 100 links of the
  // domain, all or nothing, counted in the write budget. Admin only, as bulk delete. It never
  // ends the hold of a link that an app made: the person did not see its destination.
  app.post("/domains/:domainId/links/tags", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const result = await changeTags(
      c.env.DB,
      domain,
      await jsonBody(c.req.raw, BULK_TAGS_BODY_MAX),
      { config: readConfig(c.env) },
    );
    deliverAfterResponse(c.executionCtx, c.env, domain.id, result.outbox);
    return json({ changed: result.changed, unchanged: result.unchanged, missing: result.missing });
  });

  app.get("/domains/:domainId/slug-check", async (c) => {
    const domain = c.get("domain");
    return json(await checkSlug(c.env.DB, domain, c.req.query("slug") ?? ""));
  });

  app.get("/domains/:domainId/utm-values", async (c) => {
    const domain = c.get("domain");
    const field = c.req.query("field") as UtmField;
    if (!UTM_FIELDS.includes(field)) return jsonError(400, "invalid_field", "Unknown UTM field.");
    return json({ values: await utmValues(c.env.DB, domain.id, field) });
  });

  // "All domains": read only. The links of the user's domains only (Q44): every domain for
  // the owner, the domains with a membership for any other user.
  app.get("/links", async (c) => {
    const session = c.get("session");
    if (c.req.query("scope") !== "all") return jsonError(404, "not_found", "Not found.");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 100);
    const cursor = c.req.query("cursor");
    const before = cursor ? decodeCursor(cursor) : undefined;
    const rows = await listAllDomainLinks(c.env.DB, {
      memberOf: isOwner(session) ? null : session.user_id,
      q: c.req.query("q")?.trim() || undefined,
      before,
      limit,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return json({
      links: page.map((r) => ({ ...toView(r, [], base(c, r)), domain: r.hostname })),
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    });
  });

  // API tokens of one domain
  app.get("/domains/:domainId/tokens", requireOwner, async (c) => {
    const domain = c.get("domain");
    const rows = await listApiTokens(c.env.DB, domain.id);
    return json({
      tokens: rows.map((t) => ({
        id: t.id,
        name: t.name,
        prefix: t.prefix,
        scopes: t.scopes.split(" "),
        expiresAt: t.expires_at === null ? null : new Date(t.expires_at).toISOString(),
        lastUsedAt: t.last_used_at === null ? null : new Date(t.last_used_at).toISOString(),
        createdAt: new Date(t.created_at).toISOString(),
      })),
    });
  });

  // A token can read or change every link of its domain, so making one needs a fresh
  // session (15 minutes), as making a webhook does. The batch writes `api_token_created`.
  app.post("/domains/:domainId/tokens", requireOwner, requireFresh, async (c) => {
    const domain = c.get("domain");
    const body = await jsonBody(c.req.raw);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
    if (!name) return jsonError(400, "invalid_name", "Type a name for the token.");
    const scopes = parseScopes(body.scopes);
    if (!scopes) return jsonError(400, "invalid_scopes", "Choose at least one scope.");
    let expiresAt: number | null = null;
    if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      const days = Number(body.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        return jsonError(400, "invalid_expiry", "The expiry is 1 to 3650 days, or never.");
      }
      expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
    }
    const userId = c.get("session").user_id;
    const { token, row } = await createApiToken(
      c.env.DB,
      domain.id,
      { name, scopes, expiresAt, createdBy: userId },
      { userId, ua: c.get("ua"), now: Date.now() },
    );
    return json({ token, id: row.id, prefix: row.prefix }, 201);
  });

  // A revoke only takes access away, so it needs no fresh session. The batch writes
  // `api_token_removed` before the delete.
  app.delete("/domains/:domainId/tokens/:id", requireOwner, async (c) => {
    const domain = c.get("domain");
    const id = Number(c.req.param("id"));
    const audit = { userId: c.get("session").user_id, ua: c.get("ua"), now: Date.now() };
    if (
      !Number.isSafeInteger(id) ||
      !(await deleteApiTokenWithAudit(c.env.DB, domain.id, id, audit))
    ) {
      return jsonError(404, "not_found", "There is no such token.");
    }
    return new Response(null, { status: 204 });
  });
}
