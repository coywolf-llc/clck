import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeUtm } from "../../shared/utm";
import { CASE_CHANNELS, CHANNEL_LINK_CASES } from "../../test/fixtures/channel-links";
import { ApiError, clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { budgetText, previewLinks } from "../src/links";
import { goTo, ME, mockApi } from "./helpers";

const NOW = "2026-12-01T00:00:00.000Z";
const CHANNELS = CASE_CHANNELS.map((c, i) => ({ ...c, position: i, created_at: NOW }));
const TEMPLATE = {
  id: 3,
  name: "Article launch",
  utm: {
    source: "newsletter",
    medium: "email",
    campaign: "{slug}",
    term: null,
    content: null,
    extra: {},
  },
  channels: ["bluesky", "newsletter"],
  created_at: NOW,
  updated_at: NOW,
};
const NO_UTM = { source: null, medium: null, campaign: null, term: null, content: null, extra: {} };

function link(id: number, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    destination: "https://example.com/post",
    title: null,
    status_code: 301,
    query_mode: "pass",
    utm: NO_UTM,
    tags: [],
    note: null,
    source: "admin",
    external_key: null,
    group_id: null,
    channel: null,
    created_at: NOW,
    updated_at: NOW,
    ...extra,
  };
}

function routes(extra: Record<string, Parameters<typeof mockApi>[0][string]> = {}) {
  return {
    "GET /me": () => ({ body: ME }),
    "GET /domains/1/utm-templates": () => ({ body: { templates: [TEMPLATE], channels: CHANNELS } }),
    "GET /domains/1/slug-check?slug=Launch": () => ({ body: { available: true, slug: "launch" } }),
    "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    "POST /domains/1/links": (body: unknown) => {
      const n = ((body as { channels?: string[] }).channels ?? []).length;
      const links = Array.from({ length: n + 1 }, (_, i) => ({
        ...link(10 + i, i === 0 ? "launch" : `launch-${i}`),
        created: true,
      }));
      return { status: 201, body: { link: links[0], links, skipped: [] } };
    },
    ...extra,
  };
}

const posted = (calls: { method: string; path: string; body: unknown }[]) =>
  calls.find((c) => c.method === "POST" && c.path === "/domains/1/links")?.body as
    | Record<string, unknown>
    | undefined;

async function fillBasics(slug: string | null) {
  fireEvent.input(await screen.findByLabelText("Long URL"), {
    target: { value: "https://example.com/post" },
  });
  if (slug !== null) {
    fireEvent.click(screen.getByLabelText("Custom"));
    fireEvent.input(await screen.findByLabelText("Custom slug"), { target: { value: slug } });
  }
}

/** The short links of "Links to create", in order. */
function previewShorts(): string[] {
  const card = screen.getByRole("region", { name: "Links to create" });
  return [...card.querySelectorAll(".preview-item .slug")].map((e) => e.textContent ?? "");
}

describe("the preview of the new-link form matches the server (test/fixtures/channel-links.ts)", () => {
  for (const c of CHANNEL_LINK_CASES) {
    it(c.name, () => {
      const links = previewLinks({
        destination: c.input.destination,
        slug: c.input.slug,
        caseSensitive: c.caseSensitive ?? false,
        queryMode: c.input.query_mode ?? "pass",
        template: c.template
          ? normalizeUtm({ ...c.template.utm, extra: c.template.extra ?? {} })
          : null,
        utm: c.input.utm ?? null,
        channels: c.input.channels.map(
          (k) => CASE_CHANNELS.find((x) => x.key === k) as (typeof CASE_CHANNELS)[number],
        ),
      });
      expect(links.map((l) => ({ slug: l.slug, final: l.final }))).toEqual(c.expect);
      expect(links.map((l) => l.problem)).toEqual(c.expect.map(() => null));
    });
  }

  it("shows a random slug as {slug} until the link is saved", () => {
    const links = previewLinks({
      destination: "https://example.com/r",
      slug: null,
      caseSensitive: false,
      queryMode: "pass",
      template: normalizeUtm({ campaign: "{slug}" }),
      utm: null,
      channels: [CASE_CHANNELS[0] as (typeof CASE_CHANNELS)[number]],
    });
    expect(links.map((l) => [l.slug, l.final, l.random])).toEqual([
      ["{slug}", "https://example.com/r?utm_campaign={slug}", true],
      [
        "{slug}-bs",
        "https://example.com/r?utm_source=bluesky&utm_medium=social&utm_campaign={slug}",
        true,
      ],
    ]);
  });

  it("names a channel slug that is too long", () => {
    const links = previewLinks({
      destination: "https://example.com/r",
      slug: "a".repeat(98),
      caseSensitive: false,
      queryMode: "pass",
      template: null,
      utm: null,
      channels: [CASE_CHANNELS[0] as (typeof CASE_CHANNELS)[number]],
    });
    expect(links[0]?.problem).toBeNull();
    expect(links[1]?.problem).toMatch(/bluesky channel link.*more than 100 characters/);
  });
});

