import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import {
  isApplePlatform,
  isPaletteKey,
  JUMP_DELAY_MS,
  jumpPrefix,
  shortenTarget,
} from "../src/components/palette";
import { goTo, ME, memberMe, mockApi } from "./helpers";

function jumpLink(id: number, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    title: null,
    destination: `https://example.com/${slug}`,
    channel: null,
    ...extra,
  };
}

const SPRING = [jumpLink(7, "spring-a", { title: "Spring sale" }), jumpLink(8, "spring-b")];

function routes(me: unknown = ME, extra: Parameters<typeof mockApi>[0] = {}) {
  return {
    "GET /me": () => ({ body: me }),
    "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    "GET /domains/2/links": () => ({ body: { links: [], nextCursor: null } }),
    "GET /links": () => ({ body: { links: [], nextCursor: null } }),
    "GET /domains/1/links/jump": () => ({ body: { links: SPRING } }),
    "GET /domains/1/utm-templates": () => ({ body: { templates: [], channels: [] } }),
    ...extra,
  };
}

/** Sets `navigator.platform` (and no `userAgentData`) for the platform tests. */
function setPlatform(platform: string): void {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function palette(): HTMLDialogElement {
  return document.querySelector("dialog.palette") as HTMLDialogElement;
}

function combobox(): HTMLInputElement {
  return within(palette()).getByRole("combobox") as HTMLInputElement;
}

/** The option labels, in order. */
function optionLabels(): string[] {
  return within(palette())
    .queryAllByRole("option")
    .map((o) => o.querySelector(".palette-label")?.textContent ?? "");
}

function activeOption(): HTMLElement | null {
  const id = combobox().getAttribute("aria-activedescendant");
  return id ? document.getElementById(id) : null;
}

function type(text: string): void {
  fireEvent.input(combobox(), { target: { value: text } });
}

/** Waits for the signed-in frame. The key listener starts after its first paint. */
async function ready(name: string | RegExp = /^Jump to/): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name });
  await wait(20);
  return button;
}

async function openWithButton(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /^Jump to/ }));
  await waitFor(() => expect(palette().open).toBe(true));
}

