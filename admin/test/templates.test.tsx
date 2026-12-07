import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { keyFromName } from "../src/screens/Templates";
import { goTo, ME, memberMe, mockApi } from "./helpers";

const NOW = "2026-12-01T00:00:00.000Z";

const BLUESKY = {
  key: "bluesky",
  name: "Bluesky",
  source: "bluesky",
  medium: "social",
  suffix: "bs",
  position: 0,
  created_at: NOW,
};
const PRINT = {
  key: "print",
  name: "Print / QR",
  source: "print",
  medium: null,
  suffix: "qr",
  position: 1,
  created_at: NOW,
};
const LAUNCH = {
  id: 3,
  name: "Launch",
  utm: {
    source: "newsletter",
    medium: "email",
    campaign: "{slug}",
    term: null,
    content: null,
    extra: { ref: "clck" },
  },
  channels: ["bluesky"],
  created_at: NOW,
  updated_at: NOW,
};

function routes(
  data: { templates: unknown[]; channels: unknown[] } = {
    templates: [LAUNCH],
    channels: [BLUESKY, PRINT],
  },
  me: unknown = ME,
) {
  return {
    "GET /me": () => ({ body: me }),
    "GET /domains/1/utm-templates": () => ({ body: data }),
    "GET /domains/1/sites": () => ({ body: { sites: [] } }),
  };
}

/** An input of the channel form ("Add a channel" or "Edit the channel …"). */
const input = (label: string | RegExp) =>
  within(screen.getByRole("form", { name: /channel/ })).getByLabelText(label) as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });

