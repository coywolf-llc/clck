import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import type { LinkItem } from "../src/links";
import type { DomainStats, SeriesDay, UsageNotes } from "../src/reports";
import { checksProblems, jobProblems, previewFilter } from "../src/screens/Links";
import { resetSingleKeyShortcuts, setSingleKeyShortcuts } from "../src/shortcuts";
import { goTo, liveRegionText, ME, memberMe, mockApi } from "./helpers";

const LINK = {
  id: 7,
  slug: "spring",
  short_url: "https://links.example.com/spring",
  destination: "https://example.com/spring-sale",
  title: "Spring sale",
  status_code: 301,
  query_mode: "pass",
  utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
  tags: ["promo"],
  note: null,
  source: "admin",
  external_key: null,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
};

describe("links list", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSingleKeyShortcuts();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("searches the active domain", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    expect(calls.some((c) => c.path === "/domains/1/links?stats=1")).toBe(true);
    fireEvent.input(screen.getByLabelText("Search links"), { target: { value: "spr" } });
    await waitFor(() =>
      expect(calls.some((c) => c.path === "/domains/1/links?stats=1&q=spr")).toBe(true),
    );
  });

  it("says the outcome of a read in the status line, one time for each read", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: "c1" } }),
      "GET /domains/1/links?stats=1&q=spr": () => ({ body: { links: [LINK], nextCursor: null } }),
      "GET /domains/1/links?stats=1&q=zzz": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    await waitFor(() =>
      expect(liveRegionText()).toContain("1 link shown. More links are available."),
    );
    const search = screen.getByLabelText("Search links");
    // Each key waits: no request and no status text for "sp" and "spr" typed fast.
    fireEvent.input(search, { target: { value: "spx" } });
    fireEvent.input(search, { target: { value: "spr" } });
    expect(liveRegionText()).not.toContain("shown");
    await waitFor(() => expect(liveRegionText()).toContain("1 link shown."));
    expect(liveRegionText()).not.toContain("More links are available.");
    expect(calls.some((c) => c.path.endsWith("q=spx"))).toBe(false);
    fireEvent.input(search, { target: { value: "zzz" } });
    await waitFor(() => expect(liveRegionText()).toContain("No links match."));
    // The text is in a live region that was on the page before, not only in the card.
    const status = [...document.querySelectorAll('[role="status"]')].find((r) =>
      r.textContent?.includes("No links match."),
    );
    expect(status).toBeTruthy();
  });

  it("moves the focus to the search box with /, unless single-key shortcuts are off", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    const view = render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    const search = screen.getByLabelText("Search links");
    expect(document.getElementById("search-hint")?.textContent).toContain("Press / to search.");
    const first = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    document.body.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);
    view.unmount();

    setSingleKeyShortcuts(false);
    expect(localStorage.getItem("clck.singleKeyShortcuts")).toBe("off");
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.getElementById("search-hint")?.textContent).not.toContain("Press /");
    const second = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    document.body.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(screen.getByLabelText("Search links"));
  });

  it("asks before it deletes a link", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({
        body: { links: [LINK, { ...LINK, id: 8, slug: "summer" }], nextCursor: null },
      }),
      "DELETE /domains/1/links/7": () => ({ status: 204 }),
    });
    render(<App />);
    // A click focuses the button, as in a browser: the dialog gives the focus back to it.
    const button = await screen.findByRole("button", { name: "Delete /spring" });
    button.focus();
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "Delete /spring?" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete link" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/domains/1/links/7")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    // The row and its Delete button are gone: the focus goes to the links table, not to the
    // page.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("table").closest("section")),
    );
  });

  it("deletes a link at once, with one request, when the user turned the question off", async () => {
    let finish: () => void = () => {};
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: false } }),
      "GET /domains/1/links": () => ({
        body: { links: [LINK, { ...LINK, id: 8, slug: "summer" }], nextCursor: null },
      }),
      "DELETE /domains/1/links/7": () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: 204 });
        }),
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Delete /spring" });
    button.focus();
    fireEvent.click(button);
    // A second click while the delete is on its way sends no second request.
    fireEvent.click(button);
    expect(screen.queryByRole("heading", { name: "Delete /spring?" })).toBeNull();
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1));
    finish();
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "/summer" })).toBeTruthy();
    expect(await screen.findByText("Deleted /spring. Its slug stays taken.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("table").closest("section")),
    );
  });

  it("keeps the focus where the user moved while a delete with no question runs", async () => {
    let finish: () => void = () => {};
    mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: false } }),
      "GET /domains/1/links": () => ({
        body: { links: [LINK, { ...LINK, id: 8, slug: "summer" }], nextCursor: null },
      }),
      "DELETE /domains/1/links/7": () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: 204 });
        }),
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Delete /spring" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    const search = screen.getByLabelText("Search links");
    search.focus();
    finish();
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(document.activeElement).toBe(search);
  });

  it("asks first for one link and for selected links when the question is on", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: true } }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
    expect(await screen.findByRole("heading", { name: "Delete /spring?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select /spring" }));
    const bar = screen.getByRole("group", { name: "Selected links" });
    fireEvent.click(within(bar).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("heading", { name: "Delete 1 link?" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE" || c.method === "POST")).toBe(false);
  });

  it("deletes a main link and its channel links at once when the question is off", async () => {
    const main = { ...LINK, group_id: 40, channel_links: 1 };
    const channel = { ...LINK, id: 9, slug: "spring-bs", group_id: 40, channel: "bluesky" };
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: false } }),
      "GET /domains/1/links": () => ({ body: { links: [main, channel], nextCursor: null } }),
      "DELETE /domains/1/links/7": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
    expect(screen.queryByRole("heading", { name: "Delete /spring?" })).toBeNull();
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring-bs" })).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/domains/1/links/7",
    ]);
    expect(
      await screen.findByText("Deleted /spring and its 1 channel link. Their slugs stay taken."),
    ).toBeTruthy();
  });

  it("keeps the row and lets the user try again when a delete with no question fails", async () => {
    let fail = true;
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: false } }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "DELETE /domains/1/links/7": () =>
        fail
          ? { status: 503, body: { error: { code: "try_again", message: "Try again." } } }
          : { status: 204 },
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Delete /spring" });
    fireEvent.click(button);
    expect(await screen.findByText("Try again.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "/spring" })).toBeTruthy();
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fail = false;
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  it("keeps an error message until it is closed, and a plain message for a few seconds", async () => {
    let fail = true;
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "DELETE /domains/1/links/7": () =>
        fail
          ? {
              status: 500,
              body: { error: { code: "server", message: "The link was not deleted." } },
            }
          : { status: 204 },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      render(<App />);
      const remove = async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
        fireEvent.click(await screen.findByRole("button", { name: "Delete link" }));
      };
      await remove();
      const region = document.querySelector(".toast-error [aria-live]") as HTMLElement;
      expect(region.getAttribute("aria-live")).toBe("assertive");
      await waitFor(() => expect(region.textContent).toBe("The link was not deleted."));
      const box = region.closest(".toast-error") as HTMLElement;
      expect(box.classList.contains("visually-hidden")).toBe(false);
      // Not in the status region too, and "Close" is not a part of what is announced.
      expect(document.querySelector('[role="status"].toast')?.textContent).toBe("");
      expect(region.querySelector("button")).toBeNull();
      vi.advanceTimersByTime(10_000);
      await new Promise((resolve) => queueMicrotask(() => resolve(null)));
      expect(region.textContent).toBe("The link was not deleted.");
      expect(screen.getByRole("button", { name: "Close the error message" })).toBeTruthy();

      // While a modal dialog is open the page is inert: the message is hidden, and comes back.
      fireEvent.click(screen.getByRole("button", { name: "Delete /spring" }));
      await waitFor(() => expect(box.classList.contains("visually-hidden")).toBe(true));
      expect(screen.queryByRole("button", { name: "Close the error message" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const again = await screen.findByRole("button", { name: "Close the error message" });
      // The same message is back in its region, in view, with one "Close" on the page.
      expect(region.textContent).toBe("The link was not deleted.");
      expect(box.classList.contains("visually-hidden")).toBe(false);
      expect(again.isConnected).toBe(true);
      expect(box.contains(again)).toBe(true);
      expect(screen.getAllByRole("button", { name: "Close the error message" })).toEqual([again]);

      // "Close" takes it away, and the focus goes back to where it was.
      const search = screen.getByLabelText("Search links");
      search.focus();
      again.focus();
      fireEvent.click(again);
      await waitFor(() => expect(region.textContent).toBe(""));
      expect(screen.queryByRole("button", { name: "Close the error message" })).toBeNull();
      expect(document.activeElement).toBe(search);

      // A plain message goes away by itself.
      fail = false;
      await remove();
      const status = document.querySelector('[role="status"].toast') as HTMLElement;
      await waitFor(() =>
        expect(status.textContent).toBe("Deleted /spring. Its slug stays taken."),
      );
      vi.advanceTimersByTime(10_000);
      await waitFor(() => expect(status.textContent).toBe(""));
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no change controls and no totals in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /links?scope=all": () => ({
        body: { links: [{ ...LINK, domain: "links.example.com" }], nextCursor: null },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New link" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Edit/ })).toBeNull();
    expect(screen.getByText(/This view shows links of every domain/)).toBeTruthy();
    expect(screen.queryByRole("definition")).toBeNull();
    expect(screen.queryByText(/Unique visitors/)).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Clicks, all time" })).toBeNull();
    expect(screen.queryByLabelText("Sort")).toBeNull();
    expect(calls.some((c) => c.path.includes("stats"))).toBe(false);
  });

  it("shows the totals cards with the numbers of the API", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    expect(await screen.findByText("Clicks, 30 days")).toBeTruthy();
    expect(screen.getByText("1,250")).toBeTruthy();
    expect(screen.getByText("+25% vs previous 30 days")).toBeTruthy();
    expect(screen.getByText("Unique visitors")).toBeTruthy();
    expect(screen.getByText("980")).toBeTruthy();
    expect(screen.getByText("Bot clicks filtered")).toBeTruthy();
    expect(screen.getByText("117")).toBeTruthy();
    // No imported clicks: no card for them.
    expect(screen.queryByText(/Imported clicks/)).toBeNull();
    expect(
      screen.getByText(/Days are in UTC\. Totals for past days update each day at 06:17 UTC\./),
    ).toBeTruthy();
    expect(screen.getByText(/only on the primary domain/)).toBeTruthy();
  });

  it("opens the report view of the domain with Export PDF, for the days of the totals", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    const pdf = await screen.findByRole("link", {
      name: "Export PDF of the totals of the last 30 days",
    });
    expect(pdf.getAttribute("href")).toBe("/admin/report?from=2026-11-02&to=2026-12-01");
  });

  it("shows the clicks and a labeled 14-day sparkline for each link", async () => {
    const days = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 46];
    const second = {
      ...LINK,
      id: 8,
      slug: "summer",
      stats: { all_time: 0, last_14_days: new Array(14).fill(0) },
    };
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({
        body: {
          links: [{ ...LINK, stats: { all_time: 2914, last_14_days: days } }, second],
          nextCursor: null,
          statsRange: { from: "2026-11-18", to: "2026-12-01" },
        },
      }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    expect(
      await screen.findByRole("img", { name: "Clicks in the last 14 days: 124" }),
    ).toBeTruthy();
    expect(screen.getByRole("img", { name: "Clicks in the last 14 days: 0" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Clicks, all time" })).toBeTruthy();
    expect(screen.getByText("2,914")).toBeTruthy();
    for (const svg of document.querySelectorAll("svg.sparkline")) {
      expect(svg.getAttribute("aria-label")).toMatch(/^Clicks in the last 14 days: /);
      expect(svg.querySelectorAll("rect")).toHaveLength(14);
    }
  });

  it("sorts by all-time clicks", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "clicks" } });
    await waitFor(() =>
      expect(calls.some((c) => c.path === "/domains/1/links?stats=1&sort=clicks")).toBe(true),
    );
  });

  it("keeps a report in memory for 60 seconds", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/2/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
      "GET /domains/2/stats": () => ({ body: domainStats() }),
    });
    const count = (path: string) => calls.filter((c) => c.path === path).length;
    render(<App />);
    await screen.findByText("1,250");
    await waitFor(() => expect(count("/domains/1/links?stats=1")).toBe(1));
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "2" } });
    await waitFor(() => expect(count("/domains/2/links?stats=1")).toBe(1));
    expect(count("/domains/2/stats")).toBe(1);
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "1" } });
    await waitFor(() =>
      expect(calls.filter((c) => c.path === "/domains/1/links?stats=1")).toHaveLength(2),
    );
    expect(calls.filter((c) => c.path === "/domains/1/stats")).toHaveLength(1);
  });

  it("shows the owner the notes for stopped clicks, storage, and the daily job", async () => {
    const usage: UsageNotes = {
      clicks_stopped: true,
      storage_warning: { at: "2026-11-30T06:17:00.000Z", size_bytes: 412_000_000, guard_mb: 400 },
      cron_status: {
        started_at: "2026-11-27T06:17:00.000Z",
        ended_at: "2026-11-27T06:17:05.000Z",
        last_ok_at: "2026-11-20T06:17:05.000Z",
        lag_days: 3,
        steps: { salts: "ok", rollup: "budget", prune: "ok", storage: "ok", housekeeping: "ok" },
      },
      rollup_day: "2026-11-25",
    };
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: { ...domainStats(), usage } }),
    });
    render(<App />);
    expect(await screen.findByText("Clicks are not recorded today.")).toBeTruthy();
    expect(screen.getByText(/The database is 412 MB\. The storage guard is 400 MB\./)).toBeTruthy();
    expect(screen.getByText("The daily job needs your attention.")).toBeTruthy();
    expect(screen.getByText(/It is 3 days behind/)).toBeTruthy();
    expect(screen.getByText(/these steps did not end with ok: rollup: budget\./)).toBeTruthy();
    expect(screen.getByText(/"The daily job" in docs\/setup\.md/)).toBeTruthy();
  });

  it("shows no notes when the API sends none", async () => {
    mockApi({
      "GET /me": () => ({ body: memberMe({ 1: "editor", 2: "editor" }) }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    await screen.findByText("1,250");
    expect(screen.queryByText(/not recorded today/)).toBeNull();
    expect(screen.queryByText(/daily job needs/)).toBeNull();
  });
});

function series(from: string, values: number[]): SeriesDay[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  return values.map((clicks, i) => ({
    date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    clicks,
    estimated_uniques: clicks,
    bots: 0,
    imported: 0,
    imported_bots: 0,
  }));
}

function domainStats(): DomainStats {
  const totals = { clicks: 1250, estimated_uniques: 980, bots: 117, imported: 0, imported_bots: 0 };
  return {
    from: "2026-11-02",
    to: "2026-12-01",
    days: 30,
    bots_included: false,
    totals,
    series: series("2026-11-02", new Array(30).fill(0)),
    previous: {
      from: "2026-10-03",
      to: "2026-11-01",
      days: 30,
      totals: { ...totals, clicks: 1000 },
      series: series("2026-10-03", new Array(30).fill(0)),
    },
    today: "2026-12-01",
  };
}

describe("daily job warning", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ok = {
    started_at: "2026-12-01T06:17:00.000Z",
    ended_at: "2026-12-01T06:17:04.000Z",
    last_ok_at: "2026-12-01T06:17:04.000Z",
    lag_days: 0,
    steps: {
      salts: "ok",
      rollup: "ok",
      prune: "ok",
      storage: "ok",
      webhooks: "ok",
      housekeeping: "ok",
    } as const,
  };
  const usage = (cron: UsageNotes["cron_status"]): UsageNotes => ({
    clicks_stopped: false,
    storage_warning: null,
    cron_status: cron,
    rollup_day: null,
  });
  const quiet = series("2026-11-02", new Array(30).fill(0));

  it("is quiet after a good run", () => {
    expect(jobProblems(usage(ok), now, "2026-12-01", quiet)).toEqual([]);
    expect(jobProblems(usage({ ...ok, lag_days: 1 }), now, "2026-12-01", quiet)).toEqual([]);
  });

  it("warns 36 hours after the last good run", () => {
    const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
    expect(jobProblems(usage({ ...ok, last_ok_at: at(35) }), now, "2026-12-01", quiet)).toEqual([]);
    expect(jobProblems(usage({ ...ok, last_ok_at: at(37) }), now, "2026-12-01", quiet)[0]).toMatch(
      /^Its last run in which every step ended well was /,
    );
  });

  it("warns when a domain is more than one day behind, or a step failed", () => {
    expect(jobProblems(usage({ ...ok, lag_days: 2 }), now, "2026-12-01", quiet)).toEqual([
      "It is 2 days behind with the daily totals.",
    ]);
    const failed = jobProblems(
      usage({ ...ok, steps: { ...ok.steps, prune: "d1_error" } }),
      now,
      "2026-12-01",
      quiet,
    );
    expect(failed[0]).toMatch(/prune: d1_error\.$/);
  });

  it("names webhook events that wait, that failed for good, and days at the threshold limit", () => {
    const late = jobProblems(
      usage({
        ...ok,
        steps: { ...ok.steps, webhooks: "late" },
        webhooks_due: 20,
        webhooks_failed: 1,
        thresholds_capped: 2,
      }),
      now,
      "2026-12-01",
      quiet,
    );
    expect(late).toEqual([
      expect.stringMatching(/webhooks: late\.$/),
      "After its last run, 20 webhook events still waited to be sent.",
      "In its last run, 1 webhook event failed for good. It is not sent again.",
      "In its last run, 2 days of a domain reached the limit of 100 click-threshold events. No more events were made for those days.",
    ]);
    // Zero, or a status from before Phase 3, adds nothing.
    expect(
      jobProblems(
        usage({ ...ok, webhooks_due: 0, webhooks_failed: 0, thresholds_capped: 0 }),
        now,
        "2026-12-01",
        quiet,
      ),
    ).toEqual([]);
  });

  it("warns when the job never ran but clicks of earlier days wait", () => {
    expect(jobProblems(usage(null), now, "2026-12-01", quiet)).toEqual([]);
    // Clicks of today and yesterday: the job has not had its chance yet.
    const recent = series("2026-11-02", [...new Array(28).fill(0), 4, 5]);
    expect(jobProblems(usage(null), now, "2026-12-01", recent)).toEqual([]);
    const old = series("2026-11-02", [...new Array(27).fill(0), 3, 4, 5]);
    expect(jobProblems(usage(null), now, "2026-12-01", old)).toEqual([
      "It has not run yet. It runs each day at 06:17 UTC.",
    ]);
  });
});

