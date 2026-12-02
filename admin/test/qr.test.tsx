import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qrMatrix, qrPath, qrScale, qrSvg } from "../../shared/qr";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { goTo, ME, mockApi } from "./helpers";

const NOW = "2026-12-01T00:00:00.000Z";
const NO_UTM = { source: null, medium: null, campaign: null, term: null, content: null, extra: {} };

function link(id: number, slug: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    slug,
    short_url: `https://links.example.com/${slug}`,
    destination: "https://example.com/spring-sale",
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

const totals = (clicks: number) => ({
  clicks,
  estimated_uniques: clicks,
  bots: 0,
  imported: 0,
  imported_bots: 0,
});

function report() {
  const days = Array.from({ length: 30 }, (_, i) =>
    new Date(Date.parse("2026-11-02T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10),
  );
  return {
    link: link(7, "spring", { group_id: 77 }),
    from: "2026-11-02",
    to: "2026-12-01",
    days: 30,
    bots_included: false,
    totals: totals(0),
    series: days.map((date) => ({ date, ...totals(0) })),
    previous: {
      from: "2026-10-03",
      to: "2026-11-01",
      days: 30,
      totals: totals(0),
      series: days.map((date) => ({ date, ...totals(0) })),
    },
    breakdowns: { referrer_host: [], country: [], device: [], browser: [], os: [] },
    today: "2026-12-01",
    destination_history: [],
    group: {
      id: 77,
      total_clicks: 0,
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
          clicks: 0,
        },
        {
          id: 8,
          slug: "spring-bs",
          short_url: "https://links.example.com/spring-bs",
          channel: "bluesky",
          channel_name: "Bluesky",
          utm_source: "bluesky",
          utm_medium: "social",
          clicks: 0,
        },
      ],
    },
  };
}

/** What a download did: the file name, the URL, and the Blob behind it. */
interface Download {
  name: string;
  href: string;
  blob: Blob | null;
}

/**
 * Records downloads instead of starting them: the `<a download>` that the admin clicks, and
 * the Blob of each `URL.createObjectURL()` call.
 */
function watchDownloads() {
  const downloads: Download[] = [];
  const blobs = new Map<string, Blob>();
  const create = URL.createObjectURL.bind(URL);
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
    const url = create(b);
    if (b instanceof Blob) blobs.set(url, b);
    return url;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({
      name: this.download,
      href: this.getAttribute("href") ?? "",
      blob: blobs.get(this.getAttribute("href") ?? "") ?? null,
    });
  });
  return { downloads, objectUrl, click };
}

/** The squares of the drawing, from the path of the `role="img"` element. */
function drawnPath(img: HTMLElement): string {
  return img.querySelector("path")?.getAttribute("d") ?? "";
}

/** Every attribute value in the document. */
function allAttributes(): string[] {
  return [...document.querySelectorAll("*")].flatMap((el) =>
    [...el.attributes].map((a) => a.value),
  );
}

