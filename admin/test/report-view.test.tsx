import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { goTo, ME, memberMe, mockApi } from "./helpers";

/**
 * The report views (docs/plan-phase-5.md, "PDF export", Tasks 8 and 9): a document for print
 * and "Save as PDF", made from the answer of the report screen and nothing else.
 */

const NOW = Date.parse("2026-12-01T12:00:00Z");

function day(offset: number): string {
  return new Date(NOW + offset * 86_400_000).toISOString().slice(0, 10);
}

function totals(clicks: number, bots = 0) {
  return { clicks, estimated_uniques: clicks, bots, imported: 0, imported_bots: 0 };
}

const LINK = {
  id: 7,
  slug: "spring",
  short_url: "https://links.example.com/spring",
  destination: "https://example.com/spring-sale",
  title: "Spring sale",
  status_code: 301,
  query_mode: "pass",
  utm: { source: null, medium: null, campaign: "spring", term: null, content: null, extra: {} },
  tags: ["promo"],
  note: null,
  source: "admin",
  external_key: null,
  group_id: null,
  channel: null,
  created_at: "2026-11-01T08:00:00.000Z",
  updated_at: "2026-11-20T08:00:00.000Z",
  expires_at: null,
  max_clicks: null,
  counted_clicks: 0,
  has_password: false,
  preview: false,
  path_passthrough: false,
  targeting: null,
  active: true,
  inactive_reason: null,
};

/** 26 referrer hosts, so the table has 20 rows and "Other". */
const HOSTS = Array.from({ length: 26 }, (_, i) => ({
  value: `site${i + 1}.example.org`,
  clicks: 60 - i,
  imported: 0,
}));

/** A 7-day report of the link: the clicks 1..7 and the previous period 10..16. */
function linkReport(extra: Record<string, unknown> = {}) {
  const values = [1, 2, 3, 4, 5, 6, 7];
  const before = [10, 11, 12, 13, 14, 15, 16];
  return {
    link: LINK,
    password_lock: null,
    from: day(-6),
    to: day(0),
    days: 7,
    bots_included: false,
    totals: { ...totals(28, 3), estimated_uniques: 21 },
    series: values.map((v, i) => ({ date: day(i - 6), ...totals(v) })),
    previous: {
      from: day(-13),
      to: day(-7),
      days: 7,
      totals: totals(91),
      series: before.map((v, i) => ({ date: day(i - 13), ...totals(v) })),
    },
    breakdowns: {
      referrer_host: [
        { value: "", clicks: 70, imported: 0 },
        ...HOSTS,
        { value: "(other)", clicks: 9, imported: 0 },
      ],
      country: [{ value: "US", clicks: 20, imported: 0 }],
      device: [{ value: "mobile", clicks: 28, imported: 0 }],
      browser: [{ value: "Safari", clicks: 28, imported: 0 }],
      os: [],
    },
    variants: [],
    group: null,
    fathom: null,
    today: day(0),
    destination_history: [],
    ...extra,
  };
}

const RANGE = `from=${day(-6)}&to=${day(0)}`;
const STATS = `/domains/1/links/7/stats?${RANGE}`;

function linkRoutes(me: unknown = ME, report: unknown = linkReport()) {
  return {
    "GET /me": () => ({ body: me }),
    [`GET ${STATS}`]: () => ({ body: report }),
  };
}

/** The document part of the view: what is printed. */
function doc(): HTMLElement {
  return screen.getByRole("article");
}

let printSpy: ReturnType<typeof vi.fn>;
const realPrint = window.print;

beforeEach(() => {
  localStorage.clear();
  clearReportCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  printSpy = vi.fn();
  window.print = printSpy as unknown as typeof window.print;
  document.title = "Link report – CLCK";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.print = realPrint;
});