/** A fetch mock whose answers wait until the test releases them, by path. */
function deferredApi(routes: Record<string, unknown>) {
  const waiting = new Map<string, (() => void)[]>();
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), "https://links.example.com");
      const path = url.pathname.replace(/^\/admin\/api/, "") + url.search;
      calls.push(path);
      if (path in routes && path !== "/me") {
        await new Promise<void>((resolve, reject) => {
          waiting.set(path, [...(waiting.get(path) ?? []), resolve]);
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      return new Response(JSON.stringify(routes[path] ?? {}), {
        status: path in routes ? 200 : 404,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return {
    calls,
    count: (path: string) => calls.filter((c) => c === path).length,
    release: (path: string) => {
      for (const resolve of waiting.get(path) ?? []) resolve();
      waiting.delete(path);
    },
  };
}

describe("links list: Show more links", () => {
  const second = { ...LINK, id: 8, slug: "summer", short_url: "https://links.example.com/summer" };
  const other = { ...LINK, id: 9, slug: "winter", short_url: "https://two.example.net/winter" };
  const routes = {
    "/me": ME,
    "/domains/1/links?stats=1": { links: [LINK], nextCursor: "c1" },
    "/domains/1/links?stats=1&cursor=c1": { links: [second], nextCursor: null },
    "/domains/2/links?stats=1": { links: [other], nextCursor: null },
  };

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("loads a page one time for a double click, and turns the button off while it loads", async () => {
    const api = deferredApi(routes);
    render(<App />);
    await waitFor(() => expect(api.count("/domains/1/links?stats=1")).toBe(1));
    api.release("/domains/1/links?stats=1");
    const more = await screen.findByRole("button", { name: "Show more links" });
    fireEvent.click(more);
    const busy = await screen.findByRole("button", { name: "Loading more links…" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(busy);
    fireEvent.click(busy);
    expect(api.count("/domains/1/links?stats=1&cursor=c1")).toBe(1);
    api.release("/domains/1/links?stats=1&cursor=c1");
    expect(await screen.findByRole("link", { name: "/summer" })).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "/summer" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /more links/ })).toBeNull();
    // The button is gone: the focus is on the first new row, and the status line says so.
    await waitFor(() => expect(document.activeElement?.id).toBe("link-slug-8"));
    expect(document.activeElement?.textContent).toBe("/summer");
    await waitFor(() => expect(liveRegionText()).toContain("1 more link shown."));
  });

  it("says each page of Show more links, also when two pages have the same text", async () => {
    const row = (id: number, slug: string) => ({
      ...LINK,
      id,
      slug,
      short_url: `https://links.example.com/${slug}`,
    });
    // Three pages with more links after each: the second and the third give the same text.
    const api = deferredApi({
      "/me": ME,
      "/domains/1/links?stats=1": { links: [row(1, "a1"), row(2, "a2")], nextCursor: "c1" },
      "/domains/1/links?stats=1&cursor=c1": {
        links: [row(3, "b1"), row(4, "b2")],
        nextCursor: "c2",
      },
      "/domains/1/links?stats=1&cursor=c2": {
        links: [row(5, "c1"), row(6, "c2")],
        nextCursor: "c3",
      },
    });
    const TEXT = "2 more links shown. More links are available.";
    render(<App />);
    await waitFor(() => expect(api.count("/domains/1/links?stats=1")).toBe(1));
    api.release("/domains/1/links?stats=1");
    // Every text that the status region of the list gets, in order.
    const region = await waitFor(() => {
      const found = [...document.querySelectorAll('[role="status"]')].find((r) =>
        r.textContent?.includes("2 links shown."),
      );
      if (!found) throw new Error("no status region yet");
      return found;
    });
    const texts: string[] = [];
    const observer = new MutationObserver(() => texts.push(region.textContent ?? ""));
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    try {
      fireEvent.click(await screen.findByRole("button", { name: "Show more links" }));
      await waitFor(() => expect(api.count("/domains/1/links?stats=1&cursor=c1")).toBe(1));
      api.release("/domains/1/links?stats=1&cursor=c1");
      await screen.findByRole("link", { name: "/b1" });
      await waitFor(() => expect(region.textContent).toBe(TEXT));

      // The second page: the region is empty while the request runs, so the same text is a
      // change when it comes, and a screen reader says it again.
      fireEvent.click(await screen.findByRole("button", { name: "Show more links" }));
      await waitFor(() => expect(api.count("/domains/1/links?stats=1&cursor=c2")).toBe(1));
      await waitFor(() => expect(region.textContent).toBe(""));
      expect(liveRegionText()).not.toContain("more links shown");
      api.release("/domains/1/links?stats=1&cursor=c2");
      await screen.findByRole("link", { name: "/c1" });
      await waitFor(() => expect(region.textContent).toBe(TEXT));
      expect(texts.filter((t) => t === TEXT || t === "").slice(-3)).toEqual([TEXT, "", TEXT]);
    } finally {
      observer.disconnect();
    }
  });

  it("does not add a late page of the old domain after the domain changed", async () => {
    const api = deferredApi(routes);
    render(<App />);
    await waitFor(() => expect(api.count("/domains/1/links?stats=1")).toBe(1));
    api.release("/domains/1/links?stats=1");
    fireEvent.click(await screen.findByRole("button", { name: "Show more links" }));
    await waitFor(() => expect(api.count("/domains/1/links?stats=1&cursor=c1")).toBe(1));
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "2" } });
    await waitFor(() => expect(api.count("/domains/2/links?stats=1")).toBe(1));
    api.release("/domains/2/links?stats=1");
    expect(await screen.findByRole("link", { name: "/winter" })).toBeTruthy();
    // The page of domain 1 arrives now. It must not be shown.
    api.release("/domains/1/links?stats=1&cursor=c1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("link", { name: "/summer" })).toBeNull();
    expect(screen.queryByRole("link", { name: "/spring" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "/winter" })).toHaveLength(1);
  });
});

describe("new link", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links/new");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows Available, Taken, or Reserved for the slug", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/slug-check?slug=free": () => ({ body: { available: true, slug: "free" } }),
      "GET /domains/1/slug-check?slug=spring": () => ({
        body: { available: false, reason: "taken", message: "This slug is taken." },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Custom"));
    const slug = await screen.findByLabelText("Custom slug");
    fireEvent.input(slug, { target: { value: "free" } });
    expect(await screen.findByText("Available")).toBeTruthy();
    fireEvent.input(slug, { target: { value: "spring" } });
    expect(await screen.findByText("This slug is taken.")).toBeTruthy();
    for (const reserved of ["admin", "Admin"]) {
      fireEvent.input(slug, { target: { value: reserved } });
      expect(await screen.findByText("This is a reserved path.")).toBeTruthy();
    }
  });

  it("tells the user that UTM values are made lowercase", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/utm-values?field=source": () => ({ body: { values: ["newsletter"] } }),
      "POST /domains/1/links": () => ({ status: 201, body: { link: LINK } }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Long URL"), {
      target: { value: "https://example.com/a" },
    });
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.input(await screen.findByLabelText("utm_source"), { target: { value: "Bluesky" } });
    expect(
      await screen.findByText("utm_source “Bluesky” will be saved as “bluesky”."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST" && c.path === "/domains/1/links");
      expect((post?.body as { utm: { source: string } } | undefined)?.utm.source).toBe("bluesky");
    });
  });

  it("needs a destination", async () => {
    const { calls } = mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Create link" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not show Available from a late answer for an older slug", async () => {
    const api = deferredApi({
      "/me": ME,
      "/domains/1/slug-check?slug=free": { available: true, slug: "free" },
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Custom"));
    const slug = await screen.findByLabelText("Custom slug");
    fireEvent.input(slug, { target: { value: "free" } });
    await waitFor(() => expect(api.count("/domains/1/slug-check?slug=free")).toBe(1));
    // The slug is not valid now. The answer for "free" arrives after this.
    fireEvent.input(slug, { target: { value: "free/" } });
    const status = document.getElementById("slug-status") as HTMLElement;
    await waitFor(() => expect(status.querySelector(".status-bad")).toBeTruthy());
    api.release("/domains/1/slug-check?slug=free");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Available")).toBeNull();
    expect(status.querySelector(".status-bad")).toBeTruthy();
  });
});

describe("edit link", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links/7");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("removes every UTM value when the UTM mode is None", async () => {
    const withUtm = {
      ...LINK,
      utm: { ...LINK.utm, source: "news", campaign: "spring", extra: { promo: "x" } },
    };
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/7": () => ({ body: { link: withUtm } }),
      "GET /domains/1/utm-values": () => ({ body: { values: [] } }),
      "PATCH /domains/1/links/7": () => ({ body: { link: LINK } }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    expect(((await screen.findByLabelText("utm_source")) as HTMLInputElement).value).toBe("news");
    fireEvent.click(screen.getByLabelText("None"));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toMatchObject({
        utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
      });
      expect(patch?.body).not.toHaveProperty("slug");
      expect(patch?.body).not.toHaveProperty("external_key");
    });
  });
});