beforeEach(() => {
  localStorage.clear();
  clearReportCache();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("QR code of a link", () => {
  const routes = () => ({
    "GET /me": () => ({ body: ME }),
    "GET /domains/1/links/7/stats": () => ({ body: report() }),
    "GET /domains/1/channels": () => ({ body: { channels: [] } }),
  });

  it("opens a dialog with the code of the short URL, and downloads SVG and PNG files", async () => {
    goTo("/admin/links/7/stats");
    const { fetchMock } = mockApi(routes());
    const { downloads } = watchDownloads();
    render(<App />);
    const header = (await screen.findByRole("heading", { level: 1 })).closest(
      ".page-header",
    ) as HTMLElement;
    fireEvent.click(await within(header).findByRole("button", { name: "QR code" }));
    const dialog = await screen.findByRole("dialog", { name: "QR code" });
    const fetches = fetchMock.mock.calls.length;

    const url = "https://links.example.com/spring";
    const img = within(dialog).getByRole("img", { name: "QR code for links.example.com/spring" });
    const matrix = qrMatrix(url, "M");
    expect(drawnPath(img)).toBe(qrPath(matrix, 4));
    expect(img.getAttribute("viewBox")).toBe(`0 0 ${matrix.size + 8} ${matrix.size + 8}`);
    // Inline SVG elements, not an image file or a data: URL.
    expect(img.tagName.toLowerCase()).toBe("svg");
    expect(dialog.querySelector("img")).toBeNull();

    // The real PNG size: a whole number of pixels for each module, near 1,024.
    const side = (matrix.size + 8) * qrScale(matrix.size, 4, 1024);
    const sizeText = `PNG, ${side.toLocaleString("en-US")} × ${side.toLocaleString("en-US")} pixels`;
    expect(within(dialog).getByText(sizeText)).toBeTruthy();
    const pngButton = within(dialog).getByRole("button", { name: "Download PNG" });
    expect(pngButton.getAttribute("aria-describedby")).toBe(within(dialog).getByText(sizeText).id);

    fireEvent.click(within(dialog).getByRole("button", { name: "Download SVG" }));
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.name).toBe("links.example.com-spring.svg");
    expect(downloads[0]?.href).toMatch(/^blob:/);
    expect(downloads[0]?.blob?.type).toBe("image/svg+xml");
    expect(await downloads[0]?.blob?.text()).toBe(qrSvg(matrix, 4));

    fireEvent.click(pngButton);
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads[1]?.name).toBe("links.example.com-spring.png");
    expect(downloads[1]?.href).toMatch(/^blob:/);
    expect(downloads[1]?.blob?.type).toBe("image/png");
    const png = new Uint8Array(await ((downloads[1] as Download).blob as Blob).arrayBuffer());
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    expect(view.getUint32(16)).toBe(side); // IHDR width

    // The code is made in the browser: no request for it.
    expect(fetchMock.mock.calls.length).toBe(fetches);
    // The dialog closes with its button.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "QR code" })).toBeNull());
  });

  it("changes the code with Customize: error correction, PNG size, and quiet zone", async () => {
    goTo("/admin/links/7/stats");
    mockApi(routes());
    render(<App />);
    const header = (await screen.findByRole("heading", { level: 1 })).closest(
      ".page-header",
    ) as HTMLElement;
    fireEvent.click(await within(header).findByRole("button", { name: "QR code" }));
    const dialog = await screen.findByRole("dialog", { name: "QR code" });
    const url = "https://links.example.com/spring";
    const img = () => within(dialog).getByRole("img", { name: /^QR code for/ });
    expect(within(dialog).getByText("Customize").tagName.toLowerCase()).toBe("summary");
    expect((within(dialog).getByLabelText("Medium (15%)") as HTMLInputElement).checked).toBe(true);
    // Only these choices: no colors and no logo.
    expect(within(dialog).queryByLabelText(/color/i)).toBeNull();

    fireEvent.click(within(dialog).getByLabelText("High (30%)"));
    const high = qrMatrix(url, "H");
    expect(drawnPath(img())).toBe(qrPath(high, 4));

    fireEvent.click(within(dialog).getByLabelText("2,048 px"));
    const side = (high.size + 8) * qrScale(high.size, 4, 2048);
    expect(
      within(dialog).getByText(
        `PNG, ${side.toLocaleString("en-US")} × ${side.toLocaleString("en-US")} pixels`,
      ),
    ).toBeTruthy();

    const zone = within(dialog).getByLabelText("Quiet zone") as HTMLSelectElement;
    expect([...zone.options].map((o) => o.value)[0]).toBe("4");
    fireEvent.change(zone, { target: { value: "6" } });
    expect(drawnPath(img())).toBe(qrPath(high, 6));
    expect(img().getAttribute("viewBox")).toBe(`0 0 ${high.size + 12} ${high.size + 12}`);
  });

  it("has a QR code for each link of the channel card, with its own file name", async () => {
    goTo("/admin/links/7/stats");
    mockApi(routes());
    const { downloads } = watchDownloads();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Channel links" });
    fireEvent.click(
      within(card).getByRole("button", { name: "QR code for links.example.com/spring-bs" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "QR code" });
    const img = within(dialog).getByRole("img", {
      name: "QR code for links.example.com/spring-bs",
    });
    expect(drawnPath(img)).toBe(qrPath(qrMatrix("https://links.example.com/spring-bs"), 4));
    fireEvent.click(within(dialog).getByRole("button", { name: "Download SVG" }));
    expect(downloads.map((d) => d.name)).toEqual(["links.example.com-spring-bs.svg"]);
  });

  it("says so when the browser cannot make a PNG file", async () => {
    goTo("/admin/links/7/stats");
    vi.stubGlobal("CompressionStream", undefined);
    mockApi(routes());
    const { downloads } = watchDownloads();
    render(<App />);
    const header = (await screen.findByRole("heading", { level: 1 })).closest(
      ".page-header",
    ) as HTMLElement;
    fireEvent.click(await within(header).findByRole("button", { name: "QR code" }));
    const dialog = await screen.findByRole("dialog", { name: "QR code" });
    const png = within(dialog).getByRole("button", { name: "Download PNG" });
    expect(png.getAttribute("aria-disabled")).toBe("true");
    const note = within(dialog).getByText(/This browser cannot make a PNG file/);
    expect(png.getAttribute("aria-describedby")?.split(" ")).toContain(note.id);
    fireEvent.click(png);
    fireEvent.click(within(dialog).getByRole("button", { name: "Download SVG" }));
    await waitFor(() =>
      expect(downloads.map((d) => d.name)).toEqual(["links.example.com-spring.svg"]),
    );
  });

  it("has a QR code button on each row of the links list", async () => {
    goTo("/admin/links");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [link(7, "spring")], nextCursor: null } }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "QR code for /spring" }));
    const dialog = await screen.findByRole("dialog", { name: "QR code" });
    expect(
      within(dialog).getByRole("img", { name: "QR code for links.example.com/spring" }),
    ).toBeTruthy();
  });
});

