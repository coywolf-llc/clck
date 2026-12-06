import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { customRangeProblem, presetRange } from "../src/components/date-range";
import { goTo, ME, memberMe, mockApi } from "./helpers";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const TODAY = Math.floor(NOW / 86_400_000);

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
  source: "emdash",
  external_key: null,
  created_at: "2026-11-01T08:00:00.000Z",
  updated_at: "2026-11-20T08:00:00.000Z",
};

function day(offset: number): string {
  return new Date(NOW + offset * 86_400_000).toISOString().slice(0, 10);
}

function totals(clicks: number, bots = 0) {
  return { clicks, estimated_uniques: clicks, bots, imported: 0, imported_bots: 0 };
}

/** A 7-day report with the clicks 1..7 and the previous period 10..16. */
function dayReport(extra: Record<string, unknown> = {}) {
  const values = [1, 2, 3, 4, 5, 6, 7];
  const before = [10, 11, 12, 13, 14, 15, 16];
  return {
    link: LINK,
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
        { value: "evil.example", clicks: 12, imported: 0 },
        { value: "", clicks: 9, imported: 0 },
        { value: "(other)", clicks: 4, imported: 0 },
        { value: "=HYPERLINK(1)", clicks: 3, imported: 0 },
      ],
      country: [{ value: "US", clicks: 20, imported: 0 }],
      device: [{ value: "mobile", clicks: 28, imported: 0 }],
      browser: [{ value: "Safari", clicks: 28, imported: 0 }],
      os: [{ value: "iOS", clicks: 28, imported: 0 }],
    },
    today: day(0),
    destination_history: [
      {
        destination: "https://example.com/draft",
        source: "emdash",
        changed_at: "2026-11-20T08:00:00.000Z",
      },
    ],
    ...extra,
  };
}

function hourReport() {
  const start = Date.parse("2026-11-30T13:00:00Z");
  const hour = (i: number) => new Date(start + i * 3_600_000).toISOString();
  return {
    ...dayReport(),
    range: "24h",
    from: hour(0),
    to: hour(24),
    hours: 24,
    totals: { ...totals(5), estimated_uniques: null },
    series: Array.from({ length: 24 }, (_, i) => ({
      hour: hour(i),
      ...totals(i === 23 ? 5 : 0),
      estimated_uniques: null,
    })),
    previous: {
      from: hour(-24),
      to: hour(0),
      hours: 24,
      totals: { ...totals(0), estimated_uniques: null },
      series: Array.from({ length: 24 }, (_, i) => ({
        hour: hour(i - 24),
        ...totals(0),
        estimated_uniques: null,
      })),
    },
  };
}

function routes(me: unknown = ME) {
  return {
    "GET /me": () => ({ body: me }),
    // The answer of the default range names its own 30 days, as the API does.
    "GET /domains/1/links/7/stats": () => ({
      body: dayReport({ from: "2026-11-02", to: "2026-12-01", days: 30 }),
    }),
    "GET /domains/1/links/7/stats?from=2026-11-25&to=2026-12-01": () => ({ body: dayReport() }),
    "GET /domains/1/links/7/stats?range=24h": () => ({ body: hourReport() }),
  };
}

const statsCalls = (calls: { path: string }[]) =>
  calls.filter((c) => c.path.startsWith("/domains/1/links/7/stats")).map((c) => c.path);