describe("skip link", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("has its own class, so that it shows when it has focus", async () => {
    goTo("/admin/links");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    const skip = await screen.findByRole("link", { name: "Skip to main content" });
    expect(skip.className).toBe("skip-link");
    expect(skip.getAttribute("href")).toBe("#page-title");
  });
});

describe("links list: channel links (Q92)", () => {
  const MAIN = { ...LINK, group_id: 77, channel: null, channel_links: 4 };
  const CHANNEL = {
    ...LINK,
    id: 8,
    slug: "spring-bs",
    short_url: "https://links.example.com/spring-bs",
    group_id: 77,
    channel: "bluesky",
    channel_links: 0,
  };

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("folds channel links under their main link, with a link to its analytics", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [MAIN], nextCursor: null } }),
    });
    render(<App />);
    const fold = await screen.findByRole("link", { name: "4 channel links of /spring" });
    expect(fold.getAttribute("href")).toBe("/admin/links/7/stats");
  });

  it("shows only channel links with the filter", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [MAIN], nextCursor: null } }),
      "GET /domains/1/links?stats=1&channels=only": () => ({
        body: { links: [CHANNEL], nextCursor: null },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    fireEvent.change(screen.getByLabelText("Channel links"), { target: { value: "only" } });
    expect(await screen.findByRole("link", { name: "/spring-bs" })).toBeTruthy();
    expect(screen.getByText("Channel link: bluesky")).toBeTruthy();
    expect(calls.some((c) => c.path === "/domains/1/links?stats=1&channels=only")).toBe(true);
  });

  it("says that deleting a main link deletes its channel links too (Q98)", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [MAIN], nextCursor: null } }),
      "DELETE /domains/1/links/7": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
    expect(await screen.findByText("This also deletes 4 channel links.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete link" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    expect(
      await screen.findByText("Deleted /spring and its 4 channel links. Their slugs stay taken."),
    ).toBeTruthy();
  });
});

