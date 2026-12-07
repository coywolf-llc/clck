import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { shareDomains, sharePlace } from "../src/screens/Share";
import {
  clearSharedPayload,
  readSharedPayload,
  SHARE_MAX_AGE_MS,
  takeSharedPayload,
} from "../src/share-payload";
import { goTo, ME, memberMe, mockApi } from "./helpers";

/**
 * "Share to CLCK" (docs/spec.md section 12): the payload of a share, and the share screen.
 */

const NOW = "2026-12-07T00:00:00.000Z";
const SHARED = "https://example.org/a?utm_source=x&id=1&fbclid=abc";
const SHARE_QUERY = `?title=&text=${encodeURIComponent(`Look at this ${SHARED}`).replace(/%20/g, "+")}&url=`;

function link(id: number, destination: string, domain = "links.example.com") {
  return {
    id,
    slug: "abc234",
    short_url: `https://${domain}/abc234`,
    destination,
    title: null,
    status_code: 301,
    query_mode: "pass",
    utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
    tags: [],
    note: null,
    source: "admin",
    external_key: null,
    group_id: null,
    channel: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

const ANDROID_TEMPLATE = {
  id: 7,
  name: "Android share",
  utm: {
    source: "android",
    medium: "share",
    campaign: null,
    term: null,
    content: null,
    extra: {},
  },
  channels: [],
  created_at: NOW,
  updated_at: NOW,
};

function addMeta(name: string, content: string) {
  const meta = document.createElement("meta");
  meta.name = name;
  meta.content = content;
  document.head.append(meta);
}

function removeMetas() {
  for (const name of ["clck-share", "clck-share-launch"]) {
    document.head.querySelector(`meta[name="${name}"]`)?.remove();
  }
}

/**
 * Opens the share screen. `launch`: as Android does, a form `POST` whose shell has the fields
 * and the Worker's mark (src/routes/admin-shell.ts). `form`: a form `POST` with no mark (a page
 * sent it). `get`: a `GET` with the query (a link), which never has a mark.
 */
function arrive(query: string, how: "launch" | "form" | "get") {
  removeMetas();
  if (how === "get") {
    goTo(`/admin/share${query}`);
  } else {
    goTo("/admin/share");
    const q = new URLSearchParams(query);
    const fields = {
      title: q.get("title") ?? "",
      text: q.get("text") ?? "",
      url: q.get("url") ?? "",
    };
    addMeta("clck-share", JSON.stringify(fields));
    if (how === "launch") addMeta("clck-share-launch", "1");
  }
  takeSharedPayload();
}

let clipboard: { writeText: ReturnType<typeof vi.fn> };

describe("Share to CLCK", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearSharedPayload();
    clearReportCache();
    clipboard = { writeText: vi.fn(async () => {}) };
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
    vi.stubGlobal("ClipboardItem", undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    removeMetas();
  });

  it("takes the share out of the page, and keeps it for the screen", () => {
    arrive(SHARE_QUERY, "launch");
    expect(location.pathname + location.search).toBe("/admin/share");
    const payload = readSharedPayload();
    expect(payload).toMatchObject({ url: SHARED, launch: true });
    expect(sessionStorage.getItem("clck.share")).toContain(SHARED);
    // A share older than 10 minutes is never used.
    expect(readSharedPayload(Date.now() + SHARE_MAX_AGE_MS + 1)).toBeNull();
    expect(sessionStorage.getItem("clck.share")).toBeNull();
  });

  it("is a launch only for a share form with the Worker's mark", () => {
    arrive(SHARE_QUERY, "form");
    expect(readSharedPayload()).toMatchObject({ url: SHARED, launch: false });
    clearSharedPayload();
    arrive(SHARE_QUERY, "get");
    expect(location.pathname + location.search).toBe("/admin/share");
    expect(readSharedPayload()).toMatchObject({ url: SHARED, launch: false });
    clearSharedPayload();
    // A mark without the form of the Worker is no launch.
    addMeta("clck-share-launch", "1");
    goTo(`/admin/share${SHARE_QUERY}`);
    takeSharedPayload();
    expect(readSharedPayload()).toMatchObject({ url: SHARED, launch: false });
    clearSharedPayload();
    // A broken form in the shell: the query is not used either way, nothing is a launch.
    removeMetas();
    addMeta("clck-share", "{not json");
    addMeta("clck-share-launch", "1");
    goTo("/admin/share");
    takeSharedPayload();
    expect(readSharedPayload()).toBeNull();
  });

  it("does nothing on another page or without a share", () => {
    goTo(`/admin/links${SHARE_QUERY}`);
    takeSharedPayload();
    expect(location.search).toBe(SHARE_QUERY);
    goTo("/admin/share");
    takeSharedPayload();
    expect(readSharedPayload()).toBeNull();
  });

  it("orders the domains and finds the site of a link", () => {
    const domains = ME.domains as Parameters<typeof shareDomains>[0];
    const two = domains[1] ?? null;
    expect(shareDomains(domains, two).map((d) => d.id)).toEqual([2, 1]);
    expect(shareDomains(domains, null).map((d) => d.id)).toEqual([1, 2]);
    const sites = [
      { domain_id: 2, host: "coywolf.com", template_id: 7, template_name: "x" },
    ] as Parameters<typeof sharePlace>[2];
    expect(sharePlace("news.coywolf.com", shareDomains(domains, null), sites)).toMatchObject({
      domain: { id: 2 },
      site: { host: "coywolf.com" },
    });
    expect(sharePlace("example.org", shareDomains(domains, null), sites)).toMatchObject({
      domain: { id: 1 },
      site: null,
    });
    // The longest site wins over every domain, and a trailing dot is the same host.
    const nested = [
      ...sites,
      { domain_id: 1, host: "news.coywolf.com", template_id: null, template_name: null },
    ] as Parameters<typeof sharePlace>[2];
    expect(sharePlace("a.news.coywolf.com.", shareDomains(domains, null), nested)).toMatchObject({
      domain: { id: 1 },
      site: { host: "news.coywolf.com" },
    });
    expect(sharePlace("blog.coywolf.com", shareDomains(domains, null), nested)).toMatchObject({
      domain: { id: 2 },
      site: { host: "coywolf.com" },
    });
    // The same site on two domains: the first domain in order.
    const both = [
      ...sites,
      { domain_id: 1, host: "coywolf.com", template_id: null, template_name: null },
    ] as Parameters<typeof sharePlace>[2];
    expect(sharePlace("coywolf.com", shareDomains(domains, null), both)).toMatchObject({
      domain: { id: 1 },
    });
    expect(sharePlace("coywolf.com", shareDomains(domains, two), both)).toMatchObject({
      domain: { id: 2 },
    });
  });

  it("removes the tracking parameters of another site, makes the link at once, and copies it", async () => {
    arrive(SHARE_QUERY, "launch");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /sites": () => ({ body: { sites: [] } }),
      "POST /domains/1/links": (body) => ({
        status: 201,
        body: {
          link: link(9, (body as { destination: string }).destination),
          links: [],
          skipped: [],
        },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Short link made" })).toBeTruthy();
    const made = calls.filter((c) => c.method === "POST");
    expect(made).toEqual([
      {
        method: "POST",
        path: "/domains/1/links",
        body: { destination: "https://example.org/a?id=1" },
      },
    ]);
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("https://links.example.com/abc234"),
    );
    expect((screen.getByLabelText("Short link") as HTMLInputElement).value).toBe(
      "https://links.example.com/abc234",
    );
    expect(screen.getByText("Removed: utm_source, fbclid")).toBeTruthy();
    // The share is used: it is not in the tab any more, so a reload makes no second link.
    expect(sessionStorage.getItem("clck.share")).toBeNull();
  });

  it("asks first when a page, not the browser, opened the share", async () => {
    arrive(SHARE_QUERY, "get");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /sites": () => ({ body: { sites: [] } }),
      "POST /domains/1/links": (body) => ({
        status: 201,
        body: {
          link: link(9, (body as { destination: string }).destination),
          links: [],
          skipped: [],
        },
      }),
    });
    render(<App />);
    const form = await screen.findByRole("form", { name: "Make a short link of this link?" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.submit(form);
    expect(await screen.findByRole("heading", { name: "Short link made" })).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { destination: "https://example.org/a?id=1" },
    ]);
  });

  it("offers the template of the user's site, and the choice to keep the tracking parameters", async () => {
    const mine = "https://www.coywolf.com/p?utm_source=x&fbclid=1&page=2";
    arrive(`?url=${encodeURIComponent(mine)}`, "launch");
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /sites": () => ({
        body: {
          sites: [
            {
              domain_id: 2,
              host: "coywolf.com",
              template_id: 7,
              template_name: "Android share",
              created_at: NOW,
              updated_at: NOW,
            },
          ],
        },
      }),
      "GET /domains/2/utm-templates": () => ({
        body: { templates: [ANDROID_TEMPLATE], channels: [] },
      }),
      "POST /domains/2/links": (body) => ({
        status: 201,
        body: {
          link: link(10, (body as { destination: string }).destination, "two.example.net"),
          links: [],
          skipped: [],
        },
      }),
    });
    render(<App />);
    const form = await screen.findByRole("form", { name: "A link of your site coywolf.com" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    const select = within(form).getByLabelText("UTM template") as HTMLSelectElement;
    expect(select.value).toBe("7");
    await waitFor(() =>
      expect(within(form).getByText("utm_source=android, utm_medium=share")).toBeTruthy(),
    );
    expect(within(form).getByText("utm_source, fbclid")).toBeTruthy();
    fireEvent.submit(form);
    expect(await screen.findByRole("heading", { name: "Short link made" })).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toEqual([
      {
        method: "POST",
        path: "/domains/2/links",
        body: { destination: "https://www.coywolf.com/p?page=2", template: 7 },
      },
    ]);
  });

  it("makes nothing for a short link of CLCK, and nothing for a viewer", async () => {
    arrive("?text=https%3A%2F%2Ftwo.example.net%2Fabc", "launch");
    const first = mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    expect(await screen.findByText(/This is a short link of CLCK already/)).toBeTruthy();
    expect(first.calls.some((c) => c.method === "POST" || c.path === "/sites")).toBe(false);
    cleanup();

    arrive(SHARE_QUERY, "launch");
    const second = mockApi({ "GET /me": () => ({ body: memberMe({ 1: "viewer" }) }) });
    render(<App />);
    expect(await screen.findByText(/Your role does not allow you to make links/)).toBeTruthy();
    expect(second.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("says so when no link was shared, and offers a field for a link", async () => {
    arrive("?title=Hello&text=no+link+here", "launch");
    mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "No link was found in what you shared.",
    );
    expect(screen.getByText("Hello no link here")).toBeTruthy();
    cleanup();
    goTo("/admin/share");
    mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    expect(await screen.findByLabelText("Link")).toBeTruthy();
  });

  it("keeps the share through the sign-in", async () => {
    arrive(SHARE_QUERY, "launch");
    mockApi({ "GET /me": () => ({ status: 401, body: { error: { code: "signed_out" } } }) });
    render(<App />);
    await waitFor(() => expect(location.pathname).toBe("/login"));
    expect(new URLSearchParams(location.search).get("next")).toBe("/admin/share");
    expect(readSharedPayload()?.url).toBe(SHARED);
  });
});
