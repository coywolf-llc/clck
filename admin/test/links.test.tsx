import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import type { DomainStats, SeriesDay, UsageNotes } from "../src/reports";
import { jobProblems } from "../src/screens/Links";
import { goTo, ME, memberMe, mockApi } from "./helpers";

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

  it("asks before it deletes a link", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "DELETE /domains/1/links/7": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
    expect(await screen.findByRole("heading", { name: "Delete /spring?" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete link" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/domains/1/links/7")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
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