describe("links list: link rules (Task 6)", () => {
  const RULES = {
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
  const ROWS = [
    { ...LINK, ...RULES, id: 1, slug: "nl-dec", expires_at: "2027-01-31T23:59:00.000Z" },
    { ...LINK, ...RULES, id: 2, slug: "talk", has_password: true },
    { ...LINK, ...RULES, id: 3, slug: "gh", path_passthrough: true, preview: true },
    {
      ...LINK,
      ...RULES,
      id: 4,
      slug: "old",
      expires_at: "2026-01-31T23:59:00.000Z",
      active: false,
      inactive_reason: "expired",
    },
    { ...LINK, ...RULES, id: 5, slug: "limited", max_clicks: 100, counted_clicks: 37 },
    {
      ...LINK,
      ...RULES,
      id: 6,
      slug: "used",
      max_clicks: 100,
      counted_clicks: 100,
      active: false,
      inactive_reason: "limit_reached",
    },
    {
      ...LINK,
      ...RULES,
      id: 9,
      slug: "ab",
      targeting: {
        rules: [
          { id: "de", countries: ["DE"], devices: [], destination: "https://example.com/de" },
        ],
        split: [
          { id: "a", weight: 50, destination: null },
          { id: "b", weight: 50, destination: "https://example.com/b" },
        ],
      },
    },
  ];

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** The notes of the row of a slug, in order, with "!" for a note that says a link stopped. */
  function notesOf(slug: string): string[] {
    const row = screen.getByRole("link", { name: `/${slug}` }).closest("tr") as HTMLElement;
    return (
      [...row.querySelectorAll(".tags .badge")]
        // The notes are in the cell of the short link (the check box cell comes first).
        .filter((b) => (b.closest("td") as HTMLElement).querySelector("a.slug") !== null)
        .map((b) => `${b.classList.contains("warn") ? "!" : ""}${b.textContent}`)
    );
  }

  it("shows the notes of the rules in each row, in words", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [...ROWS, LINK], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/nl-dec" });
    expect(notesOf("nl-dec")).toEqual(["Expires Jan 31, 2027"]);
    expect(notesOf("talk")).toEqual(["Password protected"]);
    expect(notesOf("gh")).toEqual(["Preview page", "Path passthrough"]);
    expect(notesOf("old")).toEqual(["!Expired"]);
    expect(notesOf("limited")).toEqual(["37 of 100 clicks"]);
    expect(notesOf("used")).toEqual(["!Click limit reached"]);
    expect(notesOf("ab")).toEqual(["Targeting", "A/B test"]);
    // A link of an older answer without the fields has no note.
    expect(notesOf("spring")).toEqual([]);
  });

  it("filters by state", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: ROWS, nextCursor: null } }),
      "GET /domains/1/links?stats=1&state=expired": () => ({
        body: { links: [ROWS[3]], nextCursor: null },
      }),
      "GET /domains/1/links?stats=1&state=limit_reached": () => ({
        body: { links: [], nextCursor: null },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/nl-dec" });
    const select = screen.getByLabelText("State") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "All states",
      "Active",
      "Expired",
      "Click limit reached",
    ]);
    fireEvent.change(select, { target: { value: "expired" } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "/nl-dec" })).toBeNull());
    expect(await screen.findByRole("link", { name: "/old" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "limit_reached" } });
    // In the card, and in the status line for a screen reader.
    expect(await screen.findByText("No links match.", { selector: ".card p" })).toBeTruthy();
    expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&state=limit_reached");
  });

  it("has no state filter in All domains", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /links?scope=all": () => ({
        body: { links: [{ ...ROWS[1], domain: "links.example.com" }], nextCursor: null },
      }),
    });
    localStorage.setItem("clck.activeDomain", "all");
    render(<App />);
    expect(await screen.findByText("Password protected")).toBeTruthy();
    expect(screen.queryByLabelText("State")).toBeNull();
  });
});