describe("QR code on the new-link form", () => {
  const routes = (taken: string[] = []) => ({
    "GET /me": () => ({ body: ME }),
    "GET /domains/1/utm-templates": () => ({ body: { templates: [], channels: [] } }),
    "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    ...Object.fromEntries(
      ["Launch", "launch-2", "taken"].map((s) => [
        `GET /domains/1/slug-check?slug=${s}`,
        () => ({
          body: taken.includes(s)
            ? { available: false, message: "This slug is taken." }
            : { available: true, slug: s.toLowerCase() },
        }),
      ]),
    ),
  });

  beforeEach(() => goTo("/admin/links/new"));

  it("is a preview of the available slug, with no working download before the save", async () => {
    const { fetchMock } = mockApi(routes(["taken"]));
    const { downloads, objectUrl } = watchDownloads();
    render(<App />);
    const card = await screen.findByRole("region", { name: "QR code" });
    // A random slug is not known before the save.
    expect(within(card).queryByRole("img")).toBeNull();
    expect(within(card).getByText(/shows here when you type a custom slug/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Custom"));
    fireEvent.input(await screen.findByLabelText("Custom slug"), { target: { value: "Launch" } });
    const img = await within(card).findByRole("img", {
      name: "QR code for links.example.com/launch",
    });
    // The slug is lowercase on this domain, as the server stores it.
    expect(drawnPath(img)).toBe(qrPath(qrMatrix("https://links.example.com/launch"), 4));

    const hint = within(card).getByText("Save the link to download its QR code.");
    for (const name of ["Download SVG", "Download PNG"]) {
      const button = within(card).getByRole("button", { name });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
      fireEvent.click(button);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(downloads).toEqual([]);
    expect(objectUrl).not.toHaveBeenCalled();
    const fetches = fetchMock.mock.calls.length;

    // The code follows the slug.
    fireEvent.input(screen.getByLabelText("Custom slug"), { target: { value: "launch-2" } });
    const next = await within(card).findByRole("img", {
      name: "QR code for links.example.com/launch-2",
    });
    expect(drawnPath(next)).toBe(qrPath(qrMatrix("https://links.example.com/launch-2"), 4));
    expect(drawnPath(next)).not.toBe(qrPath(qrMatrix("https://links.example.com/launch"), 4));
    // Only the slug check asked the server: the code needs no request.
    expect(
      fetchMock.mock.calls.slice(fetches).map((c) => new URL(String(c[0]), location.href).pathname),
    ).toEqual(["/admin/api/domains/1/slug-check"]);

    // A slug that is not available has no code.
    fireEvent.input(screen.getByLabelText("Custom slug"), { target: { value: "taken" } });
    await within(card).findByText(/shows here when you type a custom slug/);
    expect(within(card).queryByRole("img")).toBeNull();
  });
});

describe("QR code of the authenticator app", () => {
  const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const URI = `otpauth://totp/CLCK:owner%40example.com?secret=${SECRET}&issuer=CLCK&algorithm=SHA1&digits=6&period=30`;

  it("only shows the code: no download, no Customize, no Blob, and no otpauth: text", async () => {
    goTo("/admin/account");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /account/passkeys": () => ({ body: { passkeys: [] } }),
      "GET /account/sessions": () => ({ body: { sessions: [], trustedBrowsers: [] } }),
      "POST /account/totp/start": () => ({ body: { secret: SECRET, uri: URI } }),
    });
    const { objectUrl, click } = watchDownloads();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up an authenticator app" }));
    const img = await screen.findByRole("img", { name: "QR code for your authenticator app" });
    // The same drawing as a link code, from the otpauth: URI.
    expect(drawnPath(img)).toBe(qrPath(qrMatrix(URI, "M"), 4));
    const card = img.closest(".card") as HTMLElement;
    expect(within(card).queryByRole("button", { name: /download/i })).toBeNull();
    expect(within(card).queryByRole("link", { name: /download/i })).toBeNull();
    expect(within(card).queryByText("Customize")).toBeNull();
    expect(document.querySelector("details, a[download], img")).toBeNull();
    expect(objectUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    const attributes = allAttributes();
    expect(attributes.some((v) => v.includes("otpauth:"))).toBe(false);
    expect(attributes.some((v) => v.includes("blob:"))).toBe(false);
    expect(attributes.some((v) => v.includes(SECRET))).toBe(false);
  });
});
