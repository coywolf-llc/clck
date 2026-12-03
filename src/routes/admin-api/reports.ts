import { dayOf, formatDay } from "../../../shared/day";
import { checksOn } from "../../cron/checks-on";
import { findLinkById } from "../../db/links";
import { domainBaseUrl } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { getAdminLink, toView } from "../../links/service";
import { last24Hours, parseBots, parseRange } from "../../reports/range";
import {
  type BreakdownDim,
  breakdownCsv,
  CSV_REPORTS,
  type CsvReport,
  dailyCsv,
  domainFathom,
  domainReportPart,
  fathomCsv,
  fathomDomainPart,
  fathomLinkPart,
  groupPart,
  historyPart,
  linkFathom,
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
 * to the domain (`requireDomainSession`). A link of another domain gets 404.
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
  // Dashboard totals, and the Fathom numbers of the domain (`fathom`, Phase 4: null without a
  // Fathom site). The owner also gets the usage notes (click limit, storage, daily job).
  app.get("/domains/:domainId/stats", async (c) => {
    const domain = c.get("domain");
    const today = dayOf(Date.now());
    const range = parseRange({ from: c.req.query("from"), to: c.req.query("to") }, today);
    const bots = parseBots(c.req.query("bots"));
    const report = domainReportPart(c.env.DB, domain.id, range, bots);
    const fathom = fathomDomainPart(c.env.DB, domain, range);
    if (!isOwner(c.get("session"))) {
      const [r, f] = await runParts(c.env.DB, [report, fathom] as const);
      return json({ ...r, fathom: domainFathom(f, domain, range, r), today: formatDay(today) });
    }
    const [r, f, usage] = await runParts(c.env.DB, [
      report,
      fathom,
      usagePart(c.env.DB, domain.id, today, { now: Date.now(), checksOn: checksOn(c.env) }),
    ] as const);
    return json({
      ...r,
      fathom: domainFathom(f, domain, range, r),
      today: formatDay(today),
      usage,
    });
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
  // rule and A/B variant (`variants`, Phase 4), the Fathom numbers (`fathom`, Phase 4: null
  // without a Fathom site, and for `range=24h`), the all-time clicks without bots by where
  // they come from (`all_time`, Phase 5: null for `range=24h`), the lock of a link password
  // (`password_lock`), and destination history. `range=24h` gives
  // hours from the raw clicks (Q53). A link in a group also has `group`: each link of the
  // group with its own clicks, and the total (Q93).
  app.get("/domains/:domainId/links/:id/stats", async (c) => {
    const domain = c.get("domain");
    const now = Date.now();
    // One D1 call: the link, its tags, and the lock of its password (Q103), as in the answer
    // of one link: the screen shows the lock with "Unlock now" for editors. Never the password
    // or its hash.
    const found = await getAdminLink(c.env.DB, domain.id, linkId(c.req.param("id")), { now });
    if (!found) return notFoundLink();
    const bots = parseBots(c.req.query("bots"));
    const rangeParam = c.req.query("range");
    const history = historyPart(c.env.DB, domain.id, found.link.id);
    const base = domainBaseUrl(c.env, new URL(c.req.url), domain);
    const link = toView(found.link, found.tags, base, now);
    const lock = found.lock;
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
        // Fathom has days, not hours. The all-time clicks are for ranges of days: here the
        // raw clicks of the last hours would be read two times.
        fathom: null,
        all_time: null,
        today: formatDay(dayOf(now)),
        destination_history: h,
      });
    }
    if (rangeParam !== undefined && rangeParam !== "") {
      return jsonError(400, "invalid_range", "range is 24h. Leave it out for a range of days.");
    }
    const today = dayOf(now);
    const range = parseRange({ from: c.req.query("from"), to: c.req.query("to") }, today);
    const [r, h, g, f] = await runParts(c.env.DB, [
      // With `all_time`: the clicks of the link since it was made, the imported clicks, and
      // the clicks from before the import (Task 12 of Phase 5), as the links list counts them.
      linkReportPart(c.env.DB, domain.id, found.link, range, bots, {
        offset: found.link.imported_click_offset,
      }),
      history,
      group(range),
      fathomLinkPart(c.env.DB, domain, found.link, range),
    ] as const);
    const fathom = linkFathom(f, domain, found.link, range, r.series, r.bots_included);
    return json({
      link,
      password_lock: lock,
      ...r,
      group: g,
      fathom: fathom?.report ?? null,
      today: formatDay(today),
      destination_history: h,
    });
  });

  // CSV of one report of a link: the daily series, one breakdown, the variants, or the Fathom
  // numbers (`fathom`: day, source, visits, conversions; 404 without a Fathom site).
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
    if (report === "fathom") {
      const [r, f] = await runParts(c.env.DB, [
        linkReportPart(c.env.DB, domain.id, link, range, bots),
        fathomLinkPart(c.env.DB, domain, link, range),
      ] as const);
      const fathom = linkFathom(f, domain, link, range, r.series, r.bots_included);
      if (!fathom) return jsonError(404, "no_fathom", "This domain has no Fathom site.");
      return csvResponse(
        fathomCsv(fathom.csvRows),
        `${domain.hostname}-${link.slug}-fathom-${r.from}-${r.to}.csv`,
      );
    }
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