describe("quick shorten (Q90)", () => {
  const MADE = {
    ...LINK,
    id: 30,
    slug: "abc234",
    short_url: "https://links.example.com/abc234",
    group_id: null,
    channel: null,
  };
  const TEMPLATES = {
    templates: [
      {
        id: 3,
        name: "Newsletter",
        utm: {
          source: "newsletter",
          medium: "email",
          campaign: null,
          term: null,
          content: null,
          extra: {},
        },
        channels: ["bluesky"],
        created_at: "2026-12-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    channels: [],
  };

  function routes(me: unknown = ME) {
    return {
      "GET /me": () => ({ body: me }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/utm-templates": () => ({ body: TEMPLATES }),
      "POST /domains/1/links": () => ({
        status: 201,
        body: {
          link: { ...MADE, created: true },
          links: [{ ...MADE, created: true }],
          skipped: [],
        },
      }),
    };
  }

  let clipboard: { writeText: ReturnType<typeof vi.fn>; write?: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
    clipboard = { writeText: vi.fn(async () => {}) };
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
    // The fallback path: a browser without ClipboardItem copies when the answer is there.
    vi.stubGlobal("ClipboardItem", undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("makes one link, copies its short URL, and says Copied in the status region", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    const form = await screen.findByRole("form", { name: "Quick shorten" });
    fireEvent.input(within(form).getByLabelText("Long URL"), {
      target: { value: "https://example.com/a-long-article" },
    });
    await within(form).findByRole("option", { name: "Newsletter" });
    fireEvent.change(within(form).getByLabelText("UTM template"), { target: { value: "3" } });
    const reads = calls.filter(
      (c) => c.method === "GET" && c.path.startsWith("/domains/1/links?"),
    ).length;
    fireEvent.click(within(form).getByRole("button", { name: "Shorten and copy" }));
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("https://links.example.com/abc234"),
    );
    const status = document.querySelector('[role="status"].toast') as HTMLElement;
    await waitFor(() => expect(status.textContent).toBe("Copied https://links.example.com/abc234"));
    // One link: the template's values, no channels, and a random slug.
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      destination: "https://example.com/a-long-article",
      template: 3,
    });
    // Only the admin API is called: the app does not fetch the page for its title.
    expect(calls.every((c) => !c.path.includes("example.com"))).toBe(true);
    // The list reads again, so the new link shows.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === "GET" && c.path.startsWith("/domains/1/links?")).length,
      ).toBe(reads + 1),
    );
    expect((within(form).getByLabelText("Long URL") as HTMLInputElement).value).toBe("");
  });

  it("starts the copy in the click with a ClipboardItem where the browser has one", async () => {
    const items: { data: Record<string, Promise<Blob>> }[] = [];
    vi.stubGlobal(
      "ClipboardItem",
      class {
        data: Record<string, Promise<Blob>>;
        constructor(data: Record<string, Promise<Blob>>) {
          this.data = data;
          items.push(this);
        }
      },
    );
    clipboard.write = vi.fn(async (list: { data: Record<string, Promise<Blob>> }[]) => {
      await list[0]?.data["text/plain"];
    });
    mockApi(routes());
    render(<App />);
    const form = await screen.findByRole("form", { name: "Quick shorten" });
    fireEvent.input(within(form).getByLabelText("Long URL"), {
      target: { value: "https://example.com/b" },
    });
    fireEvent.input(within(form).getByLabelText("Slug (optional)"), { target: { value: "Mine" } });
    fireEvent.click(within(form).getByRole("button", { name: "Shorten and copy" }));
    // The write started before the answer came, in the click.
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    const blob = await items[0]?.data["text/plain"];
    expect(await blob?.text()).toBe("https://links.example.com/abc234");
    expect(await screen.findByText("Copied https://links.example.com/abc234")).toBeTruthy();
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });

  it("shows an error from the server at its field, and copies nothing", async () => {
    mockApi({
      ...routes(),
      "POST /domains/1/links": () => ({
        status: 409,
        body: { error: { code: "slug_taken", message: "This slug is taken." } },
      }),
    });
    render(<App />);
    const form = await screen.findByRole("form", { name: "Quick shorten" });
    fireEvent.input(within(form).getByLabelText("Long URL"), {
      target: { value: "https://example.com/c" },
    });
    fireEvent.input(within(form).getByLabelText("Slug (optional)"), {
      target: { value: "spring" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Shorten and copy" }));
    const summary = await within(form).findByRole("heading", { name: "There is a problem" });
    expect(
      within(summary.parentElement as HTMLElement)
        .getByRole("link", { name: "This slug is taken." })
        .getAttribute("href"),
    ).toBe("#quick-slug");
    expect(within(form).getByLabelText("Slug (optional)").getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });

  it("checks the URL and the slug before it sends", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    const form = await screen.findByRole("form", { name: "Quick shorten" });
    fireEvent.input(within(form).getByLabelText("Long URL"), { target: { value: "ftp://x" } });
    fireEvent.input(within(form).getByLabelText("Slug (optional)"), { target: { value: "admin" } });
    fireEvent.click(within(form).getByRole("button", { name: "Shorten and copy" }));
    expect(await within(form).findAllByText("This is a reserved path.")).toHaveLength(2);
    expect(
      within(form).getAllByText("The destination must start with http:// or https://."),
    ).toHaveLength(2);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("is not there for a viewer, nor in All domains", async () => {
    mockApi(routes(memberMe({ 1: "viewer" })));
    render(<App />);
    await screen.findByText(/viewer, read only/);
    expect(screen.queryByRole("form", { name: "Quick shorten" })).toBeNull();
    cleanup();

    localStorage.setItem("clck.activeDomain", "all");
    mockApi({
      ...routes(),
      "GET /links?scope=all": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByText(/This view shows links of every domain/);
    expect(screen.queryByRole("form", { name: "Quick shorten" })).toBeNull();
  });
});

describe("links list: link health and Safe Browsing (Task 10)", () => {
  const NONE = { status: null, code: null, hops: null, reason: null, checked_at: null };
  const NO_SAFETY = { status: null, threat: null, checked_at: null };
  const HOUR = 60 * 60_000;
  const row = (id: number, slug: string, extra: Record<string, unknown>) => ({
    ...LINK,
    id,
    slug,
    health: NONE,
    safety: NO_SAFETY,
    ...extra,
  });
  const ROWS = [
    row(1, "wp-plugin", {
      health: {
        status: "broken",
        code: 404,
        hops: 0,
        reason: null,
        checked_at: "2026-12-01T06:47:00.000Z",
      },
    }),
    row(2, "gone", {
      health: {
        status: "broken",
        code: null,
        hops: 0,
        reason: "network",
        checked_at: "2026-12-01T06:47:00.000Z",
      },
    }),
    row(3, "bad", {
      safety: {
        status: "flagged",
        threat: "MALWARE",
        checked_at: "2026-12-01T06:47:00.000Z",
        valid_until: "2099-01-01T00:00:00.000Z",
      },
    }),
    row(4, "waiting", {
      safety: {
        status: "pending",
        threat: null,
        checked_at: new Date(Date.now() - 25 * HOUR).toISOString(),
      },
    }),
    row(5, "young", {
      safety: {
        status: "pending",
        threat: null,
        checked_at: new Date(Date.now() - HOUR).toISOString(),
      },
    }),
    row(6, "fine", {
      health: {
        status: "failing",
        code: 503,
        hops: 1,
        reason: null,
        checked_at: "2026-12-01T06:47:00.000Z",
      },
      safety: { status: "ok", threat: null, checked_at: "2026-12-01T06:47:00.000Z" },
    }),
  ];
  const KEY_ME = { ...ME, linkHealth: true, safeBrowsing: true };

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** The check notes of the row of a slug: "!" for warn, "!!" for danger. */
  function notesOf(slug: string): string[] {
    const link = screen.getByRole("link", { name: `/${slug}` });
    const cell = link.closest("td") as HTMLElement;
    return [...cell.querySelectorAll(".tags .badge")].map(
      (b) =>
        `${b.classList.contains("danger") ? "!!" : b.classList.contains("warn") ? "!" : ""}${b.textContent}`,
    );
  }

  it("notes a broken destination, a flagged one, and one that waits for 24 hours, in words", async () => {
    mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({
        body: { links: ROWS, nextCursor: null, broken: 2, flagged: 1 },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/wp-plugin" });
    expect(notesOf("wp-plugin")).toEqual(["!Destination returns 404"]);
    expect(notesOf("gone")).toEqual(["!Destination broken: no answer (DNS, connection, or TLS)"]);
    expect(notesOf("bad")).toEqual(["!!Flagged by Safe Browsing"]);
    expect(notesOf("waiting")).toEqual(["!Not checked by Safe Browsing"]);
    expect(notesOf("young")).toEqual([]);
    // A failing destination (one failed check) is not a note in the list.
    expect(notesOf("fine")).toEqual([]);
  });

  it("has no health notes with LINK_HEALTH off, and no 24-hour note without a key", async () => {
    mockApi({
      "GET /me": () => ({ body: { ...ME, linkHealth: false, safeBrowsing: false } }),
      "GET /domains/1/links": () => ({ body: { links: ROWS, nextCursor: null, broken: 2 } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/wp-plugin" });
    expect(notesOf("wp-plugin")).toEqual([]);
    expect(notesOf("waiting")).toEqual([]);
    // A stored flag stays a note: the warning says that visitors are redirected now.
    expect(notesOf("bad")).toEqual(["!!Flagged by Safe Browsing"]);
  });

  it("filters by broken destinations and flagged links with toggle buttons that show their counts", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({
        body: { links: ROWS, nextCursor: null, broken: 2, flagged: 1 },
      }),
      "GET /domains/1/links?stats=1&health=broken": () => ({
        body: { links: ROWS.slice(0, 2), nextCursor: null, broken: 2, flagged: 1 },
      }),
      "GET /domains/1/links?stats=1&safety=flagged": () => ({
        body: { links: [ROWS[2]], nextCursor: null, broken: 2, flagged: 1 },
      }),
    });
    render(<App />);
    const broken = await screen.findByRole("button", { name: "2 broken destinations" });
    const flagged = screen.getByRole("button", { name: "1 flagged" });
    expect(broken.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("group", { name: "Destination filters" })).toBeTruthy();
    fireEvent.click(broken);
    await waitFor(() =>
      expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&health=broken"),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "/bad" })).toBeNull());
    expect(broken.getAttribute("aria-pressed")).toBe("true");
    // The other button turns the first one off: one destination filter at a time.
    fireEvent.click(flagged);
    await waitFor(() => expect(screen.queryByRole("link", { name: "/wp-plugin" })).toBeNull());
    expect(await screen.findByRole("link", { name: "/bad" })).toBeTruthy();
    expect(flagged.getAttribute("aria-pressed")).toBe("true");
    expect(broken.getAttribute("aria-pressed")).toBe("false");
    // Pressed again: every link.
    fireEvent.click(flagged);
    expect(await screen.findByRole("link", { name: "/wp-plugin" })).toBeTruthy();
  });

  it("shows no filter buttons without broken or flagged links", async () => {
    mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({
        body: { links: [LINK], nextCursor: null, broken: 0, flagged: 0 },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    expect(screen.queryByRole("group", { name: "Destination filters" })).toBeNull();
    expect(screen.queryByText(/may have an unsafe destination/)).toBeNull();
  });

  it("warns every member about flagged links, with Google's line, and shows them on request", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...memberMe({ 1: "viewer" }), safeBrowsing: true } }),
      "GET /domains/1/links": () => ({
        body: { links: ROWS, nextCursor: null, flagged: 1, flagged_valid: 1 },
      }),
      "GET /domains/1/links?stats=1&safety=flagged": () => ({
        body: { links: [ROWS[2]], nextCursor: null, flagged: 1, flagged_valid: 1 },
      }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    expect(await screen.findByText("1 link may have an unsafe destination.")).toBeTruthy();
    expect(
      screen.getByText(/Visitors see a warning page before the destination, or,/),
    ).toBeTruthy();
    const advisory = screen.getByRole("link", { name: "Advisory provided by Google" });
    expect(advisory.getAttribute("href")).toBe(
      "https://developers.google.com/safe-browsing/v4/advisory",
    );
    expect(document.body.textContent).not.toMatch(/\bis unsafe\b|\bsafe\b(?! Browsing)/);
    fireEvent.click(screen.getByRole("button", { name: "Show flagged links" }));
    await waitFor(() =>
      expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&safety=flagged"),
    );
    expect(screen.queryByRole("button", { name: "Show flagged links" })).toBeNull();
    // The button went away: the focus is on the pressed filter button, not on the page.
    const chip = screen.getByRole("button", { name: "1 flagged" });
    await waitFor(() => expect(document.activeElement).toBe(chip));
    expect(chip.getAttribute("aria-pressed")).toBe("true");
  });

  it("says only that links were flagged at the last check once Google's answer is no longer valid (follow-up 1)", async () => {
    const stale = ROWS.map((row) =>
      row.safety?.status === "flagged"
        ? { ...row, safety: { ...row.safety, valid_until: "2026-12-01T07:00:00.000Z" } }
        : row,
    );
    mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({
        body: { links: stale, nextCursor: null, flagged: 1, flagged_valid: 0 },
      }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    const note = await screen.findByText(
      /1 link was flagged at the last check\. A new check is due/,
    );
    expect(note.closest(".note")?.className).toBe("note warn stack-sm");
    expect(screen.getByRole("button", { name: "Show flagged links" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Advisory provided by Google" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/may have an unsafe|suspected|malware/i);
    const row = (
      screen.getByRole("link", { name: "/bad" }).closest("td") as HTMLElement
    ).querySelector(".tags .badge") as HTMLElement;
    expect(row.textContent).toBe("Flagged at the last check");
    expect(row.className).toBe("badge warn");
    cleanup();
    // Both kinds: the red warning for the valid one, and a plain line for the other.
    mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({
        body: { links: ROWS, nextCursor: null, flagged: 3, flagged_valid: 1 },
      }),
      "GET /domains/1/stats": () => ({ body: domainStats() }),
    });
    render(<App />);
    expect(await screen.findByText("1 link may have an unsafe destination.")).toBeTruthy();
    expect(
      screen.getByText(/2 more links were flagged at the last check\. A new check is due/),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Advisory provided by Google" })).toBeTruthy();
  });

  it("shows the owner the warnings of the checks run and the links that wait for 24 hours", async () => {
    const usage: UsageNotes = {
      clicks_stopped: false,
      storage_warning: null,
      cron_status: null,
      rollup_day: null,
      checks_status: {
        started_at: "2026-11-28T06:47:00.000Z",
        ended_at: null,
        last_ok_at: null,
        steps: { fathom: "off", safety: "auth", health: "ok", fathom_old: "off" },
        health_share: 10,
        safety_share: 75,
        counts: { pending_old: 4, pending_old_more: 0 },
      },
      checks_warnings: ["no_end", "late", "step_failed"],
    };
    mockApi({
      "GET /me": () => ({ body: KEY_ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: { ...domainStats(), usage } }),
    });
    render(<App />);
    expect(await screen.findByText("The checks run needs your attention.")).toBeTruthy();
    expect(screen.getByText(/did not end: Cloudflare ended it/)).toBeTruthy();
    expect(screen.getByText(/more than 36 hours ago/)).toBeTruthy();
    expect(
      screen.getByText(/Safe Browsing: auth \(the service refused the key or the token\)/),
    ).toBeTruthy();
    expect(
      screen.getByText(/4 links were not checked by Safe Browsing for more than 24 hours/),
    ).toBeTruthy();
  });

  it("words each warning of the checks run", () => {
    const base: UsageNotes = {
      clicks_stopped: false,
      storage_warning: null,
      cron_status: null,
      rollup_day: null,
    };
    expect(checksProblems(base)).toEqual([]);
    expect(checksProblems({ ...base, checks_warnings: ["never_ran"] })[0]).toMatch(
      /^It has not run yet\. It runs each day at 06:47 UTC with the second Cron Trigger\./,
    );
    const status = {
      started_at: "2026-12-01T06:47:00.000Z",
      ended_at: "2026-12-01T06:47:02.000Z",
      last_ok_at: "2026-12-01T06:47:02.000Z",
      steps: { safety: "ok" as const, health: "d1_error" as const },
      health_share: 20,
      safety_share: 150,
      counts: { pending_old: 1, pending_old_more: 1 },
    };
    const list = checksProblems({
      ...base,
      checks_status: status,
      checks_warnings: ["step_failed"],
    });
    expect(list).toEqual([
      "In its last run, these steps failed: Link health: d1_error (the database refused a query).",
      '1 or more links were not checked by Safe Browsing for more than 24 hours. Visitors see a "not checked yet" page before their destinations until the checks run reaches them.',
    ]);
    // The codes of the round 2 review fixes (K1, K3) have words too.
    expect(
      checksProblems({
        ...base,
        checks_status: {
          ...status,
          steps: { safety: "too_large" as const, fathom_old: "share" as const },
          counts: {},
        },
        checks_warnings: ["step_failed"],
      }),
    ).toEqual([
      "In its last run, these steps failed: Safe Browsing: too_large (a link has too many destinations to check); Fathom, older days: share (the run had no room left for work that waits).",
    ]);
    // A good run with nothing to say.
    expect(
      checksProblems({ ...base, checks_status: { ...status, counts: {} }, checks_warnings: [] }),
    ).toEqual([]);
    expect(liveRegionText()).toBe("");
  });
});

describe("links list: Fathom (Task 12)", () => {
  const FATHOM = {
    event: "Newsletter signup",
    through: "2026-11-30",
    code: "ok",
    from: "2026-11-02",
    to: "2026-11-30",
    days: 29,
    clicks: 18_000,
    visits: 9_000,
    conversions: 418,
  };

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function show(fathom: unknown) {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: { ...domainStats(), fathom } }),
    });
    render(<App />);
  }

  it("shows the Fathom conversions card with the share of clicks", async () => {
    show(FATHOM);
    expect(await screen.findByText("Fathom conversions")).toBeTruthy();
    const cards = within(document.querySelector(".stat-cards") as HTMLElement);
    expect(cards.getByText("418")).toBeTruthy();
    expect(cards.getByText("2.3% of clicks, on 29 days with Fathom numbers")).toBeTruthy();
    expect(screen.getByText(/Fathom numbers are estimated/).textContent).toContain(
      "Last day read: Nov 30, 2026.",
    );
  });

  it("shows visits without an event, a warning for a failed read, and no card without a site", async () => {
    show({ ...FATHOM, event: null, code: "auth" });
    expect(await screen.findByText("Fathom visits")).toBeTruthy();
    expect(screen.getByText("9,000")).toBeTruthy();
    expect(screen.getByText(/Last Fathom read: Fathom refused the token/)).toBeTruthy();
    cleanup();
    clearReportCache();
    vi.unstubAllGlobals();
    show(null);
    await screen.findByText("Clicks, 30 days");
    expect(screen.queryByText(/Fathom/)).toBeNull();
  });

  it("words a Fathom step that left domains behind", () => {
    const base: UsageNotes = {
      clicks_stopped: false,
      storage_warning: null,
      cron_status: null,
      rollup_day: null,
    };
    const list = checksProblems({
      ...base,
      checks_status: {
        started_at: "2026-12-01T06:47:00.000Z",
        ended_at: "2026-12-01T06:47:02.000Z",
        last_ok_at: null,
        steps: { fathom: "rate", fathom_old: "budget", safety: "ok", health: "ok" },
        health_share: 20,
        safety_share: 150,
        counts: {},
      },
      checks_warnings: ["fathom_failed"],
    });
    expect(list).toEqual([
      "In its last run, Fathom did not read every domain: Fathom: rate (Fathom's rate limit was reached); Fathom, older days: budget (the write budget of the day had no room). The domains that are left wait for the next run, so their Fathom numbers fall behind.",
    ]);
  });
});

describe("links list: compact layout", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps the filters behind Filters, counts the changed ones, and clears them", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Closed: the filters are out of the accessibility tree.
    expect(screen.queryByRole("combobox", { name: "Sort" })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(screen.getByRole("combobox", { name: "Sort" }), {
      target: { value: "clicks" },
    });
    fireEvent.input(screen.getByRole("textbox", { name: "Tag" }), { target: { value: "promo" } });
    expect(screen.getByRole("button", { name: "Filters 2 changed" })).toBe(toggle);
    await waitFor(() =>
      expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&tag=promo&sort=clicks"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("button", { name: "Filters" })).toBe(toggle);
    expect((screen.getByLabelText("Sort") as HTMLSelectElement).value).toBe("newest");
    expect((screen.getByLabelText("Tag") as HTMLInputElement).value).toBe("");
  });

  it("names each row's buttons with the slug", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    for (const name of ["Copy /spring", "QR code for /spring", "Delete /spring"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "Edit /spring" })).toBeTruthy();
  });

  it("keeps a checks run that never ran a warning, with the steps behind Details", async () => {
    const usage: UsageNotes = {
      clicks_stopped: false,
      storage_warning: null,
      cron_status: null,
      rollup_day: null,
      checks_status: null,
      checks_warnings: ["never_ran"],
    };
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      "GET /domains/1/stats": () => ({ body: { ...domainStats(), usage } }),
    });
    render(<App />);
    const title = await screen.findByText("The checks run needs your attention.");
    const note = title.closest(".note") as HTMLElement;
    expect(note.classList.contains("warn")).toBe(true);
    const details = within(note)
      .getByText(/^Details/)
      .closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(
      within(details).getByText(/check that wrangler\.jsonc has both cron expressions/),
    ).toBeTruthy();
  });

  it("moves the focus to Filters when Clear filters goes away", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    const toggle = screen.getByRole("button", { name: "Filters" });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByRole("combobox", { name: "State" }), {
      target: { value: "expired" },
    });
    const clear = screen.getByRole("button", { name: "Clear filters" });
    clear.focus();
    fireEvent.click(clear);
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });
});

describe("links list: instant filters", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps the rows that match a search the way the server does", () => {
    const link = {
      ...LINK,
      utm: { ...LINK.utm, campaign: "Black-Friday", source: "news" },
      note: "Ask Ana",
      expires_at: null,
      max_clicks: 10,
      counted_clicks: 3,
    } as unknown as LinkItem;
    const keeps = (f: Parameters<typeof previewFilter>[0]) => previewFilter(f)(link);
    // Every searched field, without the case of ASCII letters (SQLite's LIKE).
    for (const query of ["SPRING", "sale", "example.com/spring", "friday", "NEWS", "ana"]) {
      expect(keeps({ query })).toBe(true);
    }
    expect(keeps({ query: "winter" })).toBe(false);
    expect(keeps({ query: "", tag: " PROMO " })).toBe(true);
    expect(keeps({ query: "", tag: "other" })).toBe(false);
    expect(keeps({ query: "", source: "admin" })).toBe(true);
    expect(keeps({ query: "", source: "api" })).toBe(false);
    expect(keeps({ query: "", state: "active" })).toBe(true);
    expect(keeps({ query: "", state: "limit_reached" })).toBe(false);
    expect(keeps({ query: "", state: "expired" })).toBe(false);
    const used = { ...link, counted_clicks: 10 } as LinkItem;
    expect(previewFilter({ query: "", state: "limit_reached" })(used)).toBe(true);
    expect(previewFilter({ query: "", state: "active" })(used)).toBe(false);
  });

  it("previews the channel, destination, and All domains rules too", () => {
    const main = { ...LINK, channel: null, health: { status: "broken" } } as unknown as LinkItem;
    const channel = { ...LINK, id: 9, channel: "bluesky", note: "qq" } as unknown as LinkItem;
    const fold = previewFilter({ query: "", channels: "fold" });
    expect([fold(main), fold(channel)]).toEqual([true, false]);
    const only = previewFilter({ query: "", channels: "only" });
    expect([only(main), only(channel)]).toEqual([false, true]);
    // A search always shows channel links.
    expect(previewFilter({ query: "spring", channels: "fold" })(channel)).toBe(true);
    expect(previewFilter({ query: "", dest: "broken" })(main)).toBe(true);
    expect(previewFilter({ query: "", dest: "flagged" })(main)).toBe(false);
    // All domains searches the slug, the destination, and the title only.
    expect(previewFilter({ query: "qq" })(channel)).toBe(true);
    expect(previewFilter({ query: "qq", allDomains: true })(channel)).toBe(false);
  });

  it("offers no Show more links while a list from memory reads again", async () => {
    let release: (() => void) | null = null;
    let reads = 0;
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": async () => {
        reads++;
        if (reads === 2) await new Promise<void>((r) => (release = r));
        return { body: { links: [LINK], nextCursor: "c2" } };
      },
      "GET /domains/1/links?stats=1&q=spr": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("button", { name: "Show more links" });
    const search = screen.getByLabelText("Search links");
    fireEvent.input(search, { target: { value: "spr" } });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Show more links" })).toBeNull(),
    );
    fireEvent.input(search, { target: { value: "" } });
    const more = await screen.findByRole("button", { name: "Show more links" });
    expect(more.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(more);
    expect(calls.some((c) => c.path.includes("cursor="))).toBe(false);
    await waitFor(() => expect(release).not.toBeNull());
    (release as unknown as () => void)();
    const table = document.getElementById("links-list") as HTMLElement;
    await waitFor(() => expect(table.getAttribute("aria-busy")).toBeNull());
    expect(more.getAttribute("aria-disabled")).toBeNull();
  });

  it("shows the last answer of a list at once while it reads it again", async () => {
    const SUMMER = { ...LINK, id: 8, slug: "summer", title: "Summer sale", tags: [] };
    let release: (() => void) | null = null;
    let reads = 0;
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": async () => {
        reads++;
        // The second read of the whole list waits until the test lets it go.
        if (reads === 2) await new Promise<void>((r) => (release = r));
        return { body: { links: [LINK, SUMMER], nextCursor: null } };
      },
      "GET /domains/1/links?stats=1&q=sum": () => ({
        body: { links: [SUMMER], nextCursor: null },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    const search = screen.getByLabelText("Search links");
    fireEvent.input(search, { target: { value: "sum" } });
    // At once: the rows on screen that match. The answer comes after it.
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    expect(screen.getByRole("link", { name: "/summer" })).toBeTruthy();
    fireEvent.input(search, { target: { value: "" } });
    // The whole list again, from memory, while its read waits.
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    const table = document.getElementById("links-list") as HTMLElement;
    expect(table.getAttribute("aria-busy")).toBe("true");
    await waitFor(() => expect(release).not.toBeNull());
    (release as unknown as () => void)();
    await waitFor(() => expect(table.getAttribute("aria-busy")).toBeNull());
    expect(reads).toBe(2);
  });
});

