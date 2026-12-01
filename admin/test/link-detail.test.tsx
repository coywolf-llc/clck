import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { customRangeProblem, presetRange } from "../src/components/date-range";
import { goTo, ME, mockApi } from "./helpers";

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

  it("lists the destination history, with no restore", async () => {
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
    expect(within(card).queryByRole("button")).toBeNull();
    expect(within(card).queryByRole("link")).toBeNull();
  });

  it("shows the screen to a viewer, with no edit button", async () => {
    mockApi(routes({ ...ME, user: { ...ME.user, role: "viewer" } }));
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