describe("report view of a link", () => {
  it("is a document: one h1, an h2 for each part, and no button or link", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Link report: links.example.com/spring" });
    const article = doc();
    expect(within(article).getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    const h2 = within(article)
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(h2).toEqual([
      "Totals",
      "Clicks per day",
      "Referrers",
      "Countries",
      "Devices",
      "Browsers",
      "Operating systems",
      "About these numbers",
    ]);
    // No heading level is skipped, and nothing comes before the h1 in the document part.
    expect(article.querySelector("h3, h4, h5, h6")).toBeNull();
    expect(within(article).queryAllByRole("button")).toHaveLength(0);
    expect(within(article).queryAllByRole("link")).toHaveLength(0);
    expect(article.querySelectorAll("a, button, input, select, textarea")).toHaveLength(0);
    // The facts of the report.
    expect(article.textContent).toContain("https://example.com/spring-sale");
    expect(article.textContent).toContain("Nov 25, 2026 to Dec 1, 2026 (7 days, UTC)");
    expect(article.textContent).toContain("Not counted in the clicks");
    expect(article.textContent).toContain("Dec 1, 2026, 12:00 UTC");
    expect(article.textContent).toContain("Active · 301 redirect");
  });

  it("gives every table a caption and every header cell a scope", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    const tables = [...doc().querySelectorAll("table")];
    expect(tables.length).toBeGreaterThanOrEqual(6);
    for (const table of tables) {
      const caption = table.querySelector("caption");
      expect(caption?.textContent?.trim()).toBeTruthy();
      // The caption is shown, so it is on paper too.
      expect(caption?.classList.contains("visually-hidden")).toBe(false);
      const ths = [...table.querySelectorAll("th")];
      expect(ths.length).toBeGreaterThan(0);
      for (const th of ths) expect(["col", "row"]).toContain(th.getAttribute("scope"));
      expect(table.querySelectorAll("thead th").length).toBe(
        table.querySelectorAll('thead th[scope="col"]').length,
      );
      for (const row of table.querySelectorAll("tbody tr, tfoot tr")) {
        expect(row.firstElementChild?.getAttribute("scope")).toBe("row");
      }
    }
    // The empty breakdown says so, as text.
    expect(doc().textContent).toContain("Operating systems, most clicks first: no clicks");
  });

  it("draws the chart as labeled SVG, with its table after it and no button", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    const chart = await screen.findByRole("img", { name: /^Clicks per day, / });
    expect(chart.tagName.toLowerCase()).toBe("svg");
    expect(chart.getAttribute("aria-label")).toBe(
      "Clicks per day, Nov 25, 2026 to Dec 1, 2026: 28 in all. The most: 7, Dec 1, 2026. Previous period: 91.",
    );
    const part = chart.closest("section.report-part") as HTMLElement;
    const table = within(part).getByRole("table", {
      name: "Clicks per day, and the same day of the previous period",
    });
    // The table follows the chart, and it is shown.
    expect(chart.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(table.closest("[hidden]")).toBeNull();
    expect(within(table).getAllByRole("row")).toHaveLength(8);
    expect(within(table).getByRole("rowheader", { name: "Dec 1, 2026" })).toBeTruthy();
    expect(within(part).queryByRole("button")).toBeNull();
  });

  it("shows the 20 referrer hosts with the most clicks and the rest as Other, as text", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    const table = await screen.findByRole("table", { name: "Referrers, most clicks first" });
    const rows = within(table).getAllByRole("row");
    // The header, 20 values, Other, and the total.
    expect(rows).toHaveLength(23);
    expect(rows[1]?.textContent).toContain("Direct");
    expect(rows[20]?.textContent).toContain("site19.example.org");
    expect(table.textContent).not.toContain("site20.example.org");
    // site20 to site26 (41 + … + 35 = 266) and the hosts after the top 20 of each day (9).
    expect(rows[21]?.textContent).toContain("Other");
    expect(rows[21]?.textContent).toContain("275");
    expect(within(table).queryAllByRole("link")).toHaveLength(0);
  });

  it("sets the document title while it is open, and puts the old one back after it", async () => {
    // The view of the test before puts its old title back a moment after it is gone.
    await new Promise((done) => setTimeout(done, 20));
    // A title that no screen sets, so only the restore of the view can bring it back.
    document.title = "Before – CLCK";
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    await waitFor(() =>
      expect(document.title).toBe(`CLCK report: links.example.com/spring, ${day(-6)} to ${day(0)}`),
    );
    // The view goes away, and no other page heading comes after it.
    cleanup();
    await waitFor(() => expect(document.title).toBe("Before – CLCK"));
  });

  it("keeps the focus on Show this range while the new report loads, then moves it to the heading and says the range (F1)", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    const other = `from=${day(-20)}&to=${day(-10)}`;
    let release: (() => void) | undefined;
    const held = new Promise<void>((ok) => {
      release = ok;
    });
    mockApi({
      ...linkRoutes(),
      [`GET /domains/1/links/7/stats?${other}`]: async () => {
        await held;
        return { body: linkReport({ from: day(-20), to: day(-10), days: 11 }) };
      },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    // One live region for the range, outside the printed part, and empty at first.
    const status = document.querySelector(".report-toolbar [role=status]") as HTMLElement;
    expect(status).toBeTruthy();
    expect(doc().contains(status)).toBe(false);
    expect(status.textContent).toBe("");
    const from = screen.getByLabelText("From (UTC)") as HTMLInputElement;
    fireEvent.input(from, { target: { value: day(-20) } });
    fireEvent.input(screen.getByLabelText("To (UTC)"), { target: { value: day(-10) } });
    const button = screen.getByRole("button", { name: "Show this range" });
    button.focus();
    fireEvent.click(button);
    await screen.findByText("Loading the report…", { selector: "article p" });
    expect(location.search).toBe(`?${other}`);
    // The toolbar is the same one: the button is on the page and has the focus.
    expect(button.isConnected).toBe(true);
    expect(document.activeElement).toBe(button);
    expect(screen.getByLabelText("From (UTC)")).toBe(from);
    await waitFor(() => expect(status.textContent).toBe("Loading the report…"));
    release?.();
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    const h1 = screen.getByRole("heading", { level: 1 });
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(h1.id).toBe("page-title");
    expect(status.textContent).toBe("The report of Nov 11, 2026 to Nov 21, 2026 is shown.");
    expect(document.querySelectorAll(".report-toolbar [role=status]")).toHaveLength(1);
  });

  it("the fields of the toolbar follow the range of the address (F1)", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    const other = `from=${day(-20)}&to=${day(-10)}&bots=1`;
    mockApi({
      ...linkRoutes(),
      [`GET /domains/1/links/7/stats?${other}`]: () => ({
        body: linkReport({ from: day(-20), to: day(-10), days: 11, bots_included: true }),
      }),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    const from = screen.getByLabelText("From (UTC)") as HTMLInputElement;
    expect(from.value).toBe(day(-6));
    // A change of the address that is not from the form, as back and forward are.
    window.history.pushState({}, "", `/admin/links/7/report?${other}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(from.value).toBe(day(-20)));
    expect((screen.getByLabelText("To (UTC)") as HTMLInputElement).value).toBe(day(-10));
    expect((screen.getByLabelText("Include bots") as HTMLInputElement).checked).toBe(true);
    await waitFor(() =>
      expect(document.querySelector(".report-toolbar [role=status]")?.textContent).toBe(
        "The report of Nov 11, 2026 to Nov 21, 2026 is shown, with bot clicks.",
      ),
    );
  });

  it("prints with the button of the toolbar, which is outside the document part", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    const button = await screen.findByRole("button", { name: "Print or save as PDF" });
    // Not before the report is there.
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(doc().contains(button)).toBe(false);
    expect(button.closest(".report-toolbar")).toBeTruthy();
    expect(button.getAttribute("aria-describedby")).toBeTruthy();
    const hint = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("Save as PDF");
    expect(hint?.textContent).toContain("Headers and footers");
    fireEvent.click(button);
    expect(printSpy).toHaveBeenCalledTimes(1);
    const back = screen.getByRole("link", { name: "Back to link analytics" });
    expect(back.getAttribute("href")).toBe("/admin/links/7/stats");
  });

  it("shows the parts for variants, the group, and Fathom only when the link has them", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    const report = linkReport({
      link: { ...LINK, group_id: 3 },
      variants: [
        {
          variant: "r:r7kq",
          kind: "rule",
          id: "r7kq",
          name: "Rule r7kq: DE; mobile",
          destination: "https://example.de/",
          removed: false,
          clicks: 3,
        },
        {
          variant: "s:old1",
          kind: "split",
          id: "old1",
          name: null,
          destination: null,
          removed: true,
          clicks: 1,
        },
      ],
      group: {
        id: 3,
        total_clicks: 40,
        deleted_channels: [],
        links: [
          {
            id: 7,
            slug: "spring",
            short_url: "https://links.example.com/spring",
            channel: null,
            channel_name: null,
            utm_source: null,
            utm_medium: null,
            clicks: 30,
          },
          {
            id: 8,
            slug: "spring-bsky",
            short_url: "https://links.example.com/spring-bsky",
            channel: "bluesky",
            channel_name: "Bluesky",
            utm_source: "bluesky",
            utm_medium: "social",
            clicks: 10,
          },
        ],
      },
      fathom: {
        event: "Signup",
        through: day(-1),
        code: "ok",
        from: day(-6),
        to: day(-1),
        days: 6,
        clicks: 25,
        visits: 20,
        conversions: 4,
        campaign: "spring",
        source: null,
        group: true,
        by_source: [
          { source: "", visits: 12, conversions: 3 },
          { source: "bluesky", visits: 8, conversions: 1 },
        ],
      },
    });
    mockApi(linkRoutes(ME, report));
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Rules and variants" });
    const h2 = within(doc())
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(h2.slice(-4)).toEqual([
      "Rules and variants",
      "Channel links",
      "Fathom funnel",
      "About these numbers",
    ]);
    const variants = screen.getByRole("table", {
      name: "Clicks of each rule and variant, without bots",
    });
    expect(
      within(variants).getByRole("rowheader", { name: "Variant old1 (removed)" }),
    ).toBeTruthy();
    expect(variants.textContent).toContain("75%");
    const group = screen.getByRole("table", {
      name: "The links of this group, each with its own clicks",
    });
    // The short links are text, not links, and the conversions are by source.
    expect(within(group).queryAllByRole("link")).toHaveLength(0);
    expect(
      within(group).getByRole("rowheader", { name: "links.example.com/spring-bsky" }),
    ).toBeTruthy();
    expect(within(group).getByRole("columnheader", { name: "Conversions" })).toBeTruthy();
    const foot = group.querySelector("tfoot") as HTMLElement;
    expect(foot.textContent).toContain("40");
    expect(foot.textContent).toContain("4");
    const funnel = screen.getByRole("table", {
      name: "Clicks, Fathom visits, and conversions on the same days",
    });
    expect(within(funnel).getByRole("rowheader", { name: "Conversions (Signup)" })).toBeTruthy();
    expect(funnel.textContent).toContain("80%");
    expect(within(doc()).queryAllByRole("link")).toHaveLength(0);
    expect(within(doc()).queryAllByRole("button")).toHaveLength(0);
  });

  it("names the parts of the all-time clicks in the totals, as text (Phase 5)", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(
      linkRoutes(
        ME,
        linkReport({ all_time: { clicks: 108, imported: 7, offset: 40, total: 155 } }),
      ),
    );
    render(<App />);
    const table = await screen.findByRole("table", {
      name: "All-time clicks without bots, as in the links list",
    });
    const rows = [...table.querySelectorAll("tbody tr, tfoot tr")].map((r) =>
      [...r.children].map((c) => c.textContent),
    );
    expect(rows).toEqual([
      ["Counted by CLCK since the link was made", "108"],
      ["Imported from the YOURLS click log", "7"],
      ["From before the import (CSV, Bitly, or YOURLS counter)", "40"],
      ["Clicks, all time", "155"],
    ]);
    // It is in the Totals part, after the table of the period.
    const totals = screen.getByRole("heading", { level: 2, name: "Totals" }).closest("section");
    expect(totals?.contains(table)).toBe(true);
  });

  it("has no all-time table when the answer has none", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes());
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    expect(screen.queryByRole("table", { name: /^All-time clicks/ })).toBeNull();
  });

  it("can be opened by a viewer", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi(linkRoutes(memberMe({ 1: "viewer" })));
    render(<App />);
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Link report: links.example.com/spring",
      }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Totals" })).toBeTruthy();
  });

  it("does not find a link of another domain", async () => {
    goTo(`/admin/links/7/report?${RANGE}`);
    mockApi({
      "GET /me": () => ({ body: ME }),
      [`GET ${STATS}`]: () => ({
        status: 404,
        body: { error: { code: "not_found", message: "There is no such link on this domain." } },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "There is no such link on this domain.",
    );
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Print or save as PDF" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("reads only the answer of link analytics, on the same origin", async () => {
    goTo(`/admin/links/7/report?${RANGE}&bots=1`);
    const { calls, fetchMock } = mockApi({
      "GET /me": () => ({ body: ME }),
      [`GET ${STATS}&bots=1`]: () => ({ body: linkReport({ bots_included: true }) }),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /me", `GET ${STATS}&bots=1`]);
    for (const [input] of fetchMock.mock.calls) {
      expect(String(input)).toMatch(/^\/admin\/api\//);
    }
    expect(doc().textContent).toContain("Included in the clicks");
    expect(within(doc()).getByRole("rowheader", { name: "Clicks with bots" })).toBeTruthy();
  });

  it("uses the range of link analytics, so a report read there is not read again", async () => {
    goTo("/admin/links/7/stats");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/7/stats": () => ({ body: linkReport() }),
      [`GET ${STATS}`]: () => ({ body: linkReport() }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "7 days" }));
    const pdf = await screen.findByRole("link", { name: "Export PDF" });
    await waitFor(() => expect(pdf.getAttribute("href")).toBe(`/admin/links/7/report?${RANGE}`));
    const reads = calls.filter((c) => c.path === STATS).length;
    fireEvent.click(pdf);
    await screen.findByRole("heading", { level: 1, name: "Link report: links.example.com/spring" });
    expect(calls.filter((c) => c.path === STATS)).toHaveLength(reads);
  });

  it("takes the range from the address, and refuses one that is not good", async () => {
    goTo(`/admin/links/7/report?from=${day(-3)}&to=${day(-5)}`);
    const { calls } = mockApi(linkRoutes());
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "The end date is before the start date.",
    );
    expect(calls.some((c) => c.path.includes("/stats"))).toBe(false);
    // A good range from the toolbar.
    fireEvent.input(screen.getByLabelText("From (UTC)"), { target: { value: day(-6) } });
    fireEvent.input(screen.getByLabelText("To (UTC)"), { target: { value: day(0) } });
    fireEvent.click(screen.getByRole("button", { name: "Show this range" }));
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    expect(location.search).toBe(`?${RANGE}`);
  });

  it("has no report in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    goTo(`/admin/links/7/report?${RANGE}`);
    const { calls } = mockApi(linkRoutes());
    render(<App />);
    expect(await screen.findByText("Choose a domain to see the report of a link.")).toBeTruthy();
    expect(calls.some((c) => c.path.includes("/stats"))).toBe(false);
  });
});

/** A 7-day report of the domain, as `GET /domains/:id/stats` sends it to the owner. */
function domainReport(extra: Record<string, unknown> = {}) {
  const values = [10, 20, 30, 40, 50, 60, 70];
  return {
    from: day(-6),
    to: day(0),
    days: 7,
    bots_included: false,
    totals: { ...totals(280, 12), estimated_uniques: 200 },
    series: values.map((v, i) => ({ date: day(i - 6), ...totals(v) })),
    previous: {
      from: day(-13),
      to: day(-7),
      days: 7,
      totals: totals(140),
      series: values.map((v, i) => ({ date: day(i - 13), ...totals(v / 2) })),
    },
    fathom: null,
    today: day(0),
    // The owner's notes: never part of a report.
    usage: {
      clicks_stopped: true,
      storage_warning: null,
      cron_status: null,
      rollup_day: null,
    },
    ...extra,
  };
}

const DOMAIN_STATS = `/domains/1/stats?${RANGE}`;

function domainRoutes(me: unknown = ME, report: unknown = domainReport()) {
  return {
    "GET /me": () => ({ body: me }),
    [`GET ${DOMAIN_STATS}`]: () => ({ body: report }),
  };
}

describe("report view of a domain", () => {
  it("is a document: one h1, an h2 for each part, and no button or link", async () => {
    goTo(`/admin/report?${RANGE}`);
    mockApi(domainRoutes());
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    const article = doc();
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(within(article).getByRole("heading", { level: 1 }).textContent).toBe(
      "Domain report: links.example.com",
    );
    expect(
      within(article)
        .getAllByRole("heading", { level: 2 })
        .map((h) => h.textContent),
    ).toEqual(["Totals", "Clicks per day", "About these numbers"]);
    expect(article.querySelectorAll("a, button, input, select, textarea")).toHaveLength(0);
    for (const table of article.querySelectorAll("table")) {
      expect(table.querySelector("caption")?.textContent?.trim()).toBeTruthy();
      for (const th of table.querySelectorAll("th")) {
        expect(["col", "row"]).toContain(th.getAttribute("scope"));
      }
    }
    const totalsTable = screen.getByRole("table", {
      name: "Totals of every link of the domain, this period and the previous period",
    });
    const clicks = within(totalsTable).getByRole("rowheader", { name: "Clicks" }).closest("tr");
    expect(clicks?.textContent).toBe("Clicks280140+100%");
    const chart = screen.getByRole("img", { name: /^Clicks per day, / });
    const table = screen.getByRole("table", {
      name: "Clicks per day, and the same day of the previous period",
    });
    expect(chart.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The owner's notes of the links list are not in the report.
    expect(article.textContent).not.toMatch(/stopped|daily job/i);
    expect(article.textContent).toContain("Nov 25, 2026 to Dec 1, 2026 (7 days, UTC)");
  });

  it("sets the document title while it is open, and prints with the toolbar button", async () => {
    goTo(`/admin/report?${RANGE}`);
    mockApi({ ...domainRoutes(), "GET /domains/1/links": () => ({ body: { links: [] } }) });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    await waitFor(() =>
      expect(document.title).toBe(`CLCK report: links.example.com, ${day(-6)} to ${day(0)}`),
    );
    fireEvent.click(screen.getByRole("button", { name: "Print or save as PDF" }));
    expect(printSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("link", { name: "Back to links" }));
    await screen.findByRole("heading", { level: 1, name: "Links" });
    await waitFor(() => expect(document.title).toBe("Links – CLCK"));
  });

  it("shows the Fathom part only for a domain with a Fathom site", async () => {
    goTo(`/admin/report?${RANGE}`);
    const fathom = {
      event: "Signup",
      through: day(-1),
      code: "ok",
      from: day(-6),
      to: day(-1),
      days: 6,
      clicks: 200,
      visits: 150,
      conversions: 12,
    };
    mockApi(domainRoutes(ME, domainReport({ fathom })));
    render(<App />);
    const table = await screen.findByRole("table", {
      name: "Clicks, Fathom visits, and conversions on the same days",
    });
    expect(within(doc()).getByRole("heading", { level: 2, name: "Fathom" })).toBeTruthy();
    expect(within(table).getByRole("rowheader", { name: "Conversions (Signup)" })).toBeTruthy();
    expect(table.textContent).toContain("75%");
    expect(table.textContent).toContain("6%");
    expect(doc().textContent).toContain("6 days with Fathom numbers");
  });

  it("can be opened by a viewer, and reads only the totals route of the domain", async () => {
    goTo(`/admin/report?${RANGE}`);
    const member = memberMe({ 1: "viewer" });
    const { calls, fetchMock } = mockApi(domainRoutes(member, domainReport({ usage: undefined })));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Domain report: links.example.com" });
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /me", `GET ${DOMAIN_STATS}`]);
    for (const [input] of fetchMock.mock.calls) {
      expect(String(input)).toMatch(/^\/admin\/api\//);
    }
  });

  it("is the report of the active domain, and has none in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "2");
    goTo(`/admin/report?${RANGE}`);
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      [`GET /domains/2/stats?${RANGE}`]: () => ({ body: domainReport() }),
    });
    const first = render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Domain report: two.example.net" });
    await screen.findByRole("heading", { level: 2, name: "Totals" });
    first.unmount();
    localStorage.setItem("clck.activeDomain", "all");
    render(<App />);
    expect(await screen.findByText("Choose a domain to see its report.")).toBeTruthy();
    expect(calls.filter((c) => c.path.includes("/stats"))).toHaveLength(1);
  });
});
