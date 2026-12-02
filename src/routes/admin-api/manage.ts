import { dayOf } from "../../../shared/day";
import { UTM_FIELDS, type UtmField } from "../../../shared/utm";
import { visibleDomains } from "../../auth/access";
import { createApiToken, parseScopes } from "../../auth/api-tokens";
import { logEvent } from "../../auth/events";
import { deleteApiToken, listApiTokens } from "../../db/api-tokens";
import {
  type DomainSettings,
  deleteDomainWithoutLinks,
  domainHasLinks,
  findDomainByHostname,
  insertDomain,
  updateDomain,
} from "../../db/domains";
import { listAllDomainLinks, utmValues } from "../../db/links";
import type { DomainRow } from "../../db/types";
import { memberCounts } from "../../db/user-domains";
import type { AppEnv } from "../../env";
import { domainBaseUrl } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { isLocalMode, primaryHostname } from "../../http/host";
import {
  changeLink,
  checkSlug,
  createLink,
  decodeCursor,
  encodeCursor,
  getLink,
  LINK_SORTS,
  type LinkSort,
  removeLink,
  ServiceError,
  searchLinks,
  toView,
} from "../../links/service";
import { listStatsPart, runParts } from "../../reports/service";
import type { AdminApp } from "./index";
import {
  isOwner,
  jsonBody,
  requireDomainAccess,
  requireDomainRole,
  requireFresh,
  requireOwner,
  requireSession,
} from "./index";

/** The largest page of the links list with `stats=1`: one range read for each link. */
const LIST_STATS_MAX = 50;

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
    createdAt: new Date(d.created_at).toISOString(),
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

function checkUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function parseSettings(body: Record<string, unknown>, domain: DomainRow): DomainSettings {
  const s: DomainSettings = {};
  if (body.rootMode !== undefined) {
    if (body.rootMode !== "redirect" && body.rootMode !== "not_found") {
      throw new ServiceError(
        400,
        "invalid_root",
        "The root can be a redirect or not found.",
        "rootMode",
      );
    }
    s.root_mode = body.rootMode;
  }
  if (body.rootUrl !== undefined) {
    if (body.rootUrl === null || body.rootUrl === "") s.root_url = null;
    else {
      const url = checkUrl(body.rootUrl);
      if (!url) {
        throw new ServiceError(
          400,
          "invalid_root_url",
          "Type a URL that starts with http:// or https://.",
          "rootUrl",
        );
      }
      s.root_url = url;
    }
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
  const mode = s.root_mode ?? domain.root_mode;
  const url = s.root_url !== undefined ? s.root_url : domain.root_url;
  if (mode === "redirect" && !url) {
    throw new ServiceError(400, "invalid_root_url", "A redirect needs a URL.", "rootUrl");
  }
  return s;
}

/** Domains, links, and API tokens (spec section 12). */
export function manageRoutes(app: AdminApp): void {
  app.use("/domains", requireSession());
  app.use("/domains/*", requireSession());
  app.use("/links", requireSession());
  app.use("/domains/:domainId/*", requireDomainAccess);
  app.use("/domains/:domainId", requireDomainAccess);

  const base = (c: { env: AppEnv; req: { url: string } }, d: Pick<DomainRow, "hostname">) =>
    domainBaseUrl(c.env, new URL(c.req.url), d);

  // Domains: only the domains of the user, each with the user's role (Q44). The owner also
  // gets `members`: the number of users with access, the owner included.
  app.get("/domains", async (c) => {
    const session = c.get("session");
    const list = await visibleDomains(c.env.DB, session.user);
    if (!isOwner(session)) {
      return json({ domains: list.map((d) => ({ ...domainView(d.domain), role: d.role })) });
    }
    const counts = await memberCounts(c.env.DB);
    return json({
      domains: list.map((d) => ({
        ...domainView(d.domain),
        role: d.role,
        members: 1 + (counts.get(d.domain.id) ?? 0),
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
    const updated = await updateDomain(c.env.DB, domain.id, settings);
    return json({ domain: domainView(updated ?? domain) });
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
    if (!(await deleteDomainWithoutLinks(c.env.DB, domain.id, actor))) {
      return jsonError(
        409,
        "has_links",
        "This domain has links, also deleted ones, so it cannot be removed.",
      );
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
    const withStats = q.stats === "1";
    const page = await searchLinks(c.env.DB, domain.id, {
      q: q.q,
      tag: q.tag,
      source: q.source,
      campaign: q.campaign,
      cursor: q.cursor,
      limit: q.limit ? Number(q.limit) : undefined,
      sort: sort as LinkSort,
      maxLimit: withStats ? LIST_STATS_MAX : undefined,
    });
    const b = base(c, domain);
    const links = page.links.map((l) => toView(l.link, l.tags, b));
    if (!withStats) return json({ links, nextCursor: page.nextCursor });
    const [stats] = await runParts(c.env.DB, [
      listStatsPart(
        c.env.DB,
        domain.id,
        links.map((l) => l.id),
        dayOf(Date.now()),
      ),
    ] as const);
    return json({
      links: links.map((l) => ({ ...l, stats: stats.links.get(l.id) ?? null })),
      nextCursor: page.nextCursor,
      statsRange: { from: stats.from, to: stats.to },
    });
  });

  app.post("/domains/:domainId/links", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const result = await createLink(c.env.DB, domain, await jsonBody(c.req.raw), {
      userId: c.get("session").user_id,
      source: "admin",
    });
    return json({ link: toView(result.link, result.tags, base(c, domain)) }, 201);
  });

  app.get("/domains/:domainId/links/:id", async (c) => {
    const domain = c.get("domain");
    const found = await getLink(c.env.DB, domain.id, Number(c.req.param("id")));
    if (!found) return jsonError(404, "not_found", "There is no such link on this domain.");
    return json({ link: toView(found.link, found.tags, base(c, domain)) });
  });

  app.patch("/domains/:domainId/links/:id", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const changed = await changeLink(
      c.env.DB,
      domain,
      Number(c.req.param("id")),
      await jsonBody(c.req.raw),
      {
        userId: c.get("session").user_id,
        source: "admin",
      },
    );
    return json({ link: toView(changed.link, changed.tags, base(c, domain)) });
  });

  app.delete("/domains/:domainId/links/:id", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    await removeLink(c.env.DB, domain.id, Number(c.req.param("id")));
    return new Response(null, { status: 204 });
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

  app.post("/domains/:domainId/tokens", requireOwner, async (c) => {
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
    const { token, row } = await createApiToken(c.env.DB, domain.id, {
      name,
      scopes,
      expiresAt,
      createdBy: c.get("session").user_id,
    });
    return json({ token, id: row.id, prefix: row.prefix }, 201);
  });

  app.delete("/domains/:domainId/tokens/:id", requireOwner, async (c) => {
    const domain = c.get("domain");
    if (!(await deleteApiToken(c.env.DB, domain.id, Number(c.req.param("id"))))) {
      return jsonError(404, "not_found", "There is no such token.");
    }
    return new Response(null, { status: 204 });
  });
}