describe("link analytics", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the link, the totals, and the UTC note", async () => {
    mockApi(routes());
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" }),
    ).toBeTruthy();
    // The destination is in the header and in the destination history.
    expect(screen.getAllByText("https://example.com/spring-sale")).toHaveLength(2);
    expect(screen.getByText("From EmDash")).toBeTruthy();
    expect(screen.getByText(/Campaign: spring/)).toBeTruthy();
    const cards = within(document.querySelector(".stat-cards") as HTMLElement);
    expect(cards.getByText("Clicks")).toBeTruthy();
    expect(cards.getByText("28")).toBeTruthy();
    expect(cards.getByText("−69% vs previous 30 days")).toBeTruthy();
    expect(cards.getByText("Bot clicks")).toBeTruthy();
    expect(cards.getByText("3")).toBeTruthy();
    expect(cards.getByText("21")).toBeTruthy();
    expect(screen.queryByText("Imported clicks")).toBeNull();
    expect(
      screen.getByText(/Days are in UTC\. Totals for past days update each day at 06:17 UTC\./),
    ).toBeTruthy();
  });

  it("asks the API for the dates of each range button", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    expect(statsCalls(calls)).toEqual(["/domains/1/links/7/stats?from=2026-11-02&to=2026-12-01"]);
    const group = screen.getByRole("group", { name: "Date range" });
    expect(
      within(group).getByRole("button", { name: "30 days" }).getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(within(group).getByRole("button", { name: "7 days" }));
    await waitFor(() =>
      expect(statsCalls(calls)).toContain("/domains/1/links/7/stats?from=2026-11-25&to=2026-12-01"),
    );
    expect(within(group).getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(within(group).getByRole("button", { name: "90 days" }));
    await waitFor(() =>
      expect(statsCalls(calls)).toContain("/domains/1/links/7/stats?from=2026-09-03&to=2026-12-01"),
    );
    fireEvent.click(within(group).getByRole("button", { name: "24 h" }));
    await waitFor(() => expect(statsCalls(calls)).toContain("/domains/1/links/7/stats?range=24h"));
    expect(await screen.findByRole("heading", { name: "Clicks per hour" })).toBeTruthy();
    expect(screen.getByText("Counted for days, not hours")).toBeTruthy();

    fireEvent.click(within(group).getByRole("button", { name: "Custom" }));
    const from = screen.getByLabelText("From (UTC)");
    const to = screen.getByLabelText("To (UTC)");
    fireEvent.input(from, { target: { value: "2026-10-31" } });
    fireEvent.input(to, { target: { value: "2026-10-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("The end date is before the start date.")).toBeTruthy();
    expect(statsCalls(calls).some((p) => p.includes("2026-10-"))).toBe(false);
    fireEvent.input(from, { target: { value: "2026-10-01" } });
    fireEvent.input(to, { target: { value: "2026-10-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(statsCalls(calls)).toContain("/domains/1/links/7/stats?from=2026-10-01&to=2026-10-31"),
    );
  });

  it("adds bots to the request when Include bots is on", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Include bots"));
    await waitFor(() =>
      expect(statsCalls(calls)).toContain(
        "/domains/1/links/7/stats?from=2026-11-02&to=2026-12-01&bots=1",
      ),
    );
  });

  it("has a table with the numbers of the chart", async () => {
    mockApi(routes());
    render(<App />);
    const chart = await screen.findByRole("img", { name: /^Clicks per day, / });
    expect(chart.getAttribute("aria-label")).toBe(
      "Clicks per day, Nov 25, 2026 to Dec 1, 2026: 28 in all. The most: 7, Dec 1, 2026. Previous period: 91.",
    );
    const show = screen.getByRole("button", { name: "Show as table" });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    const wrap = document.getElementById(show.getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(wrap.hidden).toBe(true);
    fireEvent.click(show);
    expect(show.getAttribute("aria-expanded")).toBe("true");
    expect(wrap.hidden).toBe(false);
    const rows = within(wrap).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(7);
    const report = dayReport();
    rows.forEach((row, i) => {
      const cells = within(row).getAllByRole("cell");
      expect(cells[0]?.textContent).toBe(String(report.series[i]?.clicks));
      expect(cells[2]?.textContent).toBe(String(report.previous.series[i]?.clicks));
    });
    // Without the comparison, the previous period leaves the chart and the table.
    fireEvent.click(screen.getByLabelText("Compare with previous period"));
    expect(within(wrap).queryByRole("columnheader", { name: "Previous period" })).toBeNull();
    expect(chart.querySelectorAll("rect.bar.previous")).toHaveLength(0);
  });

  it("gives each export link the range of the screen", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    expect(
      screen.getByRole("link", { name: "Export CSV of clicks per day" }).getAttribute("href"),
    ).toBe("/admin/api/domains/1/links/7/stats.csv?report=daily&from=2026-11-02&to=2026-12-01");
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(2));
    await waitFor(() => {
      const daily = screen.getByRole("link", { name: "Export CSV of clicks per day" });
      expect(daily.getAttribute("href")).toBe(
        "/admin/api/domains/1/links/7/stats.csv?report=daily&from=2026-11-25&to=2026-12-01",
      );
    });
    const referrers = screen.getByRole("link", { name: "Export CSV of referrers" });
    expect(referrers.getAttribute("href")).toBe(
      "/admin/api/domains/1/links/7/stats.csv?report=referrer_host&from=2026-11-25&to=2026-12-01",
    );
    expect(referrers.hasAttribute("download")).toBe(true);
    for (const name of ["countries", "devices", "browsers", "operating systems"]) {
      expect(screen.getByRole("link", { name: `Export CSV of ${name}` })).toBeTruthy();
    }
    // Hours have no CSV.
    fireEvent.click(screen.getByRole("button", { name: "24 h" }));
    expect(await screen.findByRole("heading", { name: "Clicks per hour" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Export CSV/ })).toBeNull();
  });

  it("opens the report view of the same range with Export PDF, for ranges of days only", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    expect(screen.getByRole("link", { name: "Export PDF" }).getAttribute("href")).toBe(
      "/admin/links/7/report?from=2026-11-02&to=2026-12-01",
    );
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(statsCalls(calls)).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Export PDF" }).getAttribute("href")).toBe(
        "/admin/links/7/report?from=2026-11-25&to=2026-12-01",
      ),
    );
    // The last 24 hours have no report view, as they have no CSV.
    fireEvent.click(screen.getByRole("button", { name: "24 h" }));
    expect(await screen.findByRole("heading", { name: "Clicks per hour" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Export PDF" })).toBeNull();
    expect(screen.getByText(/CSV files and PDF reports are for ranges of days/)).toBeTruthy();
  });

  it("shows referrers as text, never as links", async () => {
    mockApi(routes());
    render(<App />);
    const card = (await screen.findByRole("heading", { name: "Referrers" })).closest(
      "section",
    ) as HTMLElement;
    expect(within(card).getByText("evil.example")).toBeTruthy();
    expect(within(card).getByText("Direct")).toBeTruthy();
    expect(within(card).getByText("Other hosts")).toBeTruthy();
    expect(within(card).getByText("=HYPERLINK(1)")).toBeTruthy();
    const links = within(card).getAllByRole("link");
    expect(links.map((a) => a.textContent)).toEqual(["Export CSV of referrers"]);
    expect(screen.getByRole("heading", { name: "Operating systems" })).toBeTruthy();
    expect(screen.getByText("United States (US)")).toBeTruthy();
    expect(screen.getByText("Mobile")).toBeTruthy();
  });

  it("lists the destination history, with Restore on an old destination", async () => {
    mockApi(routes());
    render(<App />);
    const card = (await screen.findByRole("heading", { name: "Destination history" })).closest(
      "section",
    ) as HTMLElement;
    const items = within(card).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("https://example.com/spring-sale");
    expect(items[0]?.textContent).toContain("Current");
    expect(items[1]?.textContent).toContain("https://example.com/draft");
    expect(items[1]?.textContent).toContain("Changed by EmDash");
    // One button, on the old destination, named with it. The current one has none.
    const buttons = within(card).getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toMatch(
      /^Restore the destination https:\/\/example\.com\/draft, used until /,
    );
    expect(within(items[0] as HTMLElement).queryByRole("button")).toBeNull();
    expect(within(card).queryByRole("link")).toBeNull();
  });

  it("shows the screen to a viewer, with no edit button", async () => {
    mockApi(routes(memberMe({ 1: "viewer" })));
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" }),
    ).toBeTruthy();
    expect(screen.getByRole("img", { name: /^Clicks per day, / })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Edit link" })).toBeNull();
    expect(screen.getByRole("link", { name: "Export CSV of clicks per day" })).toBeTruthy();
  });

  it("shows an editor the edit button", async () => {
    mockApi(routes());
    render(<App />);
    const edit = await screen.findByRole("link", { name: "Edit link" });
    expect(edit.getAttribute("href")).toBe("/admin/links/7");
  });

  it("shows the imported clicks card only when there are any", async () => {
    mockApi({
      ...routes(),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({ totals: { ...totals(28, 3), imported: 40 } }),
      }),
    });
    render(<App />);
    expect(await screen.findByText("Imported clicks")).toBeTruthy();
    expect(screen.getByText("40")).toBeTruthy();
  });

  it("shows Clicks, all time, with the clicks from before CLCK named, for ranges of days only (Phase 5)", async () => {
    mockApi({
      ...routes(),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({ all_time: { clicks: 108, imported: 7, offset: 40, total: 155 } }),
      }),
      "GET /domains/1/links/7/stats?range=24h": () => ({
        body: { ...hourReport(), all_time: null },
      }),
    });
    render(<App />);
    const card = (await screen.findByText("Clicks, all time")).closest(".stat-card") as HTMLElement;
    expect(within(card).getByText("155")).toBeTruthy();
    expect(
      within(card).getByText(
        "108 counted by CLCK, 7 from the YOURLS click log, 40 from before the import",
      ),
    ).toBeTruthy();
    expect(document.querySelector(".stat-cards")?.getAttribute("aria-label")).toBe(
      "Totals of the last 7 days, and all-time clicks",
    );
    fireEvent.click(screen.getByRole("button", { name: "24 h" }));
    await waitFor(() => expect(screen.queryByText("Clicks, all time")).toBeNull());
  });

  it("says that the all-time clicks have no imported part when there is none", async () => {
    mockApi({
      ...routes(),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({ all_time: { clicks: 28, imported: 0, offset: 0, total: 28 } }),
      }),
    });
    render(<App />);
    const card = (await screen.findByText("Clicks, all time")).closest(".stat-card") as HTMLElement;
    expect(within(card).getByText("Since the link was made, without bots")).toBeTruthy();
  });

  it("says when the link is not on the active domain", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/7/stats": () => ({
        status: 404,
        body: { error: { code: "not_found", message: "There is no such link on this domain." } },
      }),
    });
    render(<App />);
    expect(await screen.findByText("There is no such link on this domain.")).toBeTruthy();
  });

  it("is reached from the slug in the links list", async () => {
    goTo("/admin/links");
    mockApi({
      ...routes(),
      "GET /domains/1/links": () => ({
        body: { links: [{ ...LINK, stats: { all_time: 3, last_14_days: [] } }], nextCursor: null },
      }),
    });
    render(<App />);
    const slug = await screen.findByRole("link", { name: "/spring" });
    expect(slug.getAttribute("href")).toBe("/admin/links/7/stats");
    fireEvent.click(slug);
    expect(
      await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" }),
    ).toBeTruthy();
  });
});