describe("command palette: the key (review finding 18)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "platform");
  });

  it("reads the platform from userAgentData, else from navigator.platform", () => {
    const nav = (platform: string, data?: string) =>
      ({ platform, userAgentData: data === undefined ? undefined : { platform: data } }) as never;
    expect(isApplePlatform(nav("MacIntel"))).toBe(true);
    expect(isApplePlatform(nav("iPhone"))).toBe(true);
    // iPadOS with a keyboard says MacIntel.
    expect(isApplePlatform(nav("iPad"))).toBe(true);
    expect(isApplePlatform(nav("Win32"))).toBe(false);
    expect(isApplePlatform(nav("Linux x86_64"))).toBe(false);
    expect(isApplePlatform(nav("", "macOS"))).toBe(true);
    expect(isApplePlatform(nav("MacIntel", "Windows"))).toBe(false);
    expect(isApplePlatform(nav("", "Android"))).toBe(false);
  });

  it("takes ⌘K on Apple platforms and Ctrl+K elsewhere, never with Alt, Shift, or repeat", () => {
    const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { key: "k", ...init });
    expect(isPaletteKey(key({ metaKey: true }), true)).toBe(true);
    expect(isPaletteKey(key({ ctrlKey: true }), true)).toBe(false);
    expect(isPaletteKey(key({ ctrlKey: true }), false)).toBe(true);
    expect(isPaletteKey(key({ metaKey: true }), false)).toBe(false);
    expect(isPaletteKey(key({ metaKey: true, ctrlKey: true }), true)).toBe(false);
    expect(isPaletteKey(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isPaletteKey(key({ metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(isPaletteKey(key({ metaKey: true, repeat: true }), true)).toBe(false);
    expect(isPaletteKey(key({ ctrlKey: true, isComposing: true }), false)).toBe(false);
    expect(isPaletteKey(key({ ctrlKey: true, key: "j" }), false)).toBe(false);
    // A layout without Latin letters: the K key by its place.
    expect(isPaletteKey(key({ ctrlKey: true, key: "л", code: "KeyK" }), false)).toBe(true);
  });

  it("opens with ⌘K on a Mac, and Ctrl+K there does nothing", async () => {
    setPlatform("MacIntel");
    mockApi(routes());
    render(<App />);
    expect(await ready("Jump to ⌘K")).toBeTruthy();
    const search = screen.getByLabelText("Search links");
    search.focus();
    const ctrl = fireEvent.keyDown(search, { key: "k", ctrlKey: true });
    // Not taken: Ctrl+K keeps its meaning in a text field (delete to the end of the line).
    expect(ctrl).toBe(true);
    expect(palette().open).toBe(false);
    const cmd = fireEvent.keyDown(search, { key: "k", metaKey: true });
    expect(cmd).toBe(false);
    await waitFor(() => expect(palette().open).toBe(true));
    expect(document.activeElement).toBe(combobox());
  });

  it("has the focus in its input before the next key, so no typed key is lost", async () => {
    setPlatform("Win32");
    mockApi(routes());
    render(<App />);
    await ready();
    // A plain event, not fireEvent: fireEvent runs inside act(), which runs every effect at
    // once. Only the microtasks of the key's own task run before the next key event: no frame,
    // no timer. The palette is open with the focus in its input by then.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(palette().open).toBe(true);
    expect(document.activeElement).toBe(combobox());
  });

  it("opens with Ctrl+K on other platforms, and ⌘K there does nothing", async () => {
    setPlatform("Win32");
    mockApi(routes());
    render(<App />);
    expect(await ready("Jump to Ctrl+K")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    await wait(20);
    expect(palette().open).toBe(false);
    fireEvent.keyDown(document.body, { key: "K", ctrlKey: true });
    await waitFor(() => expect(palette().open).toBe(true));
  });

  it("does nothing for a key that is held down", async () => {
    setPlatform("Win32");
    mockApi(routes());
    render(<App />);
    await ready();
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, repeat: true });
    await wait(20);
    expect(palette().open).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await waitFor(() => expect(palette().open).toBe(true));
  });

  it("does nothing while another dialog is open", async () => {
    setPlatform("Win32");
    mockApi(routes());
    render(<App />);
    await ready();
    const other = document.createElement("dialog");
    other.setAttribute("open", "");
    document.body.append(other);
    try {
      const event = fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
      expect(event).toBe(true);
      await wait(20);
      expect(palette().open).toBe(false);
    } finally {
      other.remove();
    }
    // With the other dialog closed, the key works.
    expect(fireEvent.keyDown(document.body, { key: "k", ctrlKey: true })).toBe(false);
    await waitFor(() => expect(palette().open).toBe(true));
    // In the open palette, the key does nothing, and the browser does not get it.
    expect(fireEvent.keyDown(combobox(), { key: "k", ctrlKey: true })).toBe(false);
    expect(palette().open).toBe(true);
  });

  it("opens with the Jump to button, which works without a keyboard", async () => {
    setPlatform("Linux x86_64");
    mockApi(routes());
    render(<App />);
    const button = await screen.findByRole("button", { name: "Jump to Ctrl+K" });
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    // It is outside the Menu panel, so it shows at phone width.
    expect(document.getElementById("main-menu")?.contains(button)).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(palette().open).toBe(true));
  });
});