describe("new link with a template and channels", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links/new");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("selects the channels of a template, lists the links, and counts them in the button", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics("Launch");
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("From template"));
    fireEvent.change(await screen.findByLabelText("Template"), { target: { value: "3" } });
    const bluesky = screen.getByLabelText(/^Bluesky/) as HTMLInputElement;
    const newsletter = screen.getByLabelText(/^Newsletter/) as HTMLInputElement;
    const print = screen.getByLabelText(/^Print \/ QR/) as HTMLInputElement;
    expect([bluesky.checked, newsletter.checked, print.checked]).toEqual([true, true, false]);
    // The values that the link gets, with {slug} filled in.
    expect(screen.getByText("utm_campaign=launch")).toBeTruthy();
    expect(previewShorts()).toEqual([
      "links.example.com/launch",
      "links.example.com/launch-bs",
      "links.example.com/launch-nl",
    ]);
    expect(
      screen.getByText(
        "https://example.com/post?utm_source=bluesky&utm_medium=social&utm_campaign=launch",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create 3 links" })).toBeTruthy();

    fireEvent.click(newsletter);
    expect(screen.getByRole("button", { name: "Create 2 links" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create 2 links" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const body = posted(calls) as Record<string, unknown>;
    expect(body.template).toBe(3);
    expect(body.channels).toEqual(["bluesky"]);
    expect(body.slug).toBe("Launch");
    expect(body).not.toHaveProperty("utm");
    expect(
      await screen.findByText("Made https://links.example.com/launch and 1 channel link."),
    ).toBeTruthy();
  });

  it("sends no template and no channels with None, and every UTM value as empty", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    expect(screen.queryByRole("group", { name: /Also make one link/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const body = posted(calls) as Record<string, unknown>;
    expect(body.utm).toEqual(NO_UTM);
    expect(body).not.toHaveProperty("template");
    expect(body).not.toHaveProperty("channels");
    expect(body).not.toHaveProperty("slug");
  });

  it("sends lowercase manual values and the chosen channels", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics("Launch");
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.input(await screen.findByLabelText("utm_source"), { target: { value: "News" } });
    fireEvent.input(screen.getByLabelText("utm_campaign"), { target: { value: " Spring " } });
    fireEvent.click(screen.getByLabelText(/^Print \/ QR/));
    expect(previewShorts()).toEqual(["links.example.com/launch", "links.example.com/launch-qr"]);
    fireEvent.click(screen.getByRole("button", { name: "Create 2 links" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const body = posted(calls) as Record<string, unknown>;
    expect(body.utm).toEqual({ ...NO_UTM, source: "news", campaign: "spring" });
    expect(body.channels).toEqual(["print"]);
    expect(body).not.toHaveProperty("template");
  });

  it("saves the manual values and the channels as a template", async () => {
    const { calls } = mockApi(
      routes({
        "POST /domains/1/utm-templates": (body: unknown) => ({
          status: 201,
          body: { template: { ...TEMPLATE, id: 4, ...(body as object) } },
        }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.input(await screen.findByLabelText("utm_medium"), { target: { value: "Social" } });
    fireEvent.input(screen.getByLabelText("utm_campaign"), { target: { value: "{slug}" } });
    fireEvent.click(screen.getByLabelText(/^Bluesky/));
    const reads = calls.filter(
      (c) => c.method === "GET" && c.path === "/domains/1/utm-templates",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    const dialog = await screen.findByRole("dialog", { name: "Save as template" });
    fireEvent.input(within(dialog).getByLabelText("Template name"), {
      target: { value: "Social post" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save template" }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === "POST" && c.path === "/domains/1/utm-templates")?.body,
      ).toEqual({
        name: "Social post",
        utm: { ...NO_UTM, medium: "social", campaign: "{slug}" },
        channels: ["bluesky"],
      }),
    );
    expect(await screen.findByText("Saved the template Social post.")).toBeTruthy();
    // The template list reads again, so the new template can be chosen.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === "GET" && c.path === "/domains/1/utm-templates").length,
      ).toBe(reads + 1),
    );
    expect(posted(calls)).toBeUndefined();
  });

  it("shows a random slug as {slug} in the list", async () => {
    mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("From template"));
    fireEvent.change(await screen.findByLabelText("Template"), { target: { value: "3" } });
    expect(previewShorts()).toEqual([
      "links.example.com/{slug}",
      "links.example.com/{slug}-bs",
      "links.example.com/{slug}-nl",
    ]);
    expect(screen.getByText(/stands for the random slug/)).toBeTruthy();
  });

  it("asks for a template in From template mode", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("From template"));
    const select = await screen.findByLabelText("Template");
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(select.getAttribute("aria-invalid")).toBe("true"));
    expect(screen.getAllByText("Choose a template, or choose None or Manual.")).toHaveLength(2);
    expect(posted(calls)).toBeUndefined();
  });

  it("refuses a channel slug that is too long before it sends", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics("a".repeat(98));
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.click(await screen.findByLabelText(/^Bluesky/));
    fireEvent.click(screen.getByRole("button", { name: "Create 2 links" }));
    const summary = await screen.findByRole("heading", { name: "There is a problem" });
    expect(
      within(summary.parentElement as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("#slug");
    expect(posted(calls)).toBeUndefined();
  });

  it("shows an error from the server at its field and in the error summary", async () => {
    mockApi(
      routes({
        "POST /domains/1/links": () => ({
          status: 409,
          body: {
            error: {
              code: "slug_taken",
              message: "The slug launch-bs of the bluesky channel link is taken.",
            },
          },
        }),
      }),
    );
    render(<App />);
    await fillBasics("Launch");
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.click(await screen.findByLabelText(/^Bluesky/));
    fireEvent.click(screen.getByRole("button", { name: "Create 2 links" }));
    const summary = await screen.findByRole("heading", { name: "There is a problem" });
    const item = within(summary.parentElement as HTMLElement).getByRole("link", {
      name: "The slug launch-bs of the bluesky channel link is taken.",
    });
    expect(item.getAttribute("href")).toBe("#slug");
    expect(screen.getByLabelText("Custom slug").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("slug-error")?.textContent).toContain("launch-bs");
  });

  it("explains a 429 for the write budget, and when it resets", async () => {
    mockApi(
      routes({
        "POST /domains/1/links": () => ({
          status: 429,
          headers: { "Retry-After": String(5 * 3600) },
          body: {
            error: {
              code: "budget_reached",
              message: "Today's write budget is used up. Try again after 00:00 UTC.",
            },
          },
        }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.click(await screen.findByLabelText(/^Bluesky/));
    fireEvent.click(screen.getByRole("button", { name: "Create 2 links" }));
    expect(
      await screen.findByText(
        "Today's write limit is reached. Links with channels count against it. It resets at 00:00 UTC, in about 5 hours. A link without channels can still be made now.",
      ),
    ).toBeTruthy();
  });

  it("says when there are no templates or channels yet", async () => {
    mockApi(
      routes({
        "GET /domains/1/utm-templates": () => ({ body: { templates: [], channels: [] } }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("From template"));
    expect(await screen.findByText(/This domain has no templates yet/)).toBeTruthy();
    expect(screen.getByText(/This domain has no channels yet/)).toBeTruthy();
  });
});

describe("edit a link in a group", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links/10");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says how many links share the destination, and has no template or channels", async () => {
    const main = link(10, "launch", { group_id: 77 });
    const members = ["bs", "ma", "nl", "li"].map((s, i) =>
      link(11 + i, `launch-${s}`, { group_id: 77, channel: s }),
    );
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/10": () => ({
        body: { link: main, group: { id: 77, links: [main, ...members] } },
      }),
    });
    render(<App />);
    const destination = await screen.findByLabelText("Long URL");
    expect(
      screen.getByText(
        "This link shares its destination with 4 other links. A change here changes all of them.",
      ),
    ).toBeTruthy();
    expect(destination.getAttribute("aria-describedby")).toBe("destination-hint");
    expect(screen.queryByLabelText("From template")).toBeNull();
    expect(screen.getByLabelText("None")).toBeTruthy();
    expect(screen.getByLabelText("Manual")).toBeTruthy();
    expect(screen.queryByRole("group", { name: /Also make one link/ })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Preview" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Links to create" })).toBeNull();
    // An edit needs no templates.
    expect(calls.some((c) => c.path.includes("utm-templates"))).toBe(false);
  });
});

describe("budget text", () => {
  it("uses the time of Retry-After, or the next 00:00 UTC", () => {
    const now = Date.parse("2026-12-01T22:30:00Z");
    const at = new ApiError(429, "budget_reached", "x", "2026-12-02T00:00:00.000Z");
    expect(budgetText(at, now)).toContain("in about 2 hours");
    const none = new ApiError(429, "budget_reached", "x");
    expect(budgetText(none, Date.parse("2026-12-01T23:50:00Z"))).toContain("in about 1 hour.");
  });
});