describe("link analytics: link rules (Task 6)", () => {
  const RULED = {
    ...LINK,
    expires_at: "2027-01-31T23:59:00.000Z",
    max_clicks: 100,
    counted_clicks: 37,
    has_password: true,
    preview: false,
    path_passthrough: false,
    targeting: {
      rules: [{ id: "de", countries: ["DE"], devices: [], destination: "https://example.com/de" }],
      split: [
        { id: "a", weight: 50, destination: null },
        { id: "b", weight: 50, destination: "https://example.com/b" },
      ],
    },
    active: true,
    inactive_reason: null,
  };
  const VARIANTS = [
    {
      variant: "r:de",
      kind: "rule",
      id: "de",
      name: "Rule de: DE",
      destination: "https://example.com/de",
      removed: false,
      clicks: 6,
    },
    {
      variant: "s:a",
      kind: "split",
      id: "a",
      name: "Variant a: 50%",
      destination: null,
      removed: false,
      clicks: 9,
    },
    {
      variant: "s:b",
      kind: "split",
      id: "b",
      name: "Variant b: 50%",
      destination: "https://example.com/b",
      removed: false,
      clicks: 3,
    },
    {
      variant: "r:old",
      kind: "rule",
      id: "old",
      name: null,
      destination: null,
      removed: true,
      clicks: 2,
    },
  ];
  const LOCK = { locked_until: "2026-12-01T12:10:00.000Z", fails: 5, daily_limit: false };

  function ruleRoutes(me: unknown, link: unknown, extra: Record<string, unknown> = {}) {
    const report = (base: Record<string, unknown>) => ({
      ...base,
      link,
      variants: VARIANTS,
      password_lock: LOCK,
      ...extra,
    });
    return {
      "GET /me": () => ({ body: me }),
      "GET /domains/1/links/7/stats": () => ({
        body: report(dayReport({ from: "2026-11-02", to: "2026-12-01", days: 30 })),
      }),
      "GET /domains/1/links/7/stats?range=24h": () => ({ body: report(hourReport()) }),
      "POST /domains/1/links/7/unlock": () => ({
        body: { link, password_lock: { locked_until: null, fails: 0, daily_limit: false } },
      }),
    };
  }

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the state and the rules of the link in words", async () => {
    mockApi(ruleRoutes(ME, RULED));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    const badges = [...document.querySelectorAll(".page-header .tags .badge")].map(
      (b) => b.textContent,
    );
    expect(badges).toEqual([
      "Active",
      "301 redirect",
      "From EmDash",
      "Expires Jan 31, 2027",
      "37 of 100 clicks",
      "Password protected",
      "Targeting",
      "A/B test",
    ]);
  });

  it("says that an expired link and a used-up link no longer redirect", async () => {
    const expired = { ...RULED, active: false, inactive_reason: "expired" };
    mockApi(ruleRoutes(ME, expired));
    render(<App />);
    expect(
      await screen.findByText(
        /This link no longer redirects: it expired on Jan 31, 2027, 23:59 UTC\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Active")).toBeNull();
    const badge = screen.getByText("Expired");
    expect(badge.className).toBe("badge warn");
    cleanup();
    clearReportCache();
    const used = { ...RULED, active: false, inactive_reason: "limit_reached", counted_clicks: 100 };
    mockApi(ruleRoutes(ME, used));
    render(<App />);
    expect(
      await screen.findByText(/This link no longer redirects: its click limit of 100 is reached\./),
    ).toBeTruthy();
    expect(screen.getByText("Click limit reached")).toBeTruthy();
  });

  it("lists the clicks of each rule and variant, with a CSV of the range", async () => {
    mockApi(ruleRoutes(ME, RULED));
    render(<App />);
    const card = (await screen.findByRole("heading", { name: "Rules and variants" })).closest(
      "section",
    ) as HTMLElement;
    const rows = within(card)
      .getAllByRole("row")
      .slice(1)
      .map((r) => [...r.querySelectorAll("th, td")].map((c) => c.textContent));
    expect(rows).toEqual([
      ["Rule de: DE", "https://example.com/de", "6", "30%"],
      ["Variant a: 50%", "The link's own destination", "9", "45%"],
      ["Variant b: 50%", "https://example.com/b", "3", "15%"],
      ["Rule old (removed)", "–", "2", "10%"],
    ]);
    // The destinations are text, never links.
    expect(
      within(card)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Export CSV of rules and variants"]);
    expect(
      within(card)
        .getByRole("link", { name: "Export CSV of rules and variants" })
        .getAttribute("href"),
    ).toBe("/admin/api/domains/1/links/7/stats.csv?report=variants&from=2026-11-02&to=2026-12-01");
    // Hours have no CSV.
    fireEvent.click(screen.getByRole("button", { name: "24 h" }));
    await screen.findByRole("heading", { name: "Clicks per hour" });
    expect(screen.getByRole("heading", { name: "Rules and variants" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Export CSV of rules and variants" })).toBeNull();
  });

  it("has no card for a link without rules or variant clicks", async () => {
    mockApi(ruleRoutes(ME, LINK, { variants: [], password_lock: null }));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    expect(screen.queryByRole("heading", { name: "Rules and variants" })).toBeNull();
    expect(screen.queryByText(/The password form is locked/)).toBeNull();
  });

  it("shows an editor the lock with Unlock now", async () => {
    const { calls } = mockApi(ruleRoutes(memberMe({ 1: "editor" }), RULED));
    render(<App />);
    expect(await screen.findByText(/The password form is locked/)).toBeTruthy();
    expect(screen.getByText(/until Dec 1, 12:10 UTC, after 5 wrong passwords/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unlock now" }));
    const done = await screen.findByText(
      "The password form is unlocked. Visitors can type the password again.",
    );
    await waitFor(() => expect(document.activeElement).toBe(done));
    expect(calls.some((c) => c.method === "POST" && c.path === "/domains/1/links/7/unlock")).toBe(
      true,
    );
  });

  it("shows a viewer the values and no controls", async () => {
    const { calls } = mockApi(ruleRoutes(memberMe({ 1: "viewer" }), RULED));
    render(<App />);
    expect(await screen.findByText(/The password form is locked/)).toBeTruthy();
    expect(screen.getByText("An editor of the domain can unlock it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unlock now" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Edit link" })).toBeNull();
    expect(screen.getByText("Password protected")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Rules and variants" })).toBeTruthy();
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("date range rules", () => {
  it("makes the presets end today, in UTC", () => {
    expect(presetRange("7d", TODAY)).toEqual({ from: "2026-11-25", to: "2026-12-01" });
    expect(presetRange("30d", TODAY)).toEqual({ from: "2026-11-02", to: "2026-12-01" });
    expect(presetRange("90d", TODAY)).toEqual({ from: "2026-09-03", to: "2026-12-01" });
  });

  it("checks a custom range", () => {
    expect(customRangeProblem("", "2026-12-01", TODAY)).toBe("Enter both dates.");
    expect(customRangeProblem("2026-12-01", "2026-11-01", TODAY)).toBe(
      "The end date is before the start date.",
    );
    expect(customRangeProblem("2026-11-01", "2026-12-02", TODAY)).toBe(
      "The end date is after today.",
    );
    expect(customRangeProblem("2025-11-30", "2026-12-01", TODAY)).toBe(
      "A range has at most 366 days.",
    );
    expect(customRangeProblem("2025-12-01", "2026-12-01", TODAY)).toBeNull();
  });
});

describe("channel links card (Q93)", () => {
  const groupLink = (
    id: number,
    slug: string,
    channel: string | null,
    name: string | null,
    source: string | null,
    medium: string | null,
    clicks: number,
  ) => ({
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    channel,
    channel_name: name,
    utm_source: source,
    utm_medium: medium,
    clicks,
  });
  const GROUP = {
    id: 77,
    total_clicks: 100,
    deleted_channels: [] as string[],
    links: [
      groupLink(7, "spring", null, null, null, null, 10),
      groupLink(8, "spring-bs", "bluesky", "Bluesky", "bluesky", "social", 60),
      groupLink(9, "spring-nl", "newsletter", "Newsletter", "newsletter", "email", 30),
    ],
  };
  const channel = (
    key: string,
    name: string,
    source: string,
    medium: string | null,
    suffix: string,
  ) => ({
    key,
    name,
    source,
    medium,
    suffix,
    position: 0,
    created_at: "2026-11-01T00:00:00.000Z",
  });
  const CHANNELS = [
    channel("bluesky", "Bluesky", "bluesky", "social", "bs"),
    channel("mastodon", "Mastodon", "mastodon", "social", "ma"),
    channel("newsletter", "Newsletter", "newsletter", "email", "nl"),
    channel("print", "Print / QR", "print", "qr", "qr"),
  ];

  function groupRoutes(me: unknown = ME, group: unknown = GROUP) {
    return {
      "GET /me": () => ({ body: me }),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({ from: "2026-11-02", to: "2026-12-01", days: 30, group }),
      }),
      "GET /domains/1/channels": () => ({ body: { channels: CHANNELS } }),
      "POST /domains/1/links/7/channels": (body: unknown) => ({
        status: 201,
        body: {
          link: { ...LINK, created: false },
          links: [
            { ...LINK, created: false },
            ...((body as { channels: string[] }).channels ?? []).map((c, i) => ({
              ...LINK,
              id: 20 + i,
              slug: `spring-${c}`,
              created: true,
            })),
          ],
          skipped: [],
        },
      }),
    };
  }

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows each link of the group with its clicks, its share, and a Total row", async () => {
    mockApi(groupRoutes());
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    const rows = within(card).getAllByRole("row");
    // Header, three links, and the Total row.
    expect(rows).toHaveLength(5);
    const text = rows.map((r) => r.textContent?.replace(/\s+/g, " ").trim());
    expect(text[1]).toContain("links.example.com/spring");
    expect(text[1]).toContain("Main link · this report");
    expect(text[1]).toContain("10%");
    expect(text[2]).toContain("bluesky / social");
    expect(text[2]).toContain("60");
    expect(text[2]).toContain("60%");
    expect(text[4]).toContain("Total");
    expect(text[4]).toContain("100");
    // The other links of the group open their own report.
    expect(
      within(card).getByRole("link", { name: "links.example.com/spring-bs" }).getAttribute("href"),
    ).toBe("/admin/links/8/stats");
    expect(within(card).getByText(/the main link does not include the clicks/)).toBeTruthy();
  });

  it("offers only the channels that the group does not have, and adds them", async () => {
    const { calls } = mockApi(groupRoutes());
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    fireEvent.click(await within(card).findByRole("button", { name: "Add channel" }));
    const dialog = await screen.findByRole("dialog", { name: "Add channel links" });
    const boxes = within(dialog).getAllByRole("checkbox");
    expect(boxes.map((b) => b.parentElement?.textContent)).toEqual([
      "Mastodonmastodon / social",
      "Print / QRprint / qr",
    ]);
    const before = statsCalls(calls).length;
    fireEvent.click(within(dialog).getByLabelText(/^Mastodon/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add links" }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === "POST" && c.path === "/domains/1/links/7/channels")?.body,
      ).toEqual({ channels: ["mastodon"] }),
    );
    expect(await screen.findByText("Made 1 channel link.")).toBeTruthy();
    // The report reads again, with the new link.
    await waitFor(() => expect(statsCalls(calls).length).toBe(before + 1));
  });

  it("does not offer a channel whose link was deleted, and says why (review finding C3)", async () => {
    mockApi(groupRoutes(ME, { ...GROUP, deleted_channels: ["mastodon"] }));
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    fireEvent.click(await within(card).findByRole("button", { name: "Add channel" }));
    const dialog = await screen.findByRole("dialog", { name: "Add channel links" });
    expect(
      within(dialog)
        .getAllByRole("checkbox")
        .map((b) => b.parentElement?.textContent),
    ).toEqual(["Print / QRprint / qr"]);
    expect(
      within(card).getByText(
        "The Mastodon channel link of this group was deleted. A deleted channel link is not made again.",
      ),
    ).toBeTruthy();
    cleanup();
    clearReportCache();

    // No channel is left: no button, and the reason stays.
    mockApi(groupRoutes(ME, { ...GROUP, deleted_channels: ["mastodon", "print", "gone"] }));
    render(<App />);
    const full = await screen.findByRole("region", { name: "Channel links" });
    expect(
      await within(full).findByText(
        "The Mastodon, Print / QR, and gone channel links of this group were deleted. A deleted channel link is not made again.",
      ),
    ).toBeTruthy();
    expect(within(full).queryByRole("button", { name: "Add channel" })).toBeNull();
    cleanup();
    clearReportCache();

    // A viewer cannot add channels, so the line is not there.
    mockApi(groupRoutes(memberMe({ 1: "viewer" }), { ...GROUP, deleted_channels: ["mastodon"] }));
    render(<App />);
    const viewer = await screen.findByRole("region", { name: "Channel links" });
    expect(within(viewer).queryByText(/was deleted/)).toBeNull();
  });

  it("asks for a channel before it sends", async () => {
    const { calls } = mockApi(groupRoutes());
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
    const dialog = await screen.findByRole("dialog", { name: "Add channel links" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add links" }));
    expect(await within(dialog).findByText("Choose at least one channel.")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("shows a viewer the card with no change buttons, and a QR code for each link", async () => {
    const { calls } = mockApi(groupRoutes(memberMe({ 1: "viewer" })));
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    expect(within(card).getAllByRole("row")).toHaveLength(5);
    // A QR code only reads the short link, so a viewer has it too (Task 8).
    expect(
      within(card)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([
      "QR code for links.example.com/spring",
      "QR code for links.example.com/spring-bs",
      "QR code for links.example.com/spring-nl",
    ]);
    expect(calls.some((c) => c.path === "/domains/1/channels")).toBe(false);
  });

  it("offers Add channel on a link without a group to an editor only", async () => {
    mockApi(groupRoutes(ME, null));
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    expect(within(card).getByText("This link has no channel links yet.")).toBeTruthy();
    expect(await within(card).findByRole("button", { name: "Add channel" })).toBeTruthy();
    cleanup();

    mockApi(groupRoutes(memberMe({ 1: "viewer" }), null));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    await screen.findByRole("region", { name: "Clicks per day" });
    expect(screen.queryByRole("region", { name: "Channel links" })).toBeNull();
  });
});

describe("destination history: Restore", () => {
  const DRAFT = "https://example.com/draft";
  const OLD = { destination: DRAFT, source: "emdash", changed_at: "2026-11-20T08:00:00.000Z" };
  const member = (
    id: number,
    slug: string,
    channel: string | null,
    source: string | null,
    clicks: number,
  ) => ({
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    channel,
    channel_name: channel,
    utm_source: source,
    utm_medium: null,
    clicks,
  });
  const GROUP = {
    id: 77,
    total_clicks: 6,
    deleted_channels: [] as string[],
    links: [
      member(7, "spring", null, null, 1),
      member(8, "spring-bs", "bluesky", "bluesky", 2),
      member(9, "spring-nl", "newsletter", "newsletter", 3),
    ],
  };

  /**
   * The report of the default range. After a PATCH that `restore` answers, the report has the
   * old destination as the current one, and the destination of before in the history.
   */
  function restoreRoutes(opts: {
    me?: unknown;
    history?: unknown[];
    group?: unknown;
    restore?: (body: unknown) => { status?: number; body?: unknown };
  }) {
    let restored = false;
    return {
      "GET /me": () => ({ body: opts.me ?? ME }),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({
          from: "2026-11-02",
          to: "2026-12-01",
          days: 30,
          group: opts.group ?? null,
          ...(restored
            ? {
                link: { ...LINK, destination: DRAFT },
                destination_history: [
                  {
                    destination: LINK.destination,
                    source: "admin",
                    changed_at: "2026-12-01T12:00:00.000Z",
                  },
                  OLD,
                ],
              }
            : { destination_history: opts.history ?? [OLD] }),
        }),
      }),
      "PATCH /domains/1/links/7": (body: unknown) => {
        const out = opts.restore
          ? opts.restore(body)
          : { body: { link: { ...LINK, destination: DRAFT } } };
        if ((out.status ?? 200) < 300) restored = true;
        return out;
      },
    };
  }

  async function historyCard(): Promise<HTMLElement> {
    return (await screen.findByRole("heading", { name: "Destination history" })).closest(
      "section",
    ) as HTMLElement;
  }

  const restoreButton = (card: HTMLElement) =>
    within(card).getByRole("button", { name: /^Restore the destination / });

  const patches = (calls: { method: string; path: string; body: unknown }[]) =>
    calls.filter((c) => c.method === "PATCH");

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is not offered to a viewer, and is offered to an editor", async () => {
    mockApi(restoreRoutes({ me: memberMe({ 1: "viewer" }) }));
    render(<App />);
    const viewer = await historyCard();
    expect(within(viewer).getAllByRole("listitem")).toHaveLength(2);
    expect(within(viewer).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Restore this destination?" })).toBeNull();
    cleanup();
    clearReportCache();

    mockApi(restoreRoutes({ me: memberMe({ 1: "editor" }) }));
    render(<App />);
    expect(restoreButton(await historyCard())).toBeTruthy();
  });

  it("is not offered on an old destination that is the destination of now", async () => {
    const back = {
      destination: LINK.destination,
      source: "admin",
      changed_at: "2026-11-10T08:00:00.000Z",
    };
    mockApi(restoreRoutes({ history: [OLD, back] }));
    render(<App />);
    const card = await historyCard();
    const items = within(card).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(card).getAllByRole("button")).toHaveLength(1);
    expect(within(items[1] as HTMLElement).getByRole("button").textContent).toContain(DRAFT);
    expect(within(items[2] as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("asks first, sends only the destination, reads the report again, and moves the focus", async () => {
    const { calls } = mockApi(restoreRoutes({}));
    render(<App />);
    const card = await historyCard();
    // As a click in a browser does, the button gets the focus.
    const button = restoreButton(card);
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    const text = dialog.textContent?.replace(/\s+/g, " ") ?? "";
    expect(text).toContain("links.example.com/spring will go to this destination again:");
    expect(text).toContain(DRAFT);
    expect(text).toContain(
      `It goes to ${LINK.destination} now. That destination stays in the history, so you can restore it later.`,
    );
    // A link without a group: no line about other links.
    expect(text).not.toContain("shares its destination");
    expect(patches(calls)).toHaveLength(0);

    const before = statsCalls(calls).length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.path).toBe("/domains/1/links/7");
    expect(patches(calls)[0]?.body).toEqual({ destination: DRAFT });
    expect(await screen.findByText(`Restored the destination ${DRAFT}.`)).toBeTruthy();
    await waitFor(() => expect(statsCalls(calls).length).toBe(before + 1));

    // The report of now: the old destination is current, and the destination of before has
    // the button. The button that was selected is gone, so the focus is on the heading.
    const heading = screen.getByRole("heading", { name: "Destination history" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    const items = within(await historyCard()).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain(DRAFT);
    expect(items[0]?.textContent).toContain("Current");
    expect(within(items[1] as HTMLElement).getByRole("button").textContent).toContain(
      LINK.destination,
    );
    expect(within(items[2] as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("sends nothing after Cancel", async () => {
    const { calls } = mockApi(restoreRoutes({}));
    render(<App />);
    fireEvent.click(restoreButton(await historyCard()));
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Restore this destination?" })).toBeNull(),
    );
    expect(patches(calls)).toHaveLength(0);
  });

  it("names the links of a group that move with the link", async () => {
    mockApi(restoreRoutes({ group: GROUP }));
    render(<App />);
    fireEvent.click(restoreButton(await historyCard()));
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    expect(dialog.textContent?.replace(/\s+/g, " ")).toContain(
      "This link shares its destination with 2 other links. All 3 links will go to the restored destination.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText(`Restored the destination ${DRAFT} for 3 links.`)).toBeTruthy();
    cleanup();
    clearReportCache();

    mockApi(restoreRoutes({ group: { ...GROUP, links: GROUP.links.slice(0, 2) } }));
    render(<App />);
    fireEvent.click(restoreButton(await historyCard()));
    const two = await screen.findByRole("dialog", { name: "Restore this destination?" });
    expect(two.textContent?.replace(/\s+/g, " ")).toContain(
      "This link shares its destination with 1 other link. Both links will go to the restored destination.",
    );
  });

  it("shows a refusal of the server as it is, and keeps the report", async () => {
    // The text of `unsafeMessage()` (src/safety/service.ts).
    const message =
      "This destination may be unsafe (suspected malware). Advisory provided by Google.";
    const { calls } = mockApi(
      restoreRoutes({
        restore: () => ({
          status: 422,
          body: { error: { code: "unsafe_destination", message, field: "destination" } },
        }),
      }),
    );
    render(<App />);
    const card = await historyCard();
    const before = statsCalls(calls).length;
    fireEvent.click(restoreButton(card));
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    const shown = await screen.findByText(`The destination was not restored. ${message}`);
    // The error region: announced at once, and it stays until "Close".
    expect(shown.closest('[aria-live="assertive"]')).toBeTruthy();
    expect(statsCalls(calls).length).toBe(before);
    expect(restoreButton(card)).toBeTruthy();
    expect(within(card).getAllByRole("listitem")[0]?.textContent).toContain(LINK.destination);
  });

  it("starts no second restore while one is sent", async () => {
    let answer: (value: { body: unknown }) => void = () => {};
    // The PATCH waits until the test answers it.
    const { calls } = mockApi({
      ...restoreRoutes({ history: [OLD, { ...OLD, destination: "https://example.com/older" }] }),
      "PATCH /domains/1/links/7": () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    render(<App />);
    const card = await historyCard();
    fireEvent.click(within(card).getAllByRole("button")[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    // Both buttons say that they are off, and a click opens no dialog.
    const buttons = within(card).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    fireEvent.click(buttons[1] as HTMLElement);
    expect(screen.queryByRole("dialog", { name: "Restore this destination?" })).toBeNull();
    answer({ body: { link: { ...LINK, destination: DRAFT } } });
    expect(await screen.findByText(`Restored the destination ${DRAFT}.`)).toBeTruthy();
    expect(patches(calls)).toHaveLength(1);
  });

  it("says that the rules and variants of a link with targeting do not change", async () => {
    const targeting = {
      rules: [{ id: "r7kq", countries: ["DE"], devices: [], destination: "https://example.de" }],
      split: [],
    };
    mockApi({
      ...restoreRoutes({}),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({
          from: "2026-11-02",
          to: "2026-12-01",
          days: 30,
          link: { ...LINK, targeting },
        }),
      }),
    });
    render(<App />);
    fireEvent.click(restoreButton(await historyCard()));
    const dialog = await screen.findByRole("dialog", { name: "Restore this destination?" });
    expect(dialog.textContent?.replace(/\s+/g, " ")).toContain(
      "The targeting rules and A/B variants of this link do not change.",
    );
  });
});

describe("link analytics: destination checks (Task 10)", () => {
  const AT = "2026-12-01T06:47:00.000Z";
  const KEY_ME = { ...ME, linkHealth: true, safeBrowsing: true };
  const CHECKED = {
    ...LINK,
    health: { status: "broken", code: 404, hops: 1, reason: null, checked_at: AT },
    safety: {
      status: "flagged",
      threat: "UNWANTED_SOFTWARE",
      checked_at: AT,
      // Google's answer is still valid: the advisory may be shown.
      valid_until: "2099-01-01T00:00:00.000Z",
    },
  };
  const withLink = (me: unknown, link: unknown, extra = {}) => ({
    "GET /me": () => ({ body: me }),
    "GET /domains/1/links/7/stats": () => ({
      body: dayReport({ link, from: "2026-11-02", to: "2026-12-01", days: 30 }),
    }),
    ...extra,
  });

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the health and Safe Browsing lines, the red warning, and queues a check", async () => {
    const { calls } = mockApi(
      withLink(KEY_ME, CHECKED, {
        "POST /domains/1/links/7/check": () => ({
          body: { queued: true, health: true, safety: true },
        }),
      }),
    );
    render(<App />);
    const card = await screen.findByRole("region", { name: "Destination checks" });
    expect([...card.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Broken: 404 Not Found",
      "Safe Browsing: may be unsafe (suspected unwanted software)",
    ]);
    expect(within(card).getByText(/Link health checked Dec 1, 06:47 UTC\./)).toBeTruthy();
    // The red warning, with Google's line and the page on the threat.
    expect(screen.getByText("This link may be unsafe.")).toBeTruthy();
    expect(screen.getByText(/Visitors see a warning page before the destination/)).toBeTruthy();
    expect(
      screen.getByText(/Google allows the warning only for a time after each check/),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Learn more about unwanted software" }).getAttribute("href"),
    ).toBe("https://www.google.com/about/company/unwanted-software-policy.html");
    expect(screen.getByRole("link", { name: "Advisory provided by Google" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Check on the next run" }));
    const status = card.querySelector('[role="status"]') as HTMLElement;
    await waitFor(() => expect(status.textContent).toBe("Queued for the next run (06:47 UTC)."));
    const sent = calls.filter((c) => c.path === "/domains/1/links/7/check");
    expect(sent).toHaveLength(1);
    // The destination that the page shows goes with the request (review R2).
    expect(sent[0]?.body).toEqual({
      destination: (CHECKED as { destination: string }).destination,
    });
  });

  it("shows only the date of the last check once Google's answer is no longer valid, with no word of Google (follow-up 1)", async () => {
    for (const validUntil of ["2026-12-01T07:00:00.000Z", null]) {
      mockApi(
        withLink(KEY_ME, {
          ...CHECKED,
          safety: { ...CHECKED.safety, valid_until: validUntil },
        }),
      );
      render(<App />);
      const card = await screen.findByRole("region", { name: "Destination checks" });
      expect([...card.querySelectorAll("li")].map((li) => li.textContent)).toContain(
        "Safe Browsing: flagged at the last check, a new check is due",
      );
      const note = screen.getByText("Flagged at the last check on Dec 1, 06:47 UTC.");
      expect(note.closest(".note")?.className).toBe("note warn stack-sm");
      expect(note.closest(".note")?.textContent).toContain(
        "A new check is due. The next checks run (06:47 UTC) checks the link again.",
      );
      // Nothing of Google's advisory: no threat type, no "may be unsafe", no line, no link.
      expect(screen.queryByText("This link may be unsafe.")).toBeNull();
      expect(screen.queryByRole("link", { name: "Advisory provided by Google" })).toBeNull();
      expect(screen.queryByRole("link", { name: /Learn more about/ })).toBeNull();
      expect(document.body.textContent).not.toMatch(/unwanted software|suspected|may be unsafe/i);
      cleanup();
    }
  });

  it("shows a viewer the results and the warning, without the button", async () => {
    mockApi(withLink({ ...memberMe({ 1: "viewer" }), safeBrowsing: true }, CHECKED));
    render(<App />);
    const card = await screen.findByRole("region", { name: "Destination checks" });
    expect(within(card).queryByRole("button")).toBeNull();
    expect(screen.getByText("This link may be unsafe.")).toBeTruthy();
  });

  it("says why a queue failed, in the status region", async () => {
    mockApi(
      withLink(KEY_ME, CHECKED, {
        "POST /domains/1/links/7/check": () => ({
          status: 409,
          body: { error: { code: "health_off", message: "Link health is off on this install." } },
        }),
      }),
    );
    render(<App />);
    const card = await screen.findByRole("region", { name: "Destination checks" });
    fireEvent.click(within(card).getByRole("button", { name: "Check on the next run" }));
    const status = card.querySelector('[role="status"]') as HTMLElement;
    await waitFor(() =>
      expect(status.textContent).toBe("Not queued. Link health is off on this install."),
    );
  });

  it("has no checks card when both checks are off", async () => {
    mockApi(withLink({ ...ME, linkHealth: false, safeBrowsing: false }, { ...LINK }));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "links.example.com/spring" });
    expect(screen.queryByRole("region", { name: "Destination checks" })).toBeNull();
    expect(screen.queryByText("This link may be unsafe.")).toBeNull();
  });
});

describe("link analytics: Fathom (Task 12, Q118, Q120)", () => {
  const FATHOM = {
    event: "Newsletter signup",
    through: "2026-11-30",
    code: "ok",
    from: "2026-11-02",
    to: "2026-11-30",
    days: 29,
    clicks: 2914,
    visits: 1980,
    conversions: 64,
    campaign: "spring",
    source: null,
    group: false,
    by_source: [] as { source: string; visits: number; conversions: number }[],
  };

  function fathomRoutes(fathom: unknown, group: unknown = null) {
    return {
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/7/stats": () => ({
        body: dayReport({ from: "2026-11-02", to: "2026-12-01", days: 30, fathom, group }),
      }),
      "GET /domains/1/links/7/stats?range=24h": () => ({
        body: { ...hourReport(), fathom: null },
      }),
      "GET /domains/1/channels": () => ({ body: { channels: [] } }),
    };
  }

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    goTo("/admin/links/7/stats");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the funnel with its numbers as text, the two cards, the CSV, and Open in Fathom", async () => {
    mockApi(fathomRoutes(FATHOM));
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom funnel" });
    const steps = within(card).getAllByRole("listitem");
    expect(steps.map((s) => s.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Short-link clicks2,914Without bots, on the same days",
      "Fathom visits1,98068% of clicks",
      "Newsletter signup643.2% of visits",
    ]);
    // The bars repeat the numbers and are hidden from screen readers.
    for (const bar of card.querySelectorAll(".breakdown-track")) {
      expect(bar.getAttribute("aria-hidden")).toBe("true");
    }
    expect(within(card).getByText(/Matched by utm_campaign=spring, every source/)).toBeTruthy();
    expect(within(card).getByText(/Fathom numbers update daily at 06:47 UTC/)).toBeTruthy();
    expect(within(card).getByText(/Last day read: Nov 30, 2026/)).toBeTruthy();
    expect(within(card).getByText(/Estimated\./)).toBeTruthy();
    const open = within(card).getByRole("link", { name: "Open in Fathom" });
    expect(open.getAttribute("href")).toBe("https://app.usefathom.com/");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    const csv = within(card).getByRole("link", { name: "Export CSV of the Fathom numbers" });
    expect(csv.getAttribute("href")).toBe(
      "/admin/api/domains/1/links/7/stats.csv?report=fathom&from=2026-11-02&to=2026-12-01",
    );
    const cards = within(document.querySelector(".stat-cards") as HTMLElement);
    expect(cards.getByText("Fathom visits")).toBeTruthy();
    expect(cards.getByText("1,980")).toBeTruthy();
    expect(cards.getByText("68% of clicks, on 29 days with Fathom numbers")).toBeTruthy();
    expect(cards.getByText("Conversions")).toBeTruthy();
    expect(cards.getByText("Event: Newsletter signup")).toBeTruthy();
  });

  it("says how to get numbers for a link without a campaign, and has no card without a site", async () => {
    mockApi(
      fathomRoutes({
        ...FATHOM,
        campaign: null,
        from: null,
        to: null,
        days: 0,
        clicks: 0,
        visits: 0,
        conversions: 0,
      }),
    );
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom funnel" });
    expect(within(card).getByText(/has no/).textContent).toContain("utm_campaign");
    expect(within(card).queryByRole("listitem")).toBeNull();
    expect(screen.queryByText("Fathom visits")).toBeNull();
    cleanup();
    clearReportCache();
    vi.unstubAllGlobals();
    mockApi(fathomRoutes(null));
    render(<App />);
    await screen.findByRole("heading", { name: "Clicks per day" });
    expect(screen.queryByRole("region", { name: "Fathom funnel" })).toBeNull();
  });

  it("names the group in the funnel of a main link, and adds Conversions to the channel table", async () => {
    const group = {
      id: 77,
      total_clicks: 100,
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
          clicks: 10,
        },
        {
          id: 8,
          slug: "spring-bs",
          short_url: "https://links.example.com/spring-bs",
          channel: "bluesky",
          channel_name: "Bluesky",
          utm_source: "bluesky",
          utm_medium: "social",
          clicks: 90,
        },
      ],
    };
    mockApi(
      fathomRoutes(
        {
          ...FATHOM,
          group: true,
          by_source: [
            { source: "", visits: 5, conversions: 2 },
            { source: "(other)", visits: 9, conversions: 9 },
            { source: "bluesky", visits: 50, conversions: 22 },
          ],
        },
        group,
      ),
    );
    render(<App />);
    const funnel = await screen.findByRole("region", { name: "Fathom funnel" });
    expect(within(funnel).getByText("Short-link clicks of the group")).toBeTruthy();
    expect(within(funnel).getByText(/the clicks of the group/)).toBeTruthy();
    const card = screen.getByRole("region", { name: "Channel links" });
    expect(within(card).getByRole("columnheader", { name: "Conversions" })).toBeTruthy();
    const rows = within(card)
      .getAllByRole("row")
      .map((r) => Array.from(r.querySelectorAll("td.num")).map((c) => c.textContent));
    // Clicks, then conversions: the main link has the visits without a source.
    expect(rows[1]).toEqual(["10", "2"]);
    expect(rows[2]).toEqual(["90", "22"]);
    expect(rows[3]).toEqual(["100", "24"]);
    expect(within(card).getByText(/Sources that no link uses are not in the table/)).toBeTruthy();
  });

  it("has no Fathom numbers for the last 24 hours", async () => {
    mockApi(fathomRoutes(FATHOM));
    render(<App />);
    await screen.findByRole("region", { name: "Fathom funnel" });
    fireEvent.click(screen.getByRole("button", { name: "24 h" }));
    await screen.findByRole("heading", { name: "Clicks per hour" });
    expect(screen.queryByRole("region", { name: "Fathom funnel" })).toBeNull();
  });
});