describe("UTM templates and channels screen", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/templates");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists the channels and the templates of the active domain", async () => {
    mockApi(routes());
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "UTM templates" })).toBeTruthy();
    const channels = await screen.findByRole("region", { name: "Channels" });
    expect(within(channels).getByRole("cell", { name: "Bluesky" })).toBeTruthy();
    expect(within(channels).getByText("bluesky / social")).toBeTruthy();
    expect(within(channels).getByText("-bs")).toBeTruthy();
    // A channel without a medium shows its source only (the key is print too).
    const print = within(channels).getByRole("cell", { name: "Print / QR" }).closest("tr");
    expect(within(print as HTMLElement).getAllByRole("cell", { name: "print" })).toHaveLength(2);
    const templates = screen.getByRole("region", { name: "Templates" });
    expect(within(templates).getByRole("cell", { name: "Launch" })).toBeTruthy();
    expect(within(templates).getByText("utm_campaign={slug}")).toBeTruthy();
    expect(within(templates).getByText("ref=clck")).toBeTruthy();
    // The channel list of a template shows the names of its channels.
    const row = within(templates)
      .getByRole("cell", { name: "Launch" })
      .closest("tr") as HTMLElement;
    expect(within(row).getByRole("cell", { name: "Bluesky" })).toBeTruthy();
    expect(screen.getByText(/to use the slug of the link/)).toBeTruthy();
  });

  it("sends a new channel with lowercase source and medium, and a key from its name", async () => {
    const { calls } = mockApi({
      ...routes({ templates: [], channels: [] }),
      "POST /domains/1/channels": (body) => ({
        status: 201,
        body: { channel: { ...(body as object), position: 0, created_at: NOW } },
      }),
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Add a channel" });
    type(input("Name"), "Blue Sky");
    // The key follows the name until it is typed.
    expect(input("Key").value).toBe("blue-sky");
    type(input("utm_source"), " BlueSky ");
    type(input("utm_medium (optional)"), "Social");
    type(input("Slug ending"), "bs");
    expect(screen.getByText("utm_source “BlueSky” will be saved as “bluesky”.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        key: "blue-sky",
        name: "Blue Sky",
        source: "bluesky",
        medium: "social",
        suffix: "bs",
      }),
    );
    expect(await screen.findByText("Added the channel Blue Sky.")).toBeTruthy();
  });

  it("sends a new template with lowercase values, its custom parameters, and its channels", async () => {
    const { calls } = mockApi({
      ...routes({ templates: [], channels: [BLUESKY, PRINT] }),
      "POST /domains/1/utm-templates": (body) => ({
        status: 201,
        body: { template: { id: 9, ...(body as object), created_at: NOW, updated_at: NOW } },
      }),
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Add a template" });
    const form = screen.getByRole("form", { name: "Add a template" });
    type(within(form).getByLabelText("Name"), "Article launch");
    type(within(form).getByLabelText("utm_source"), "News");
    type(within(form).getByLabelText("utm_campaign"), "{Slug}");
    fireEvent.click(within(form).getByRole("button", { name: "Add a custom parameter" }));
    type(within(form).getByLabelText("Parameter name 1"), "Ref");
    type(within(form).getByLabelText("Parameter value 1"), "CLCK");
    fireEvent.click(within(form).getByLabelText(/Print \/ QR/));
    fireEvent.click(within(form).getByLabelText(/Bluesky/));
    fireEvent.click(within(form).getByRole("button", { name: "Add template" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        name: "Article launch",
        utm: {
          source: "news",
          medium: null,
          campaign: "{slug}",
          term: null,
          content: null,
          extra: { ref: "clck" },
        },
        // In the order of the channels, not of the clicks.
        channels: ["bluesky", "print"],
      }),
    );
  });

  it("shows an error from the server at its field and in the error summary", async () => {
    const { calls } = mockApi({
      ...routes(),
      "POST /domains/1/channels": () => ({
        status: 409,
        body: {
          error: {
            code: "channel_suffix_taken",
            message: "Another channel of this domain has this slug ending.",
          },
        },
      }),
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Add a channel" });
    type(input("Name"), "Bluesky two");
    type(input("utm_source"), "bluesky");
    type(input("Slug ending"), "bs");
    fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
    const summary = await screen.findByRole("heading", { name: "There is a problem" });
    const link = within(summary.parentElement as HTMLElement).getByRole("link", {
      name: "Another channel of this domain has this slug ending.",
    });
    expect(link.getAttribute("href")).toBe("#channel-suffix");
    const suffix = input("Slug ending");
    expect(suffix.getAttribute("aria-invalid")).toBe("true");
    expect(suffix.getAttribute("aria-describedby")).toContain("channel-suffix-error");
    expect(document.getElementById("channel-suffix-error")?.textContent).toContain(
      "Another channel of this domain has this slug ending.",
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("checks the rules in the form first, at the field", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await screen.findByRole("heading", { name: "Add a template" });
    const form = screen.getByRole("form", { name: "Add a template" });
    type(within(form).getByLabelText("Name"), "Bad");
    type(within(form).getByLabelText("utm_campaign"), "{title}");
    fireEvent.click(within(form).getByRole("button", { name: "Add template" }));
    const campaign = within(form).getByLabelText("utm_campaign");
    await waitFor(() => expect(campaign.getAttribute("aria-invalid")).toBe("true"));
    expect(within(form).getAllByText("Only {slug} can be in braces.").length).toBe(2);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("asks before it deletes a channel or a template", async () => {
    const { calls } = mockApi({
      ...routes(),
      "DELETE /domains/1/channels/bluesky": () => ({ status: 204 }),
      "DELETE /domains/1/utm-templates/3": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Bluesky" }));
    expect(
      await screen.findByRole("heading", { name: "Delete the channel Bluesky?" }),
    ).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete channel" }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.method === "DELETE" && c.path === "/domains/1/channels/bluesky"),
      ).toBe(true),
    );
    // The row and its Delete button are gone: the focus goes to the channel table, not to the
    // page.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("region", { name: "Channel list" })),
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete Launch" }));
    expect(
      await screen.findByRole("heading", { name: "Delete the template Launch?" }),
    ).toBeTruthy();
    expect(calls.some((c) => c.path === "/domains/1/utm-templates/3")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.some((c) => c.path === "/domains/1/utm-templates/3")).toBe(false);
  });

  it("keeps the key of an existing channel: read only, and not in the change", async () => {
    const { calls } = mockApi({
      ...routes(),
      "PATCH /domains/1/channels/bluesky": (body) => ({
        body: { channel: { ...BLUESKY, ...(body as object) } },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Bluesky" }));
    expect(await screen.findByRole("heading", { name: "Edit the channel Bluesky" })).toBeTruthy();
    const key = input("Key");
    expect(key.value).toBe("bluesky");
    expect(key.readOnly).toBe(true);
    expect(screen.getByText(/The key cannot change/)).toBeTruthy();
    type(input("utm_medium (optional)"), "Microblog");
    fireEvent.click(screen.getByRole("button", { name: "Save channel" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toEqual({
      name: "Bluesky",
      source: "bluesky",
      medium: "microblog",
      suffix: "bs",
    });
    expect(patch?.body).not.toHaveProperty("key");
  });

  it("offers the suggested channels when the domain has none", async () => {
    const { calls } = mockApi({
      ...routes({ templates: [], channels: [] }),
      "POST /domains/1/channels/suggested": () => ({
        status: 201,
        body: { added: ["bluesky", "mastodon"], channels: [] },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Add suggested channels" }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.method === "POST" && c.path === "/domains/1/channels/suggested"),
      ).toBe(true),
    );
    expect(await screen.findByText("Added 2 suggested channels.")).toBeTruthy();
    cleanup();

    // With channels, the button is not there.
    mockApi(routes());
    render(<App />);
    await screen.findByRole("button", { name: "Edit Bluesky" });
    expect(screen.queryByRole("button", { name: "Add suggested channels" })).toBeNull();
  });

  it("shows a viewer both tables and no change controls", async () => {
    const { calls } = mockApi(routes(undefined, memberMe({ 1: "viewer" })));
    render(<App />);
    expect(await screen.findByRole("cell", { name: "Launch" })).toBeTruthy();
    expect(screen.getByText("bluesky / social")).toBeTruthy();
    expect(screen.getByText(/Your role on links.example.com is Viewer/)).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /Edit|Delete|Add/ })).toHaveLength(0);
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
    // A viewer needs no suggestions: no read of the values used before.
    expect(calls.some((c) => c.path.includes("utm-values"))).toBe(false);
  });

  it("asks to choose a domain in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    const { calls } = mockApi(routes());
    render(<App />);
    expect(await screen.findByText(/Choose a domain in the sidebar/)).toBeTruthy();
    expect(calls.some((c) => c.path.includes("utm-templates"))).toBe(false);
  });

  it("makes a key from a channel name", () => {
    expect(keyFromName("Print / QR")).toBe("print-qr");
    expect(keyFromName("  LinkedIn ")).toBe("linkedin");
    expect(keyFromName("Ünïcode -- name!")).toBe("n-code-name");
    expect(keyFromName("x".repeat(40))).toHaveLength(30);
    expect(keyFromName(`${"a".repeat(29)} b`)).toBe("a".repeat(29));
  });
});

describe("Your sites (Share to CLCK)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/templates");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const SITE = {
    domain_id: 1,
    host: "coywolf.com",
    template_id: 3,
    template_name: "Launch",
    created_at: NOW,
    updated_at: NOW,
  };

  it("lists the sites with their templates, and adds a site with a template", async () => {
    const { calls } = mockApi({
      ...routes(),
      "GET /domains/1/sites": () => ({ body: { sites: [SITE] } }),
      "POST /domains/1/sites": (body) => ({
        status: 201,
        body: { site: { ...SITE, host: (body as { host: string }).host, template_id: null } },
      }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Your sites" });
    expect(within(card).getByRole("cell", { name: "coywolf.com" })).toBeTruthy();
    expect(within(card).getByRole("cell", { name: "Launch" })).toBeTruthy();
    const form = within(card).getByRole("form", { name: "Add a site" });
    type(within(form).getByLabelText("Site"), "https://News.Example.com/page");
    fireEvent.submit(form);
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({
        host: "news.example.com",
        template_id: null,
      }),
    );
  });

  it("refuses a site that is not a site name before it sends anything", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    const card = await screen.findByRole("region", { name: "Your sites" });
    const form = within(card).getByRole("form", { name: "Add a site" });
    type(within(form).getByLabelText("Site"), "localhost:8080");
    fireEvent.submit(form);
    expect(await within(form).findByText("There is a problem")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("changes the template of a site", async () => {
    const { calls } = mockApi({
      ...routes(),
      "GET /domains/1/sites": () => ({ body: { sites: [SITE] } }),
      "PATCH /domains/1/sites/coywolf.com": () => ({
        body: { site: { ...SITE, template_id: null } },
      }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Your sites" });
    fireEvent.click(within(card).getByRole("button", { name: "Edit coywolf.com" }));
    const form = within(card).getByRole("form", { name: "Edit the site coywolf.com" });
    const select = within(form).getByLabelText(
      "UTM template for shared links",
    ) as HTMLSelectElement;
    expect(select.value).toBe("3");
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ template_id: null }),
    );
  });

  it("shows the sites to a viewer without a form", async () => {
    mockApi({
      ...routes(undefined, memberMe({ 1: "viewer" })),
      "GET /domains/1/sites": () => ({ body: { sites: [SITE] } }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Your sites" });
    expect(within(card).getByRole("cell", { name: "coywolf.com" })).toBeTruthy();
    expect(within(card).queryByRole("form")).toBeNull();
  });
});
