import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { JUMP_DELAY_MS } from "../src/components/palette";
import { goTo, ME, memberMe, mockApi } from "./helpers";

/**
 * The link-in-bio page editor (docs/plan-phase-4.md, Task 14, Q122, Q124, Q126): the items with
 * the keyboard, the link picker, the preview, the error summary, and a viewer.
 */

const PAGE = {
  page: {
    title: "Coywolf links",
    intro: "Everything we make.\nIn one place.",
    published: true,
    updated_at: "2026-12-01T00:00:00.000Z",
    items: [
      {
        label: "News",
        link_id: 7,
        url: null,
        link: { slug: "news", short_url: "https://links.example.com/news", reason: null },
      },
      { label: "Site", link_id: null, url: "https://coywolf.com/", link: null },
      {
        label: "Old sale",
        link_id: 9,
        url: null,
        link: { slug: "sale", short_url: "https://links.example.com/sale", reason: "expired" },
      },
    ],
  },
  is_root: false,
};

const EMPTY = { page: null, is_root: false };

function routes(answer: unknown = PAGE, me: unknown = ME) {
  return {
    "GET /me": () => ({ body: me }),
    "GET /domains/1/bio": () => ({ body: answer }),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const labels = () => screen.getAllByLabelText("Label").map((el) => (el as HTMLInputElement).value);
const preview = () => screen.getByTestId("bio-preview");
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

describe("link-in-bio page", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/bio");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the page of the active domain with its items, and why an item is not shown", async () => {
    mockApi(routes());
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Link-in-bio page" })).toBeTruthy();
    expect(((await screen.findByLabelText("Title")) as HTMLInputElement).value).toBe(
      "Coywolf links",
    );
    expect((screen.getByLabelText("Text (optional)") as HTMLTextAreaElement).value).toBe(
      "Everything we make.\nIn one place.",
    );
    expect(labels()).toEqual(["News", "Site", "Old sale"]);
    expect(screen.getByText("Not shown: the link has expired.")).toBeTruthy();
    expect((screen.getByLabelText("Published") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/not the root of the domain yet/)).toBeTruthy();
  });

  it("moves an item with the keyboard and keeps the focus on the moved item", async () => {
    mockApi(routes());
    render(<App />);
    await screen.findByLabelText("Title");
    const down = screen.getByRole("button", { name: "Move down link 1" });
    down.focus();
    fireEvent.click(down);
    expect(labels()).toEqual(["Site", "News", "Old sale"]);
    await nextFrame();
    // The same button, in the new place of the item.
    expect(document.activeElement?.id).toBe("bio-item-1-down");
    expect(document.activeElement?.textContent).toBe("Move down link 2");
    fireEvent.click(document.activeElement as HTMLElement);
    expect(labels()).toEqual(["Site", "Old sale", "News"]);
    await nextFrame();
    expect(document.activeElement?.id).toBe("bio-item-2-down");
    // The last "Move down" is off but keeps the focus.
    expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(document.activeElement as HTMLElement);
    expect(labels()).toEqual(["Site", "Old sale", "News"]);
    const up = screen.getByRole("button", { name: "Move up link 3" });
    fireEvent.click(up);
    await nextFrame();
    expect(labels()).toEqual(["Site", "News", "Old sale"]);
    expect(document.activeElement?.id).toBe("bio-item-1-up");
    // The move is said in the status region of the page.
    await waitFor(() =>
      expect(document.querySelector(".toast")?.textContent).toBe(
        'Moved "News" to position 2 of 3.',
      ),
    );
  });

  it("removes an item and moves the focus to the next one, or to Add when none is left", async () => {
    mockApi(routes());
    render(<App />);
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Remove link 1" }));
    expect(labels()).toEqual(["Site", "Old sale"]);
    await nextFrame();
    expect(document.activeElement?.id).toBe("bio-item-0-remove");
    fireEvent.click(screen.getByRole("button", { name: "Remove link 2" }));
    await nextFrame();
    expect(document.activeElement?.id).toBe("bio-item-0-remove");
    fireEvent.click(screen.getByRole("button", { name: "Remove link 1" }));
    await nextFrame();
    expect(screen.queryAllByLabelText("Label")).toHaveLength(0);
    expect(document.activeElement?.id).toBe("bio-add-link");
    await waitFor(() =>
      expect(document.querySelector(".toast")?.textContent).toBe('Removed "Site". No links left.'),
    );
  });

  it("adds a URL and a short link found by its slug, and saves the page", async () => {
    const { calls } = mockApi({
      ...routes(EMPTY),
      "GET /domains/1/links/jump?q=ne": () => ({
        body: {
          links: [
            {
              id: 7,
              slug: "news",
              short_url: "https://links.example.com/news",
              title: "Our news",
              destination: "https://example.com/news",
              channel: null,
            },
          ],
        },
      }),
      "PUT /domains/1/bio": (body) => ({
        body: {
          page: {
            ...(body as object),
            updated_at: "2026-12-02T00:00:00.000Z",
            items: [
              { label: "Site", link_id: null, url: "https://coywolf.com/", link: null },
              {
                label: "Our news",
                link_id: 7,
                url: null,
                link: { slug: "news", short_url: "https://links.example.com/news", reason: null },
              },
            ],
          },
          is_root: false,
        },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "New page" })).toBeTruthy();
    type(screen.getByLabelText("Title"), "Coywolf");

    fireEvent.click(screen.getByRole("button", { name: "Add a URL" }));
    await nextFrame();
    expect(document.activeElement?.id).toBe("bio-item-0-label");
    type(screen.getByLabelText("Label"), "Site");
    type(screen.getByLabelText("URL"), "https://coywolf.com/");

    const add = screen.getByRole("button", { name: "Add a short link" });
    expect(add.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(add);
    expect(add.getAttribute("aria-expanded")).toBe("true");
    await nextFrame();
    const search = screen.getByLabelText("Find a short link");
    expect(document.activeElement).toBe(search);
    type(search, "ne");
    // Enter in the search field does not send the form.
    fireEvent.keyDown(search, { key: "Enter" });
    await wait(JUMP_DELAY_MS + 50);
    const pick = await screen.findByRole("button", { name: /\/news/ });
    fireEvent.click(pick);
    expect(screen.queryByLabelText("Find a short link")).toBeNull();
    expect(labels()).toEqual(["Site", "Our news"]);
    await nextFrame();
    expect(document.activeElement?.id).toBe("bio-item-1-label");

    fireEvent.click(screen.getByLabelText("Published"));
    fireEvent.click(screen.getByRole("button", { name: "Save page" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      title: "Coywolf",
      intro: null,
      published: true,
      items: [
        { label: "Site", url: "https://coywolf.com/" },
        { label: "Our news", link_id: 7 },
      ],
    });
    expect(await screen.findByRole("heading", { name: "Page" })).toBeTruthy();
  });

  it("closes the link search with Escape and gives the focus back", async () => {
    mockApi(routes(EMPTY));
    render(<App />);
    const add = await screen.findByRole("button", { name: "Add a short link" });
    fireEvent.click(add);
    await nextFrame();
    fireEvent.keyDown(screen.getByLabelText("Find a short link"), { key: "Escape" });
    expect(screen.queryByLabelText("Find a short link")).toBeNull();
    await nextFrame();
    expect(document.activeElement).toBe(add);
  });

  it("has the markup of the public page in the preview, from the same rules", async () => {
    mockApi(routes());
    render(<App />);
    await screen.findByLabelText("Title");
    const box = preview();
    expect(within(box).getByRole("heading", { level: 3 }).textContent).toBe("Coywolf links");
    expect(box.querySelector("p.intro")?.textContent).toBe("Everything we make.\nIn one place.");
    expect(box.querySelector("p.intro")?.getAttribute("dir")).toBe("auto");
    const list = box.querySelector("ul.links");
    expect(list?.getAttribute("role")).toBe("list");
    const links = [...(list?.querySelectorAll("li > a") ?? [])].map((a) => [
      a.textContent,
      a.getAttribute("href"),
      a.getAttribute("rel"),
    ]);
    // The expired link is left out, as on the public page. A short link goes to its slug on
    // the domain, a URL straight to its site.
    expect(links).toEqual([
      ["News", "https://links.example.com/news", null],
      ["Site", "https://coywolf.com/", "noopener"],
    ]);
    // The preview follows the form, and escapes what is typed.
    type(screen.getByLabelText("Title"), '<b>"New" & co</b>');
    expect(within(box).getByRole("heading", { level: 3 }).textContent).toBe('<b>"New" & co</b>');
    expect(box.querySelector("b")).toBeNull();
    // A URL that is not http or https is not in the preview.
    type(screen.getAllByLabelText("URL")[0] as HTMLElement, "javascript:alert(1)");
    expect([...box.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://links.example.com/news",
    ]);
  });

  it("shows the problems of a save in the error summary, at their fields", async () => {
    const { calls } = mockApi({
      ...routes(EMPTY),
      "PUT /domains/1/bio": () => ({
        status: 422,
        body: {
          error: {
            code: "unsafe_destination",
            message:
              "The URL of item 1 may be unsafe (suspected malware). Advisory provided by Google.",
            field: "items.0.url",
            threat: "MALWARE",
          },
        },
      }),
    });
    render(<App />);
    await screen.findByLabelText("Title");
    // No title: the check of shared/bio.ts, before any request.
    fireEvent.click(screen.getByRole("button", { name: "Save page" }));
    const summary = await screen.findByText("There is a problem");
    expect(summary).toBeTruthy();
    expect(screen.getByLabelText("Title").getAttribute("aria-invalid")).toBe("true");
    expect(within(summary.parentElement as HTMLElement).getByRole("link").textContent).toBe(
      "Type the title.",
    );
    expect(document.activeElement?.classList.contains("error-summary")).toBe(true);
    expect(document.title.startsWith("Error: ")).toBe(true);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    // A URL that is not http or https.
    type(screen.getByLabelText("Title"), "Coywolf");
    fireEvent.click(screen.getByRole("button", { name: "Add a URL" }));
    type(screen.getByLabelText("Label"), "Bad");
    type(screen.getByLabelText("URL"), "ftp://example.com/");
    fireEvent.click(screen.getByRole("button", { name: "Save page" }));
    await waitFor(() =>
      expect(screen.getByLabelText("URL").getAttribute("aria-invalid")).toBe("true"),
    );
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    // The answer of the server at its field.
    type(screen.getByLabelText("URL"), "https://evil.example/");
    fireEvent.click(screen.getByRole("button", { name: "Save page" }));
    expect(
      await screen.findByText(/may be unsafe \(suspected malware\)/, { selector: "a" }),
    ).toBeTruthy();
    expect(screen.getByLabelText("URL").getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps a root page published and its Delete off", async () => {
    const { calls } = mockApi(routes({ ...PAGE, is_root: true }));
    render(<App />);
    await screen.findByLabelText("Title");
    expect(screen.getByText(/This page is the root of the domain/)).toBeTruthy();
    const del = screen.getByRole("button", { name: "Delete page" });
    expect(del.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(del);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByLabelText("Published"));
    fireEvent.click(screen.getByRole("button", { name: "Save page" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    expect(screen.getByLabelText("Published").getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("deletes a page after a confirm", async () => {
    const { calls } = mockApi({
      ...routes(),
      "DELETE /domains/1/bio": () => ({ status: 204 }),
    });
    render(<App />);
    await screen.findByLabelText("Title");
    fireEvent.click(screen.getByRole("button", { name: "Delete page" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the link-in-bio page?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete page" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    expect(await screen.findByRole("heading", { name: "New page" })).toBeTruthy();
  });

  it("shows a viewer the page and no controls", async () => {
    mockApi(routes(PAGE, memberMe({ 1: "viewer" })));
    render(<App />);
    expect(await screen.findByText(/Your role on links.example.com is Viewer/)).toBeTruthy();
    expect(await screen.findByText("Published")).toBeTruthy();
    const main = document.getElementById("main") as HTMLElement;
    expect(within(main).queryAllByRole("textbox")).toHaveLength(0);
    expect(within(main).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(main).queryAllByRole("button")).toHaveLength(0);
    // The saved items, with where each goes, and the preview.
    expect(within(main).getAllByText("Site")).toHaveLength(2);
    expect(within(main).getByText("https://coywolf.com/")).toBeTruthy();
    expect(within(preview()).getByRole("heading", { level: 3 }).textContent).toBe("Coywolf links");
  });

  it("asks for a domain in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    mockApi(routes());
    render(<App />);
    expect(await screen.findByText(/Choose a domain in the sidebar/)).toBeTruthy();
  });
});