describe("links list: bulk select", () => {
  const ROW = (id: number, slug: string, extra: Record<string, unknown> = {}) => ({
    ...LINK,
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    group_id: null,
    channel: null,
    ...extra,
  });
  const THREE = [ROW(1, "one"), ROW(2, "two", { title: "=SUM(A1)" }), ROW(3, "three")];

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const check = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
  // "There is a problem" of a dialog: it takes the focus, so a screen reader hears it.
  const problem = async () => {
    const title = await screen.findByRole("heading", { name: "There is a problem" });
    const summary = title.parentElement as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(summary));
    expect(document.title.startsWith("Error: ")).toBe(true);
    return summary.textContent ?? "";
  };

  it("selects rows, all on the page with the header box, and a range with Shift", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
    fireEvent.click(check("Select /one"));
    expect(screen.getByRole("group", { name: "Selected links" })).toBeTruthy();
    expect(liveRegionText()).toContain("1 link selected");
    const header = check("Select all 3 links shown");
    expect(header.indeterminate).toBe(true);
    // Shift-click from /one to /three takes /two too.
    fireEvent.click(check("Select /three"), { shiftKey: true });
    expect([check("Select /two").checked, header.checked, header.indeterminate]).toEqual([
      true,
      true,
      false,
    ]);
    fireEvent.click(header);
    expect(check("Select /one").checked).toBe(false);
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
  });

  it("clears the selection with Escape, and moves the focus from the bar to the list", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    const copy = screen.getByRole("button", { name: "Copy short links" });
    copy.focus();
    fireEvent.keyDown(copy, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("links-list"));
    // From a row of the table, the focus stays where it is.
    const box = check("Select /two");
    fireEvent.click(box);
    box.focus();
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.activeElement).toBe(box);
  });

  /** The two regions of the messages at the bottom of the window (app.tsx). */
  const toasts = () => ({
    status: document.querySelector('[role="status"].toast') as HTMLElement,
    error: document.querySelector(".toast-error [aria-live]") as HTMLElement,
    box: document.querySelector(".toast-error") as HTMLElement,
  });
  const stubClipboard = (works: () => boolean) =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          if (!works()) throw new Error("no clipboard");
        }),
      },
      configurable: true,
    });
  const root = () => document.documentElement;
  const pressEscape = (target: Element) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it("holds a message that comes while a dialog is open, and shows it when the dialog closes", async () => {
    let works = true;
    stubClipboard(() => works);
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    // Any open dialog of the page counts (the `open` attribute, as `showModal()` sets it).
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    try {
      for (const [ok, text] of [
        [true, "Copied 1 short link."],
        [false, "Copying did not work."],
      ] as const) {
        works = ok;
        stubClipboard(() => works);
        const view = render(<App />);
        await screen.findByRole("link", { name: "/one" });
        fireEvent.click(check("Select /one"));
        const { status, error, box } = toasts();
        dialog.setAttribute("open", "");
        // Wait until the app has seen the dialog.
        await new Promise((resolve) => setTimeout(resolve, 30));
        fireEvent.click(screen.getByRole("button", { name: "Copy short links" }));
        await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1));
        // The message waits: longer than the frame after which a message shows.
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(status.textContent).toBe("");
        expect(error.textContent).toBe("");
        expect(box.classList.contains("visually-hidden")).toBe(true);
        expect(screen.queryByRole("button", { name: "Close the error message" })).toBeNull();
        expect(liveRegionText()).not.toContain(text);

        dialog.removeAttribute("open");
        const [filled, empty] = ok ? [status, error] : [error, status];
        await waitFor(() => expect(filled.textContent).toBe(text));
        expect(empty.textContent).toBe("");
        expect(box.classList.contains("visually-hidden")).toBe(ok);
        view.unmount();
      }
    } finally {
      dialog.remove();
    }
  });

  it("closes an error message with Escape, not while a dialog is open, and makes room for it", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
      "DELETE /domains/1/links/1": () => ({
        status: 500,
        body: { error: { code: "server", message: "The link was not deleted." } },
      }),
    });
    render(<App />);
    const fail = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Delete /one" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete link" }));
      await waitFor(() => expect(toasts().error.textContent).toBe("The link was not deleted."));
      // The page and the scroller make room while the message shows (components.css).
      await waitFor(() => expect(root().dataset.errorToast).toBe(""));
      return screen.findByRole("button", { name: "Close the error message" });
    };
    expect("errorToast" in root().dataset).toBe(false);
    await fail();
    const { error, box } = toasts();
    expect("bulkBar" in root().dataset).toBe(false);

    // A dialog is open: the message is hidden, its room is gone, and Escape is the dialog's.
    fireEvent.click(screen.getByRole("button", { name: "Delete /one" }));
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(box.classList.contains("visually-hidden")).toBe(true));
    await waitFor(() => expect("errorToast" in root().dataset).toBe(false));
    expect(pressEscape(cancel).defaultPrevented).toBe(false);
    fireEvent.click(cancel);
    await screen.findByRole("button", { name: "Close the error message" });
    expect(error.textContent).toBe("The link was not deleted.");
    await waitFor(() => expect(root().dataset.errorToast).toBe(""));

    // Another key, or Escape with a modifier key, does nothing.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", shiftKey: true, bubbles: true }),
    );
    // A key press that another handler used (`preventDefault()`) does nothing too.
    const used = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
    document.body.dispatchEvent(used);
    // Escape in the search box with text clears the box (the browser does that).
    const search = screen.getByLabelText("Search links") as HTMLInputElement;
    fireEvent.input(search, { target: { value: "on" } });
    search.focus();
    expect(pressEscape(search).defaultPrevented).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(error.textContent).toBe("The link was not deleted.");
    fireEvent.input(search, { target: { value: "" } });

    // Escape closes it, from an empty search box too. The focus stays where it is.
    const press = pressEscape(search);
    expect(press.defaultPrevented).toBe(true);
    await waitFor(() => expect(error.textContent).toBe(""));
    expect(screen.queryByRole("button", { name: "Close the error message" })).toBeNull();
    expect(box.classList.contains("visually-hidden")).toBe(true);
    expect(document.activeElement).toBe(search);
    await waitFor(() => expect("errorToast" in root().dataset).toBe(false));
    expect(root().style.getPropertyValue("--error-toast-size")).toBe("");

    // With the focus on "Close", it goes back to where it was, as after a click on "Close".
    const close = await fail();
    search.focus();
    close.focus();
    pressEscape(close);
    await waitFor(() => expect(error.textContent).toBe(""));
    expect(document.activeElement).toBe(search);
  });

  it("gives Escape to the bulk bar first, then to the error message, with room for both", async () => {
    stubClipboard(() => false);
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    const copy = screen.getByRole("button", { name: "Copy short links" });
    fireEvent.click(copy);
    const { error } = toasts();
    await waitFor(() => expect(error.textContent).toBe("Copying did not work."));
    // Both boxes are at the bottom of the window: the page makes room for both.
    await waitFor(() => expect(root().dataset.errorToast).toBe(""));
    expect(root().dataset.bulkBar).toBe("");

    // The first Escape is the bulk bar's: the selection goes, the message stays.
    copy.focus();
    expect(pressEscape(copy).defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("links-list"));
    expect(error.textContent).toBe("Copying did not work.");
    expect(screen.getByRole("button", { name: "Close the error message" })).toBeTruthy();
    await waitFor(() => expect("bulkBar" in root().dataset).toBe(false));
    expect(root().dataset.errorToast).toBe("");

    // The next one closes the message.
    pressEscape(document.activeElement as Element);
    await waitFor(() => expect(error.textContent).toBe(""));
    await waitFor(() => expect("errorToast" in root().dataset).toBe(false));
  });

  it("drops chosen rows that a search hides, and every row on another domain", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
      "GET /domains/1/links?stats=1&q=one": () => ({
        body: { links: [THREE[0]], nextCursor: null },
      }),
      "GET /domains/2/links": () => ({ body: { links: [ROW(9, "nine")], nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(check("Select /two"));
    fireEvent.input(screen.getByLabelText("Search links"), { target: { value: "one" } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "/two" })).toBeNull());
    expect(screen.getByText("1 selected")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "2" } });
    await screen.findByRole("link", { name: "/nine" });
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
  });

  it("deletes the chosen links after the count is typed, and counts their channel links", async () => {
    const main = ROW(5, "spring", { group_id: 40, channel_links: 2 });
    const channel = ROW(6, "spring-bs", { group_id: 40, channel: "bluesky" });
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({
        body: { links: [main, channel, ...THREE], nextCursor: null },
      }),
      "POST /domains/1/links/delete": () => ({
        body: { deleted: [{ id: 5 }, { id: 6 }, { id: 7 }, { id: 1 }], missing: [] },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    fireEvent.click(check("Select /spring"));
    fireEvent.click(check("Select /spring-bs"));
    fireEvent.click(check("Select /one"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    // The main link, its 2 channel links (one of them chosen too), and /one.
    expect(await screen.findByRole("heading", { name: "Delete 4 links?" })).toBeTruthy();
    expect(
      screen.getByText(/This includes 2 channel links of the selected main links/),
    ).toBeTruthy();
    const typed = screen.getByLabelText(/To confirm, type/);
    fireEvent.input(typed, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete 4 links" }));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.input(typed, { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete 4 links" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({ ids: [5, 1], confirm: 4 }),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
  });

  it("deletes the chosen links with no typed count when the question is off", async () => {
    const main = ROW(5, "spring", { group_id: 40, channel_links: 2 });
    const channel = ROW(6, "spring-bs", { group_id: 40, channel: "bluesky" });
    let finish: () => void = () => {};
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, confirmDelete: false } }),
      "GET /domains/1/links": () => ({
        body: { links: [main, channel, ...THREE], nextCursor: null },
      }),
      "POST /domains/1/links/delete": () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              body: { deleted: [{ id: 5 }, { id: 6 }, { id: 7 }, { id: 1 }], missing: [] },
            });
        }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/spring" });
    fireEvent.click(check("Select /spring"));
    fireEvent.click(check("Select /spring-bs"));
    fireEvent.click(check("Select /one"));
    // The button names the number of links that go, channel links counted.
    const button = screen.getByRole("button", { name: "Delete 4 links" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.queryByRole("heading", { name: "Delete 4 links?" })).toBeNull();
    expect(document.querySelector("dialog[open]")).toBeNull();
    // The server still checks the count of the list, and one click sends one request.
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
        { ids: [5, 1], confirm: 4 },
      ]),
    );
    expect(button.getAttribute("aria-disabled")).toBe("true");
    finish();
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("offers Copy and Export but no Delete to a viewer", async () => {
    mockApi({
      "GET /me": () => ({ body: memberMe({ 1: "viewer", 2: "viewer" }) }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    const bar = screen.getByRole("group", { name: "Selected links" });
    expect(within(bar).getByRole("button", { name: "Copy short links" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Export CSV" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(bar).queryByRole("button", { name: "Edit tags" })).toBeNull();
  });

  it("adds tags to the chosen links, shows them at once, and keeps the selection", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
      "POST /domains/1/links/tags": () => ({
        body: { changed: [1], unchanged: [3], missing: [] },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(check("Select /three"));
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }));
    expect(await screen.findByRole("heading", { name: "Edit tags of 2 links" })).toBeTruthy();
    const field = screen.getByLabelText("Add tags");
    // Nothing to do, or a tag that breaks the rule of a link's tags: no request.
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await problem()).toContain("Type a tag to add, or choose one to remove.");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    fireEvent.input(field, { target: { value: "no/slash" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await problem()).toMatch(/is not a valid tag/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.input(field, { target: { value: "Spring, spring , new" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        ids: [1, 3],
        add: ["spring", "new"],
      }),
    );
    expect(
      await screen.findByText('Added "spring", "new" to 1 link. 1 did not change.'),
    ).toBeTruthy();
    // The changed row shows its new tags; the selection stays for the next change.
    expect(screen.getByRole("button", { name: "Show links tagged new" })).toBeTruthy();
    expect(check("Select /one").checked).toBe(true);
    expect(check("Select /three").checked).toBe(true);
  });

  it("removes the tags chosen from those of the chosen links, and adds in the same change", async () => {
    const tagged = [
      ROW(1, "one", { tags: ["promo", "spring"] }),
      ROW(2, "two", { tags: ["promo"] }),
      ROW(3, "three", { tags: [] }),
    ];
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: tagged, nextCursor: null } }),
      "POST /domains/1/links/tags": () => ({
        body: { changed: [1, 2], unchanged: [], missing: [] },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(check("Select /two"));
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }));
    const group = await screen.findByRole("group", { name: "Remove tags" });
    // Each tag of the chosen links, with how many of them have it.
    expect(within(group).getByRole("checkbox", { name: "spring (1)" })).toBeTruthy();
    fireEvent.click(within(group).getByRole("checkbox", { name: "promo (all)" }));
    // A tag cannot be added and removed in one change.
    fireEvent.input(screen.getByLabelText("Add tags"), { target: { value: "promo" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await problem()).toContain('"promo" cannot be added and removed in one change.');
    fireEvent.input(screen.getByLabelText("Add tags"), { target: { value: "sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        ids: [1, 2],
        add: ["sale"],
        remove: ["promo"],
      }),
    );
    expect(await screen.findByText('Added "sale" and removed "promo" on 2 links.')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show links tagged promo" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Show links tagged sale" })).toHaveLength(2);
  });

  it("shows the server's answer in the tag dialog and keeps what was typed", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
      "POST /domains/1/links/tags": () => ({
        status: 400,
        body: {
          error: {
            code: "too_many_tags",
            message: "A link can have at most 20 tags. This change gives more to /one.",
            field: "add",
          },
        },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }));
    const field = await screen.findByLabelText("Add tags");
    fireEvent.input(field, { target: { value: "promo" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await problem()).toContain(
      "A link can have at most 20 tags. This change gives more to /one.",
    );
    expect((screen.getByLabelText("Add tags") as HTMLInputElement).value).toBe("promo");
  });

  it("keeps the rows of Show more links and the selection after a tag change, with no new read", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links?stats=1": () => ({
        body: { links: [THREE[0], THREE[1]], nextCursor: "c1" },
      }),
      "GET /domains/1/links?stats=1&cursor=c1": () => ({
        body: { links: [THREE[2]], nextCursor: null },
      }),
      "POST /domains/1/links/tags": () => ({
        body: { changed: [1, 3], unchanged: [], missing: [] },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Show more links" }));
    await screen.findByRole("link", { name: "/three" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(check("Select /three"));
    const reads = calls.filter((c) => c.method === "GET").length;
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }));
    fireEvent.input(await screen.findByLabelText("Add tags"), { target: { value: "sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await screen.findByText('Added "sale" to 2 links.')).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Show links tagged sale" })).toHaveLength(2);
    expect(screen.getByRole("link", { name: "/three" })).toBeTruthy();
    expect(check("Select /one").checked).toBe(true);
    expect(check("Select /three").checked).toBe(true);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(reads);
  });

  it("drops the rows that leave the tag filter, and moves the focus when no chosen row is left", async () => {
    goTo("/admin/links#tag=promo");
    const tagged = [
      ROW(1, "one", { tags: ["promo"] }),
      ROW(2, "two", { tags: ["promo", "seo"] }),
      ROW(3, "three", { tags: ["promo"] }),
    ];
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links?stats=1&tag=promo": () => ({
        body: { links: tagged, nextCursor: null },
      }),
      "POST /domains/1/links/tags": () => ({
        body: { changed: [1, 2], unchanged: [], missing: [] },
      }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select /one"));
    fireEvent.click(check("Select /two"));
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }));
    const group = await screen.findByRole("group", { name: "Remove tags" });
    fireEvent.click(within(group).getByRole("checkbox", { name: "promo (all)" }));
    fireEvent.click(screen.getByRole("button", { name: "Save tags" }));
    expect(await screen.findByText('Removed "promo" from 2 links.')).toBeTruthy();
    expect(screen.queryByRole("link", { name: "/one" })).toBeNull();
    expect(screen.queryByRole("link", { name: "/two" })).toBeNull();
    expect(screen.getByRole("link", { name: "/three" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Selected links" })).toBeNull();
    await waitFor(() => expect(document.activeElement?.id).toBe("links-list"));
  });

  it("copies the short links and exports a CSV with formula cells guarded", async () => {
    const clipboard = { writeText: vi.fn(async () => {}) };
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
    let blob: Blob | null = null;
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blob = b as Blob;
      return "blob:test";
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    // The download link is clicked; the test page must not go to the blob address.
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: THREE, nextCursor: null } }),
    });
    render(<App />);
    await screen.findByRole("link", { name: "/one" });
    fireEvent.click(check("Select all 3 links shown"));
    fireEvent.click(screen.getByRole("button", { name: "Copy short links" }));
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith(
        "https://links.example.com/one\nhttps://links.example.com/two\nhttps://links.example.com/three",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const text = await (blob as unknown as Blob).text();
    expect(text.split("\r\n")[0]).toBe(
      '"short_url","slug","destination","title","tags","clicks_all_time","created_at"',
    );
    expect(text).toContain(`"'=SUM(A1)"`);
    create.mockRestore();
    revoke.mockRestore();
    click.mockRestore();
  });

  it("keeps the search and the filters in the fragment, and a tag shows its links", async () => {
    goTo("/admin/links#q=spr&sort=clicks");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "GET /domains/1/links?stats=1&q=spr&sort=clicks": () => ({
        body: { links: [LINK], nextCursor: null },
      }),
      "GET /domains/1/links?stats=1&tag=promo": () => ({
        body: { links: [LINK], nextCursor: null },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    expect((screen.getByLabelText("Search links") as HTMLInputElement).value).toBe("spr");
    expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&q=spr&sort=clicks");
    fireEvent.input(screen.getByLabelText("Search links"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "newest" } });
    fireEvent.click(screen.getByRole("button", { name: "Show links tagged promo" }));
    await waitFor(() => expect(window.location.hash).toBe("#tag=promo"));
    expect((screen.getByLabelText("Tag") as HTMLInputElement).value).toBe("promo");
    await waitFor(() =>
      expect(calls.map((c) => c.path)).toContain("/domains/1/links?stats=1&tag=promo"),
    );
    // Pressed again: the tag filter is off.
    const pressed = await screen.findByRole("button", { name: "Show links tagged promo" });
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pressed);
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect((screen.getByLabelText("Tag") as HTMLInputElement).value).toBe("");
  });
});
