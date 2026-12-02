import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeUtm } from "../../shared/utm";
import { CASE_CHANNELS, CHANNEL_LINK_CASES } from "../../test/fixtures/channel-links";
import { ApiError, clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { budgetText, healthBadge, previewLinks, safetyBadge } from "../src/links";
import { goTo, liveRegionText, ME, mockApi } from "./helpers";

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

describe("redirect rules of a new link (Task 6)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links/new");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("sends no rule that was not set, and the status code and query mode always", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const body = posted(calls) as Record<string, unknown>;
    expect(body.status_code).toBe(301);
    expect(body.query_mode).toBe("pass");
    for (const key of [
      "expires_at",
      "max_clicks",
      "password",
      "preview",
      "path_passthrough",
      "targeting",
    ]) {
      expect(body, key).not.toHaveProperty(key);
    }
  });

  it("saves the status code, the query string, preview, and path passthrough", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    const statuses = screen.getByRole("group", { name: "Status code" });
    expect(
      within(statuses)
        .getAllByRole("radio")
        .map((r) => r.closest("label")?.textContent),
    ).toEqual([
      "301Permanent",
      "302Temporary",
      "307Temporary, keeps the request method",
      "308Permanent, keeps the request method",
    ]);
    fireEvent.click(within(statuses).getByLabelText(/^308/));
    fireEvent.click(screen.getByLabelText("Drop"));
    fireEvent.click(screen.getByLabelText("Preview page (~)"));
    fireEvent.click(screen.getByLabelText("Path passthrough"));
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    expect(posted(calls)).toMatchObject({
      status_code: 308,
      query_mode: "drop",
      preview: true,
      path_passthrough: true,
    });
  });

  it("sends the expiry in UTC, read in the browser's time zone, and shows it in UTC", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("On a date"));
    const input = (await screen.findByLabelText("Expires on")) as HTMLInputElement;
    expect(input.type).toBe("datetime-local");
    expect(document.getElementById("expires-at-hint")?.textContent).toContain(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    fireEvent.input(input, { target: { value: "2099-01-31T23:59" } });
    const utc = new Date(2099, 0, 31, 23, 59).toISOString();
    expect(utc.endsWith("Z")).toBe(true);
    const shown = document.getElementById("expires-at-utc")?.textContent ?? "";
    expect(shown).toMatch(/^In UTC: [A-Z][a-z]{2} \d{1,2}, 2099, \d{2}:\d{2} UTC\./);
    expect(input.getAttribute("aria-describedby")).toBe("expires-at-hint expires-at-utc");
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    expect((posted(calls) as Record<string, unknown>).expires_at).toBe(utc);
  });

  it("refuses an expiry in the past and an empty one before it sends", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("On a date"));
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(
      await screen.findAllByText("Choose the date and time when the link expires."),
    ).toHaveLength(2);
    fireEvent.input(screen.getByLabelText("Expires on"), {
      target: { value: "2020-01-01T10:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(
      await screen.findAllByText("The expiry must be at least 1 minute in the future."),
    ).toHaveLength(2);
    expect(screen.getByLabelText("Expires on").getAttribute("aria-invalid")).toBe("true");
    expect(posted(calls)).toBeUndefined();
  });

  it("saves a click limit, with the note on small limits", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("After a number of clicks"));
    const input = await screen.findByLabelText("Click limit");
    expect(input.getAttribute("inputmode")).toBe("numeric");
    expect(document.getElementById("max-clicks-note")?.textContent).toBe(
      "Small limits are approximate: requests at the same moment can pass the limit. Bots and link previews do not get the destination of a link with a click limit. When the click limit of the day or the write budget is reached, this link stops until 00:00 UTC.",
    );
    expect(input.getAttribute("aria-describedby")).toContain("max-clicks-note");
    fireEvent.input(input, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(
      await screen.findAllByText("The click limit is a whole number from 1 to 1,000,000,000."),
    ).toHaveLength(2);
    fireEvent.input(input, { target: { value: "1,000" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const body = posted(calls) as Record<string, unknown>;
    expect(body.max_clicks).toBe(1000);
    expect(body).not.toHaveProperty("expires_at");
  });

  it("takes a new password with Show, autocomplete new-password, and the Free plan note", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("Password"));
    const input = (await screen.findByLabelText("Link password")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("new-password");
    const show = screen.getByRole("button", { name: "Show password" });
    expect(show.getAttribute("aria-pressed")).toBe("false");
    fireEvent.input(input, { target: { value: "too short" } });
    fireEvent.click(show);
    expect(show.getAttribute("aria-pressed")).toBe("true");
    const shown = screen.getByLabelText("Link password") as HTMLInputElement;
    expect(shown.type).toBe("text");
    expect(shown.value).toBe("too short");
    expect(
      screen.getByText(/Cloudflare can refuse some password checks because of CPU time/),
    ).toBeTruthy();
    expect(
      screen.getByText(/We recommend the Workers Paid plan for links with a password/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findAllByText("Link password: Use at least 12 characters.")).toHaveLength(
      2,
    );
    expect(posted(calls)).toBeUndefined();
    fireEvent.input(shown, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    expect((posted(calls) as Record<string, unknown>).password).toBe("correct horse battery");
    // The password is in no live region of the page.
    expect(document.querySelector('[role="status"]')?.textContent ?? "").not.toContain(
      "correct horse",
    );
  });

  it("has no Free plan note with the Paid plan values", async () => {
    mockApi(routes({ "GET /me": () => ({ body: { ...ME, freePlanValues: false } }) }));
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByLabelText("Password"));
    await screen.findByLabelText("Link password");
    expect(screen.queryByText(/Cloudflare can refuse some password checks/)).toBeNull();
  });

  it("saves targeting rules and a split", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByRole("button", { name: "Add targeting rule (country, device)" }));
    const rule = await screen.findByRole("group", { name: /^Rule 1/ });
    fireEvent.input(within(rule).getByLabelText("Countries"), { target: { value: "de, at" } });
    fireEvent.click(within(rule).getByLabelText("Mobile"));
    fireEvent.input(within(rule).getByLabelText("Destination"), {
      target: { value: "https://example.com/de" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add A/B split" }));
    const variant = await screen.findByRole("group", { name: /^Variant 2/ });
    fireEvent.input(within(variant).getByLabelText("Destination"), {
      target: { value: "https://example.com/b" },
    });
    fireEvent.input(within(variant).getByLabelText("Weight"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(posted(calls)).toBeTruthy());
    const t = (posted(calls) as { targeting: { rules: unknown[]; split: unknown[] } }).targeting;
    expect(t.rules).toEqual([
      {
        id: expect.stringMatching(/^r[a-z0-9]{3}$/),
        countries: ["DE", "AT"],
        devices: ["mobile"],
        destination: "https://example.com/de",
      },
    ]);
    expect(t.split).toEqual([
      { id: expect.stringMatching(/^v[a-z0-9]{3}$/), weight: 50, destination: null },
      {
        id: expect.stringMatching(/^v[a-z0-9]{3}$/),
        weight: 30,
        destination: "https://example.com/b",
      },
    ]);
  });

  it("names a bad rule in the error summary and at its field, and sends nothing", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await fillBasics(null);
    const add = screen.getByRole("button", { name: "Add targeting rule (country, device)" });
    for (const countries of ["DE", "FR", "Germany"]) {
      fireEvent.click(add);
      const n = document.querySelectorAll(".rule-item").length;
      const rule = await screen.findByRole("group", { name: new RegExp(`^Rule ${n}`) });
      fireEvent.input(within(rule).getByLabelText("Countries"), { target: { value: countries } });
      fireEvent.input(within(rule).getByLabelText("Destination"), {
        target: { value: "https://example.com/x" },
      });
    }
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const summary = await screen.findByRole("heading", { name: "There is a problem" });
    const item = within(summary.parentElement as HTMLElement).getByRole("link", {
      name: "Rule 3: a country is a two-letter code, for example DE.",
    });
    expect(item.getAttribute("href")).toBe("#rule-2-countries");
    fireEvent.click(item);
    expect(document.activeElement?.id).toBe("rule-2-countries");
    const field = document.getElementById("rule-2-countries") as HTMLInputElement;
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("rule-2-countries-error")?.textContent).toContain("Rule 3");
    expect(posted(calls)).toBeUndefined();

    // A rule without a destination names the rule too.
    fireEvent.input(field, { target: { value: "DE" } });
    fireEvent.input(document.getElementById("rule-0-destination") as HTMLInputElement, {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findAllByText("Rule 1: Type a destination URL.")).toHaveLength(2);
  });

  it("shows an error of the server at the field that it names", async () => {
    mockApi(
      routes({
        "POST /domains/1/links": () => ({
          status: 400,
          body: {
            error: {
              code: "invalid_targeting",
              field: "targeting.rules.1.countries.0",
              message: "Rule 2: a country is a two-letter code, for example DE.",
            },
          },
        }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    const add = screen.getByRole("button", { name: "Add targeting rule (country, device)" });
    for (const n of [1, 2]) {
      fireEvent.click(add);
      const rule = await screen.findByRole("group", { name: new RegExp(`^Rule ${n}`) });
      fireEvent.input(within(rule).getByLabelText("Countries"), { target: { value: "DE" } });
      fireEvent.input(within(rule).getByLabelText("Destination"), {
        target: { value: "https://example.com/x" },
      });
    }
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const summary = await screen.findByRole("heading", { name: "There is a problem" });
    expect(
      within(summary.parentElement as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("#rule-1-countries");
    expect(document.getElementById("rule-1-countries")?.getAttribute("aria-invalid")).toBe("true");
  });
});

describe("redirect rules of a link that exists (Task 6)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links/10");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const LIMITED = link(10, "launch", {
    expires_at: "2099-01-31T23:59:00.000Z",
    max_clicks: 100,
    counted_clicks: 37,
    has_password: true,
    preview: false,
    path_passthrough: true,
    targeting: {
      rules: [{ id: "de", countries: ["DE"], devices: [], destination: "https://example.com/de" }],
      split: [],
    },
    active: true,
    inactive_reason: null,
  });

  function editRoutes(
    linkValue: Record<string, unknown>,
    lock: unknown,
    extra: Record<string, Parameters<typeof mockApi>[0][string]> = {},
  ) {
    return {
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/10": () => ({
        body: { link: linkValue, group: null, password_lock: lock },
      }),
      "PATCH /domains/1/links/10": () => ({ body: { link: linkValue } }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      ...extra,
    };
  }

  const patched = (calls: { method: string; body: unknown }[]) =>
    calls.find((c) => c.method === "PATCH")?.body as Record<string, unknown> | undefined;

  it("shows a link with a date and a limit, and sends no rule that did not change", async () => {
    const { calls } = mockApi(
      editRoutes(LIMITED, { locked_until: null, fails: 2, daily_limit: false }),
    );
    render(<App />);
    const both = (await screen.findByLabelText(
      "On a date or after a number of clicks",
    )) as HTMLInputElement;
    expect(both.checked).toBe(true);
    expect((screen.getByLabelText("Expires on") as HTMLInputElement).value).toBe(
      localInput("2099-01-31T23:59:00.000Z"),
    );
    expect((screen.getByLabelText("Click limit") as HTMLInputElement).value).toBe("100");
    expect(
      screen.getByText("37 of 100 clicks are counted. A new limit keeps this count."),
    ).toBeTruthy();
    expect(screen.getByText("A password is set. It is never shown.")).toBeTruthy();
    expect(screen.queryByLabelText("Link password")).toBeNull();
    expect(screen.getByText(/2 wrong passwords in a row/)).toBeTruthy();
    expect((screen.getByLabelText("Path passthrough") as HTMLInputElement).checked).toBe(true);
    expect(
      (
        within(screen.getByRole("group", { name: /^Rule 1/ })).getByLabelText(
          "Countries",
        ) as HTMLInputElement
      ).value,
    ).toBe("DE");
    fireEvent.click(screen.getByRole("button", { name: "Save link" }));
    await waitFor(() => expect(patched(calls)).toBeTruthy());
    const body = patched(calls) as Record<string, unknown>;
    for (const key of [
      "expires_at",
      "max_clicks",
      "password",
      "preview",
      "path_passthrough",
      "targeting",
    ]) {
      expect(body, key).not.toHaveProperty(key);
    }
  });

  it("removes rules with null, and changes the limit and the password", async () => {
    const { calls } = mockApi(
      editRoutes(LIMITED, { locked_until: null, fails: 0, daily_limit: false }),
    );
    render(<App />);
    fireEvent.click(await screen.findByLabelText("After a number of clicks"));
    fireEvent.input(screen.getByLabelText("Click limit"), { target: { value: "200" } });
    fireEvent.click(screen.getByLabelText("Path passthrough"));
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    const input = await screen.findByLabelText("Link password");
    fireEvent.input(input, { target: { value: "a brand new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save link" }));
    await waitFor(() => expect(patched(calls)).toBeTruthy());
    expect(patched(calls)).toMatchObject({
      expires_at: null,
      max_clicks: 200,
      password: "a brand new password",
      path_passthrough: false,
      targeting: null,
    });
  });

  it("removes the password with Remove password", async () => {
    const { calls } = mockApi(editRoutes(LIMITED, null));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove password" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("rule-password"));
    expect((screen.getByLabelText("Password") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/The password is removed when you save/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save link" }));
    await waitFor(() => expect(patched(calls)).toBeTruthy());
    expect((patched(calls) as Record<string, unknown>).password).toBeNull();
  });

  it("shows the lock and unlocks the password form with Unlock now", async () => {
    const until = "2026-12-02T14:05:00.000Z";
    const { calls } = mockApi(
      editRoutes(
        LIMITED,
        { locked_until: until, fails: 5, daily_limit: false },
        {
          "POST /domains/1/links/10/unlock": () => ({
            body: {
              link: LIMITED,
              password_lock: { locked_until: null, fails: 0, daily_limit: false },
            },
          }),
        },
      ),
    );
    render(<App />);
    expect(await screen.findByText(/The password form is locked/)).toBeTruthy();
    expect(screen.getByText(/until Dec 2, 14:05 UTC, after 5 wrong passwords/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unlock now" }));
    const done = await screen.findByText(
      "The password form is unlocked. Visitors can type the password again.",
    );
    await waitFor(() => expect(document.activeElement).toBe(done));
    const post = calls.find((c) => c.path === "/domains/1/links/10/unlock");
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({});
    // Unlock is its own request: the link is not saved.
    expect(patched(calls)).toBeUndefined();
  });

  it("says when the password form is locked for the rest of the day (review S1)", async () => {
    mockApi(
      editRoutes(LIMITED, {
        locked_until: "2026-12-03T00:00:00.000Z",
        fails: 2,
        daily_limit: true,
      }),
    );
    render(<App />);
    expect(await screen.findByText(/The password form is locked/)).toBeTruthy();
    expect(
      // The day of the count is the UTC day, as the end of the lock: never "today".
      screen.getByText(
        /until Dec 3, 00:00 UTC, after 100 tries since 00:00 UTC that were not the right/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/wrong passwords in a row/)).toBeNull();
    expect(screen.getByRole("button", { name: "Unlock now" })).toBeTruthy();
  });

  it("says that an expired link expired, and keeps its expiry when it is not changed", async () => {
    const expired = {
      ...LIMITED,
      expires_at: "2026-01-31T23:59:00.000Z",
      max_clicks: null,
      inactive_reason: "expired",
      active: false,
    };
    const { calls } = mockApi(editRoutes(expired, null));
    render(<App />);
    expect(await screen.findByText(/This link expired on Jan 31, 2026, 23:59 UTC\./)).toBeTruthy();
    expect((screen.getByLabelText("On a date") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save link" }));
    await waitFor(() => expect(patched(calls)).toBeTruthy());
    expect(patched(calls)).not.toHaveProperty("expires_at");
  });
});

/** The value of a datetime-local input for an ISO time, in the time zone of the test. */
function localInput(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

describe("destination checks: link health and Safe Browsing (Task 10)", () => {
  const AT = "2026-12-01T06:47:00.000Z";
  const HOUR = 60 * 60_000;
  const KEY_ME = { ...ME, linkHealth: true, safeBrowsing: true };
  const CHECKED = link(10, "launch", {
    expires_at: null,
    max_clicks: null,
    counted_clicks: 0,
    has_password: false,
    preview: false,
    path_passthrough: false,
    targeting: null,
    active: true,
    inactive_reason: null,
    health: { status: "ok", code: 200, hops: 0, reason: null, checked_at: AT },
    safety: { status: "ok", threat: null, checked_at: AT },
  });

  function editRoutes(me: unknown, linkValue: Record<string, unknown>, extra = {}) {
    return {
      "GET /me": () => ({ body: me }),
      "GET /domains/1/links/10": () => ({
        body: { link: linkValue, group: null, password_lock: null },
      }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
      ...extra,
    };
  }

  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("words every health status and every Safe Browsing result, never with a color alone", () => {
    const h = (o: Record<string, unknown>) =>
      healthBadge({
        status: null,
        code: null,
        hops: null,
        reason: null,
        checked_at: null,
        ...o,
      } as never);
    expect(h({})).toEqual({ text: "Link health: not checked yet", tone: "neutral" });
    expect(h({ status: "ok", code: 200, hops: 0 })).toEqual({
      text: "200 OK · no redirect chain",
      tone: "ok",
    });
    expect(h({ status: "ok", code: 204, hops: 2 }).text).toBe("204 No Content · 2 redirects");
    expect(h({ status: "ok", code: 200, hops: 1 }).text).toBe("200 OK · 1 redirect");
    expect(h({ status: "failing", code: 404, hops: 0 })).toEqual({
      text: "Failing: 404 Not Found (one failed check)",
      tone: "warn",
    });
    expect(h({ status: "broken", code: 410 })).toEqual({ text: "Broken: 410 Gone", tone: "warn" });
    expect(h({ status: "broken", reason: "timeout" }).text).toBe(
      "Broken: no answer within 5 seconds",
    );
    expect(h({ status: "unknown", code: 403 }).text).toBe("Health unknown: 403 Forbidden");
    expect(h({ status: "unknown", reason: "own_host" }).text).toBe(
      "Health unknown: a host of this install",
    );
    expect(h({ status: "unknown", code: 599 }).text).toBe("Health unknown: 599");

    const now = Date.parse(AT);
    const sb = (o: Record<string, unknown>) =>
      safetyBadge({ status: null, threat: null, checked_at: null, ...o } as never, now);
    expect(sb({})).toEqual({ text: "Safe Browsing: not checked yet", tone: "neutral" });
    expect(sb({ status: "ok", checked_at: AT })).toEqual({
      text: "Safe Browsing: no match",
      tone: "ok",
    });
    const later = new Date(now + HOUR).toISOString();
    expect(sb({ status: "flagged", threat: "SOCIAL_ENGINEERING", valid_until: later })).toEqual({
      text: "Safe Browsing: may be unsafe (suspected phishing (social engineering))",
      tone: "danger",
    });
    // Google's answer is no longer valid, or the flag has no validity: no threat type.
    for (const validUntil of [new Date(now).toISOString(), null, undefined, "nonsense"]) {
      expect(
        sb({ status: "flagged", threat: "SOCIAL_ENGINEERING", valid_until: validUntil }),
      ).toEqual({
        text: "Safe Browsing: flagged at the last check, a new check is due",
        tone: "warn",
      });
    }
    const young = new Date(now - 23 * HOUR).toISOString();
    const old = new Date(now - 25 * HOUR).toISOString();
    expect(sb({ status: "pending", checked_at: young }).text).toBe(
      "Safe Browsing: not checked yet",
    );
    expect(sb({ status: "pending", checked_at: old })).toEqual({
      text: "Safe Browsing: not checked for more than 24 hours",
      tone: "warn",
    });
    // Never "safe" or "clean".
    for (const b of [sb({ status: "ok" }), sb({})]) expect(b.text).not.toMatch(/clean|: safe/i);
  });

  it("shows the stored results under the destination, with their times, and queues a check", async () => {
    goTo("/admin/links/10");
    const { calls } = mockApi(
      editRoutes(KEY_ME, CHECKED, {
        "POST /domains/1/links/10/check": () => ({
          body: { queued: true, health: true, safety: true },
        }),
      }),
    );
    render(<App />);
    const list = await screen.findByRole("list", { name: "Destination checks" });
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "200 OK · no redirect chain",
      "Safe Browsing: no match",
    ]);
    expect(
      screen.getByText(
        "Link health checked Dec 1, 06:47 UTC. Safe Browsing checked Dec 1, 06:47 UTC.",
      ),
    ).toBeTruthy();
    // Nothing is asked when the field loses focus.
    const field = screen.getByLabelText("Long URL");
    fireEvent.blur(field);
    expect(calls.some((c) => c.path.includes("/check"))).toBe(false);
    // The status region is in the page before the result.
    const status = list
      .closest(".destination-check")
      ?.querySelector('[role="status"]') as HTMLElement;
    expect(status.textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Check on the next run" }));
    await waitFor(() => expect(status.textContent).toBe("Queued for the next run (06:47 UTC)."));
    const sent = calls.filter((c) => c.path === "/domains/1/links/10/check");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("POST");
    expect(liveRegionText()).toContain("Queued for the next run (06:47 UTC).");
    // A queue is not a save.
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    // A new destination in the field: the results are for the saved one.
    fireEvent.input(field, { target: { value: "https://example.com/new" } });
    expect(screen.getByText(/These results are for the saved destination\./)).toBeTruthy();
  });

  it("says that a link of an app is not checked until a person saves it (Q182)", async () => {
    goTo("/admin/links/10");
    mockApi(
      editRoutes(
        KEY_ME,
        { ...CHECKED, app_hold: true },
        {
          "POST /domains/1/links/10/check": () => ({
            body: { queued: true, health: true, safety: true },
          }),
        },
      ),
    );
    render(<App />);
    expect(await screen.findByText("Made by an app. Not checked until you save it.")).toBeTruthy();
    // "Check on the next run" ends the hold.
    fireEvent.click(screen.getByRole("button", { name: "Check on the next run" }));
    await waitFor(() =>
      expect(screen.queryByText("Made by an app. Not checked until you save it.")).toBeNull(),
    );
    cleanup();
    // A link of a person, and LINK_HEALTH off: no note.
    for (const [me, value] of [
      [KEY_ME, { ...CHECKED, app_hold: false }],
      [
        { ...KEY_ME, linkHealth: false },
        { ...CHECKED, app_hold: true },
      ],
    ] as const) {
      goTo("/admin/links/10");
      mockApi(editRoutes(me, value));
      render(<App />);
      // The checks of the saved link are on the page.
      await screen.findByRole("list", { name: "Destination checks" });
      expect(screen.queryByText(/Made by an app/)).toBeNull();
      cleanup();
    }
  });

  it("sends the destination that the page shows, and reads the link again when the server says that it changed (R2)", async () => {
    goTo("/admin/links/10");
    // An app moves the link after the page was loaded: the second read has its destination.
    let reads = 0;
    const moved = { ...CHECKED, destination: "https://evil.example/?k=1", app_hold: true };
    const { calls } = mockApi(
      editRoutes(KEY_ME, CHECKED, {
        "GET /domains/1/links/10": () => {
          reads += 1;
          return {
            body: { link: reads === 1 ? CHECKED : moved, group: null, password_lock: null },
          };
        },
        "POST /domains/1/links/10/check": (body: unknown) =>
          (body as { destination: string }).destination === moved.destination
            ? { body: { queued: true, health: true, safety: true } }
            : {
                status: 409,
                body: { error: { code: "destination_changed", message: "It changed." } },
              },
      }),
    );
    render(<App />);
    const field = (await screen.findByLabelText("Long URL")) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe(CHECKED.destination));
    const button = screen.getByRole("button", { name: "Check on the next run" });
    fireEvent.click(button);
    const status = button
      .closest(".destination-check")
      ?.querySelector('[role="status"]') as HTMLElement;
    await waitFor(() =>
      expect(status.textContent).toMatch(/^Not queued\. The destination of this link changed/),
    );
    // The request named the destination of the page, and nothing else.
    const sent = calls.filter((c) => c.path === "/domains/1/links/10/check");
    expect(sent.map((c) => c.body)).toEqual([{ destination: CHECKED.destination }]);
    // The form now shows the link as it is, with the note of the hold.
    await waitFor(() => expect(field.value).toBe(moved.destination));
    expect(reads).toBe(2);
    expect(await screen.findByText("Made by an app. Not checked until you save it.")).toBeTruthy();
    // The person read it and asks again: now it is queued.
    fireEvent.click(screen.getByRole("button", { name: "Check on the next run" }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === "/domains/1/links/10/check").map((c) => c.body),
      ).toEqual([{ destination: CHECKED.destination }, { destination: moved.destination }]),
    );
  });

  it("shows no health badge and no button with LINK_HEALTH off and no key", async () => {
    goTo("/admin/links/10");
    mockApi(editRoutes({ ...ME, linkHealth: false, safeBrowsing: false }, CHECKED));
    render(<App />);
    await screen.findByLabelText("Long URL");
    expect(screen.queryByRole("list", { name: "Destination checks" })).toBeNull();
    expect(screen.queryByText("200 OK · no redirect chain")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check on the next run" })).toBeNull();
  });

  it("shows only Safe Browsing with LINK_HEALTH off and a key", async () => {
    goTo("/admin/links/10");
    mockApi(editRoutes({ ...ME, linkHealth: false, safeBrowsing: true }, CHECKED));
    render(<App />);
    const list = await screen.findByRole("list", { name: "Destination checks" });
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Safe Browsing: no match",
    ]);
    expect(screen.getByRole("button", { name: "Check on the next run" })).toBeTruthy();
  });

  it("shows the red warning with Google's line for a flagged link", async () => {
    goTo("/admin/links/10");
    mockApi(
      editRoutes(KEY_ME, {
        ...CHECKED,
        safety: {
          status: "flagged",
          threat: "MALWARE",
          checked_at: AT,
          valid_until: "2099-01-01T00:00:00.000Z",
        },
      }),
    );
    render(<App />);
    expect(await screen.findByText("This link may be unsafe.")).toBeTruthy();
    expect(screen.getByText(/as suspected malware\./)).toBeTruthy();
    expect(screen.getByText("Safe Browsing: may be unsafe (suspected malware)").className).toBe(
      "badge danger",
    );
    expect(
      screen.getByRole("link", { name: "Advisory provided by Google" }).getAttribute("href"),
    ).toBe("https://developers.google.com/safe-browsing/v4/advisory");
    expect(
      screen.getByRole("link", { name: "Learn more about malware" }).getAttribute("href"),
    ).toBe("https://developers.google.com/search/docs/monitor-debug/security/malware");
  });

  it("says when a new link is checked, and asks nothing while the URL is typed", async () => {
    goTo("/admin/links/new");
    const { calls } = mockApi(routes({ "GET /me": () => ({ body: KEY_ME }) }));
    render(<App />);
    expect(
      await screen.findByText(
        "Safe Browsing checks the destination when you save. Link health checks it in the next checks run (06:47 UTC).",
      ),
    ).toBeTruthy();
    const field = screen.getByLabelText("Long URL");
    fireEvent.input(field, { target: { value: "https://example.com/post" } });
    fireEvent.blur(field);
    expect(calls.some((c) => c.path.includes("check") && !c.path.includes("slug-check"))).toBe(
      false,
    );
    expect(screen.queryByRole("button", { name: "Check on the next run" })).toBeNull();
  });

  it("says Checked in the next checks run for a new link without a key", async () => {
    goTo("/admin/links/new");
    mockApi(routes({ "GET /me": () => ({ body: { ...ME, linkHealth: true } }) }));
    render(<App />);
    expect(await screen.findByText("Checked in the next checks run (06:47 UTC).")).toBeTruthy();
  });

  it("shows a refused save (422) at the destination field, with Google's links", async () => {
    goTo("/admin/links/new");
    mockApi(
      routes({
        "GET /me": () => ({ body: KEY_ME }),
        "POST /domains/1/links": () => ({
          status: 422,
          body: {
            error: {
              code: "unsafe_destination",
              message:
                "This destination may be unsafe (suspected malware). Advisory provided by Google.",
              field: "destination",
              threat: "MALWARE",
            },
          },
        }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const field = screen.getByLabelText("Long URL");
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    const errorId = (field.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .find((id) => id.endsWith("-error")) as string;
    expect(document.getElementById(errorId)?.textContent).toBe(
      "Error: This destination may be unsafe (suspected malware).",
    );
    expect(screen.getByText(/Not saved\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Advisory provided by Google" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Learn more about malware" })).toBeTruthy();
    // The error summary names the problem and links to the field.
    expect(
      screen.getByRole("link", { name: "This destination may be unsafe (suspected malware)." }),
    ).toBeTruthy();
  });

  it("shows a refused destination of a targeting rule at the rule's field", async () => {
    goTo("/admin/links/new");
    mockApi(
      routes({
        "GET /me": () => ({ body: KEY_ME }),
        "POST /domains/1/links": () => ({
          status: 422,
          body: {
            error: {
              code: "unsafe_destination",
              message:
                "The destination of this targeting rule may be unsafe (suspected phishing (social engineering)). Advisory provided by Google.",
              field: "targeting.rules.0.destination",
              threat: "SOCIAL_ENGINEERING",
            },
          },
        }),
      }),
    );
    render(<App />);
    await fillBasics(null);
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(
      await screen.findByRole("link", {
        name: /The destination of this targeting rule may be unsafe/,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: /Learn more about phishing/ })).toBeTruthy();
  });
});