describe("command palette: the dialog and the list", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
    setPlatform("Win32");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "platform");
  });

  it("is a named modal dialog with a Close button, a combobox, and a listbox with groups", async () => {
    mockApi(routes());
    render(<App />);
    await openWithButton();
    const dialog = palette();
    expect(screen.getByRole("dialog", { name: "Jump to" })).toBe(dialog);
    expect(dialog.getAttribute("role")).toBeNull();
    const input = combobox();
    const list = within(dialog).getByRole("listbox");
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).getByLabelText("Slug, URL, domain, or screen")).toBe(input);
    const groups = within(list).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-labelledby")).every(Boolean)).toBe(true);
    expect(
      groups.map(
        (g) => document.getElementById(g.getAttribute("aria-labelledby") ?? "")?.textContent,
      ),
    ).toEqual(["Make a link", "Switch domain", "Go to"]);
    // No text: no link is read.
    expect(optionLabels()).toEqual([
      "New link",
      "links.example.com",
      "two.example.net",
      "All domains",
      "Links",
      "UTM templates",
      "Link-in-bio page",
      "Domains and API",
      "Users",
      "Import",
      "Cloudflare",
      "Account",
    ]);
    // One polite live region inside the dialog says the count.
    const status = within(dialog).getByRole("status");
    await waitFor(() => expect(status.textContent).toBe("12 results"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(palette().open).toBe(false));
  });

  it("moves the active option with the arrow keys, Home, and End, with the focus in the input", async () => {
    mockApi(routes());
    render(<App />);
    await openWithButton();
    type("in");
    const input = combobox();
    // "in" matches: Links, Domains and API, Import, links.example.com, and "Search links for".
    await waitFor(() => expect(activeOption()?.textContent).toContain("Search links for “in”"));
    const labels = optionLabels();
    const selected = () =>
      within(palette())
        .getAllByRole("option")
        .filter((o) => o.getAttribute("aria-selected") === "true");
    expect(selected()).toEqual([activeOption()]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeOption()?.querySelector(".palette-label")?.textContent).toBe(labels[1]);
    fireEvent.keyDown(input, { key: "End" });
    expect(activeOption()?.querySelector(".palette-label")?.textContent).toBe(labels.at(-1));
    // Down from the last wraps to the first, Up from the first wraps to the last.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeOption()?.querySelector(".palette-label")?.textContent).toBe(labels[0]);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeOption()?.querySelector(".palette-label")?.textContent).toBe(labels.at(-1));
    fireEvent.keyDown(input, { key: "Home" });
    expect(activeOption()?.querySelector(".palette-label")?.textContent).toBe(labels[0]);
    expect(selected()).toEqual([activeOption()]);
    expect(document.activeElement).toBe(input);
  });

  it("jumps to a link: Enter opens its analytics", async () => {
    const api = mockApi(routes());
    render(<App />);
    await openWithButton();
    type("spr");
    await waitFor(() => expect(optionLabels().slice(0, 2)).toEqual(["spring-a", "spring-b"]));
    expect(api.calls.filter((c) => c.path.startsWith("/domains/1/links/jump"))).toEqual([
      { method: "GET", path: "/domains/1/links/jump?q=spr", body: undefined },
    ]);
    expect(activeOption()?.textContent).toContain("Spring sale");
    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    fireEvent.keyDown(combobox(), { key: "Enter" });
    await waitFor(() => expect(location.pathname).toBe("/admin/links/8/stats"));
    expect(palette().open).toBe(false);
  });

  it("makes the text lowercase on a domain that is not case-sensitive", () => {
    expect(jumpPrefix("Spring", { caseSensitive: false })).toBe("spring");
    expect(jumpPrefix("Spring", { caseSensitive: true })).toBe("Spring");
    expect(jumpPrefix("s", { caseSensitive: false })).toBeNull();
    expect(jumpPrefix("a b", { caseSensitive: false })).toBeNull();
    expect(jumpPrefix("https://example.com", { caseSensitive: false })).toBeNull();
  });

  it("opens the links list with the search", async () => {
    goTo("/admin/account");
    mockApi(routes());
    render(<App />);
    await openWithButton();
    type("spring sale");
    await waitFor(() => expect(optionLabels()[0]).toBe("Search links for “spring sale”"));
    fireEvent.keyDown(combobox(), { key: "Enter" });
    await waitFor(() =>
      expect((screen.getByLabelText("Search links") as HTMLInputElement).value).toBe("spring sale"),
    );
    expect(location.pathname).toBe("/admin/links");
    expect(location.search).toBe("");
  });

  it("gives Shorten for a typed URL and fills the new-link form, not the address bar", async () => {
    const api = mockApi(routes());
    render(<App />);
    await openWithButton();
    type("https://example.com/news/post?a=1");
    await waitFor(() =>
      expect(optionLabels()[0]).toBe("Shorten https://example.com/news/post?a=1"),
    );
    expect(optionLabels()).not.toContain("New link");
    fireEvent.keyDown(combobox(), { key: "Enter" });
    await waitFor(() => expect(location.pathname).toBe("/admin/links/new"));
    await waitFor(() =>
      expect((screen.getByLabelText("Long URL") as HTMLInputElement).value).toBe(
        "https://example.com/news/post?a=1",
      ),
    );
    expect(location.search).toBe("");
    expect(location.hash).toBe("");
    // A URL is not a slug: no link read.
    expect(api.calls.some((c) => c.path.includes("/links/jump"))).toBe(false);
    expect(shortenTarget("ftp://example.com/")).toBeNull();
    expect(shortenTarget("https://")).toBeNull();
  });

  it("does nothing on Enter during text composition", async () => {
    mockApi(routes());
    render(<App />);
    await openWithButton();
    type("acc");
    await waitFor(() => expect(optionLabels()).toContain("Account"));
    fireEvent.keyDown(combobox(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(combobox(), { key: "Enter", keyCode: 229 });
    await wait(20);
    expect(palette().open).toBe(true);
    expect(location.pathname).toBe("/admin/links");
  });

  it("switches the domain", async () => {
    mockApi(routes());
    render(<App />);
    await openWithButton();
    type("two.");
    await waitFor(() =>
      expect(optionLabels()).toEqual(["Search links for “two.”", "two.example.net"]),
    );
    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    fireEvent.keyDown(combobox(), { key: "Enter" });
    await waitFor(() =>
      expect((screen.getByLabelText("Domain") as HTMLSelectElement).value).toBe("2"),
    );
    expect(palette().open).toBe(false);
  });

  it("sends one request after the pause and stops the request before it", async () => {
    const api = mockApi(routes());
    const jumps: { path: string; signal: AbortSignal | null | undefined }[] = [];
    const real = api.fetchMock.getMockImplementation();
    api.fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input);
      if (!path.includes("/links/jump")) return (real as typeof fetch)(input, init);
      jumps.push({ path, signal: init.signal });
      // An answer that comes late, or never when the request is stopped.
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
        setTimeout(() => resolve(Response.json({ links: SPRING })), 300);
      });
    });
    render(<App />);
    await openWithButton();
    // Fast typing: one request, after the pause.
    type("s");
    type("sp");
    type("spr");
    await wait(JUMP_DELAY_MS / 2);
    expect(jumps).toHaveLength(0);
    await waitFor(() => expect(jumps).toHaveLength(1));
    expect(jumps[0]?.path).toBe("/admin/api/domains/1/links/jump?q=spr");
    // More text before the answer: the first request is stopped.
    type("spri");
    expect(jumps[0]?.signal?.aborted).toBe(true);
    await waitFor(() => expect(jumps).toHaveLength(2));
    expect(jumps[1]?.path).toBe("/admin/api/domains/1/links/jump?q=spri");
    await waitFor(() => expect(optionLabels().slice(0, 2)).toEqual(["spring-a", "spring-b"]));
    // An answer with fewer than 8 links has every link of a longer text: no request.
    type("spring-a");
    await wait(JUMP_DELAY_MS + 50);
    expect(jumps).toHaveLength(2);
    expect(optionLabels()[0]).toBe("spring-a");
    // One character, or an empty text: nothing is sent.
    type("s");
    type("");
    await wait(JUMP_DELAY_MS + 50);
    expect(jumps).toHaveLength(2);
  });

  it("has no New link for a viewer", async () => {
    mockApi(routes(memberMe({ 1: "viewer", 2: "editor" })));
    render(<App />);
    await openWithButton();
    expect(optionLabels()).not.toContain("New link");
    type("https://example.com/");
    await waitFor(() =>
      expect(optionLabels()).toContain("Search links for “https://example.com/”"),
    );
    expect(optionLabels().some((l) => l.startsWith("Shorten"))).toBe(false);
  });

  it("shows only the user's domains and screens", async () => {
    mockApi(routes(memberMe({ 1: "editor" })));
    render(<App />);
    await openWithButton();
    expect(optionLabels()).toEqual([
      "New link",
      "links.example.com",
      "All domains",
      "Links",
      "UTM templates",
      "Link-in-bio page",
      "Account",
    ]);
  });

  it("has no link results in All domains, and says why", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    const api = mockApi(routes());
    render(<App />);
    await openWithButton();
    expect(optionLabels()).not.toContain("New link");
    type("spr");
    expect(within(palette()).getByText("Choose a domain to jump to a link.")).toBeTruthy();
    await wait(JUMP_DELAY_MS + 50);
    expect(api.calls.some((c) => c.path.includes("/links/jump"))).toBe(false);
    expect(optionLabels()[0]).toBe("Search links for “spr”");
  });
});
