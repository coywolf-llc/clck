import { dayOf, formatDay } from "../../../shared/day";
import { checksOn } from "../../cron/checks";
import { findLinkById } from "../../db/links";
import { domainBaseUrl } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { getLink, passwordLockView, toView } from "../../links/service";
import { last24Hours, parseBots, parseRange } from "../../reports/range";
import {
  type BreakdownDim,
  breakdownCsv,
  CSV_REPORTS,
  type CsvReport,
  dailyCsv,
  domainReportPart,
  groupPart,
  historyPart,
  linkHourPart,
  linkReportPart,
  runParts,
  usagePart,
  variantsCsv,
} from "../../reports/service";
import type { AdminApp } from "./index";
import { isOwner } from "./index";

/**
 * Reports in the admin (docs/plan-phase-2.md, section 3 and Task 5). Every route is under
 * `/domains/:domainId`, so `manageRoutes()` has already checked the session and the access
 * to the domain (`requireDomainAccess`). A link of another domain gets 404.
 *
 * The responses have `Cache-Control: no-store`, like every admin API response.
 */

/** A link ID from the path, or -1 (never a link). */
function linkId(value: string): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}

/** A CSV download. The name has only letters, digits, `.`, `-`, and `_`. */
export function csvResponse(body: string, name: string): Response {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safe}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const notFoundLink = () => jsonError(404, "not_found", "There is no such link on this domain.");

export function reportRoutes(app: AdminApp): void {
  // Dashboard totals. The owner also gets the usage notes (click limit, storage, daily job).
  app.get("/domains/:domainId/stats", async (c) => {
    const domain = c.get("domain");
    const today = dayOf(Date.now());
    const range = parseRange({ from: c.req.query("from"), to: c.req.query("to") }, today);
    const bots = parseBots(c.req.query("bots"));
    const report = domainReportPart(c.env.DB, domain.id, range, bots);
    if (!isOwner(c.get("session"))) {
      const [r] = await runParts(c.env.DB, [report] as const);
      return json({ ...r, today: formatDay(today) });
    }
    const [r, usage] = await runParts(c.env.DB, [
      report,
      usagePart(c.env.DB, domain.id, today, { now: Date.now(), checksOn: checksOn(c.env) }),
    ] as const);
    return json({ ...r, today: formatDay(today), usage });
  });

  app.get("/domains/:domainId/stats.csv", async (c) => {
    const domain = c.get("domain");
    const range = parseRange(
      { from: c.req.query("from"), to: c.req.query("to") },
      dayOf(Date.now()),
    );
    const bots = parseBots(c.req.query("bots"));
    const [r] = await runParts(c.env.DB, [
      domainReportPart(c.env.DB, domain.id, range, bots),
    ] as const);
    return csvResponse(dailyCsv(r), `${domain.hostname}-daily-${r.from}-${r.to}.csv`);
  });

  // Link analytics: totals, series, previous period, breakdowns, the clicks of each targeting
  // rule and A/B variant (`variants`, Phase 4), the lock of a link password (`password_lock`),
  // and destination history. `range=24h` gives
  // hours from the raw clicks (Q53). A link in a group also has `group`: each link of the
  // group with its own clicks, and the total (Q93).
  app.get("/domains/:domainId/links/:id/stats", async (c) => {
    const domain = c.get("domain");
    const found = await getLink(c.env.DB, domain.id, linkId(c.req.param("id")));
    if (!found) return notFoundLink();
    const now = Date.now();
    const bots = parseBots(c.req.query("bots"));
    const rangeParam = c.req.query("range");
    const history = historyPart(c.env.DB, domain.id, found.link.id);
    const base = domainBaseUrl(c.env, new URL(c.req.url), domain);
    const link = toView(found.link, found.tags, base, now);
    // The lock of a link password (Q103), as in the answer of one link: the screen shows it
    // with "Unlock now" for editors. Never the password or its hash.
    const lock = passwordLockView(found.link, now);
    const group = (range: Parameters<typeof groupPart>[3]) =>
      groupPart(c.env.DB, domain.id, found.link, range, bots, base);
    if (rangeParam === "24h") {
      const hours = last24Hours(now);
      const [r, h, g] = await runParts(c.env.DB, [
        linkHourPart(c.env.DB, domain.id, found.link, hours, bots),
        history,
        group(hours),
      ] as const);
      return json({
        link,
        password_lock: lock,
        ...r,
        group: g,
        today: formatDay(dayOf(now)),
        destination_history: h,
      });
    }
    if (rangeParam !== undefined && rangeParam !== "") {
      return jsonError(400, "invalid_range", "range is 24h. Leave it out for a range of days.");
    }
    const today = dayOf(now);
    const range = parseRange({ from: c.req.query("from"), to: c.req.query("to") }, today);
    const [r, h, g] = await runParts(c.env.DB, [
      linkReportPart(c.env.DB, domain.id, found.link, range, bots),
      history,
      group(range),
    ] as const);
    return json({
      link,
      password_lock: lock,
      ...r,
      group: g,
      today: formatDay(today),
      destination_history: h,
    });
  });

  // CSV of one report of a link: the daily series, one breakdown, or the variants.
  app.get("/domains/:domainId/links/:id/stats.csv", async (c) => {
    const domain = c.get("domain");
    const report = (c.req.query("report") ?? "daily") as CsvReport;
    if (!(CSV_REPORTS as readonly string[]).includes(report)) {
      return jsonError(400, "invalid_report", `report is one of: ${CSV_REPORTS.join(", ")}.`);
    }
    const link = await findLinkById(c.env.DB, domain.id, linkId(c.req.param("id")));
    if (!link) return notFoundLink();
    const range = parseRange(
      { from: c.req.query("from"), to: c.req.query("to") },
      dayOf(Date.now()),
    );
    const bots = parseBots(c.req.query("bots"));
    const [r] = await runParts(c.env.DB, [
      linkReportPart(c.env.DB, domain.id, link, range, bots),
    ] as const);
    const body =
      report === "daily"
        ? dailyCsv(r)
        : report === "variants"
          ? variantsCsv(r)
          : breakdownCsv(r, report as BreakdownDim);
    return csvResponse(body, `${domain.hostname}-${link.slug}-${report}-${r.from}-${r.to}.csv`);
  });
}
