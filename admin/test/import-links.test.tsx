import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkBatches } from "../../shared/importers/batches";
import {
  dryRun as bitlyDryRun,
  fingerprintSettings as bitlyFingerprintSettings,
  DEFAULT_BITLY_SETTINGS,
} from "../../shared/importers/bitly/index";
import {
  dryRun as csvDryRun,
  fingerprintSettings as csvFingerprintSettings,
  DEFAULT_CSV_SETTINGS,
} from "../../shared/importers/csv/index";
import { fingerprint } from "../../shared/importers/fingerprint";
import type { ImportContext, ImportLink } from "../../shared/importers/types";
import BITLY_CURRENT from "../../test/fixtures/bitly/current.csv?raw";
import GENERIC_CSV from "../../test/fixtures/csv/generic.csv?raw";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import {
  createEngine,
  type FromWorker,
  type LinksSettings,
  READ_CHUNK,
  type ToWorker,
} from "../src/import/engine";
import { goTo, type Handler, ME, mockApi } from "./helpers";

/**
 * The import screen with a CSV file or a Bitly export (docs/plan-phase-5.md, Task 6). The Web
 * Worker runs in the test's own thread (the same engine as admin/src/import-worker.ts), with
 * the real importers and the fixture files. The admin API is mocked.
 */

/** Every IP address of the two fixtures (their `IP` columns, which are never read). */
const IPS = ["192.0.2.", "198.51.100.", "203.0.113.", "2001:db8"];

class FakeWorker {
  static created: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  readonly options: WorkerOptions | undefined;
  private readonly handle = createEngine((message) => {
    setTimeout(() => this.onmessage?.({ data: message } as MessageEvent<FromWorker>), 0);
  });
  constructor(url: URL | string, options?: WorkerOptions) {
    this.url = String(url);
    this.options = options;
    FakeWorker.created.push(this);
  }
  postMessage(message: ToWorker): void {
    if (this.broken) {
      // A worker whose file did not load: one `error` event, and no answer to any message.
      if (!this.errored) setTimeout(() => this.onerror?.(), 0);
      this.errored = true;
      return;
    }
    setTimeout(() => void this.handle(message), 0);
  }
  terminate(): void {
    this.terminated = true;
  }
  /** The next workers that are made fail to load (Phase 5 review, F6). */
  static breakNext = 0;
  terminated = false;
  private errored = false;
  private readonly broken = FakeWorker.breakNext-- > 0;
}

const STATE_EMPTY = {
  runs: [],
  holder: { state: "none", runId: null },
  budget: { allowed: 75_000, resetsAt: "2026-12-03T00:00:00.000Z" },
  yourls: null,
};

function runOf(kind: "csv" | "bitly", o: Record<string, unknown> = {}) {
  return {
    id: 7,
    kind,
    source: "admin",
    status: "running",
    fingerprint: "b".repeat(64),
    settings: {},
    report: null,
    linksTotal: 10,
    linksDone: 3,
    totalsTotal: 0,
    totalsDone: 0,
    rowsWritten: 0,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...o,
  };
}

let nextId = 100;
const linksHandler: Handler = (body) => ({
  body: {
    results: (body as { links: { slug: string }[] }).links.map((l) => ({
      slug: l.slug,
      id: nextId++,
      status: "created",
    })),
  },
});

function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /me": () => ({ body: ME }),
    "GET /domains/1/import/runs": () => ({ body: STATE_EMPTY }),
    "GET /domains/1/import/links": () => ({ body: { links: [], next: null } }),
    ...extra,
  };
}

function file(text: string | Uint8Array<ArrayBuffer>, name = "links.csv"): File {
  return new File([text], name, { type: "text/csv" });
}

async function chooseSource(name: RegExp): Promise<void> {
  const source = await screen.findByRole("group", { name: "What do you import?" });
  fireEvent.click(within(source).getByRole("radio", { name }));
}

async function chooseFile(label: string, f: File): Promise<void> {
  const input = (await screen.findByLabelText(label)) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [f] } });
}

/** Submits the form of the dry run, as Enter in a field of it does. */
async function submitDryRun(): Promise<void> {
  // The button is never `disabled`: it is `aria-disabled` while a step runs (the file is read).
  // One turn first, so the screen has drawn the step that the last event started.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const button = screen.getByRole("button", { name: /^Run the dry run/ }) as HTMLButtonElement;
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
  expect(button.disabled).toBe(false);
  fireEvent.submit(button.closest("form") as HTMLFormElement);
}

async function dryRunDone(): Promise<void> {
  await screen.findByRole("heading", { name: "Dry run result" });
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Run the dry run again" }).getAttribute("aria-disabled"),
    ).toBeNull(),
  );
}

const startButton = () =>
  screen.getByRole("button", { name: /^(Start import|Resume the import)$/ }) as HTMLButtonElement;

/**
 * Every control of the screen is a native control that the keyboard reaches: a button, a
 * link, a field with a label, or a disclosure. None has a positive tabindex, and each takes
 * the focus.
 */
function checkKeyboardControls(): void {
  const main = document.querySelector("main") ?? document.body;
  const controls = main.querySelectorAll<HTMLElement>(
    "button, a[href], input, select, textarea, summary, [tabindex]",
  );
  expect(controls.length).toBeGreaterThan(5);
  for (const el of controls) {
    const tab = el.getAttribute("tabindex");
    expect(tab === null || Number(tab) <= 0, el.outerHTML.slice(0, 80)).toBe(true);
    if (el instanceof HTMLButtonElement) {
      expect(el.type === "button" || el.type === "submit", el.outerHTML.slice(0, 80)).toBe(true);
      expect(el.textContent?.trim(), el.outerHTML.slice(0, 80)).not.toBe("");
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
      const named =
        (el.labels?.length ?? 0) > 0 ||
        el.closest("label") !== null ||
        el.hasAttribute("aria-label") ||
        el.hasAttribute("aria-labelledby");
      expect(named, el.outerHTML.slice(0, 80)).toBe(true);
    }
    if (
      !(el as HTMLButtonElement).disabled &&
      el.closest("details:not([open])") === null &&
      el.closest("[hidden]") === null &&
      el.closest("dialog:not([open])") === null
    ) {
      el.focus();
      expect(document.activeElement, el.outerHTML.slice(0, 80)).toBe(el);
    }
  }
}

describe("Import screen: CSV and Bitly", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    FakeWorker.created = [];
    FakeWorker.breakNext = 0;
    vi.stubGlobal("Worker", FakeWorker);
    goTo("/admin/import");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("goes through each step of a CSV import with native controls, and keeps the focus on the source", async () => {
    const { calls } = mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: runOf("csv"), needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/7/links": linksHandler,
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    // The new source step keeps the focus on its radio button.
    const csvRadio = (await screen.findByRole("radio", { name: /CSV file/ })) as HTMLInputElement;
    expect(csvRadio.checked).toBe(true);
    // Its description is in its label only, so a screen reader reads it one time (Task 12).
    expect(csvRadio.labels?.[0]?.textContent).toContain(
      "A file with the columns slug and destination",
    );
    expect(csvRadio.hasAttribute("aria-describedby")).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(csvRadio));
    expect(screen.getByRole("heading", { level: 1, name: "Import links" })).toBeTruthy();
    checkKeyboardControls();

    await chooseFile(
      "CSV file",
      file(
        [
          "slug,destination,title,tags,created_at,clicks,ip",
          "one,https://example.com/1,One,a;b,2026-11-28,5,192.0.2.10",
          "two,https://example.com/2,,,,,198.51.100.7",
        ].join("\n"),
      ),
    );
    expect(await screen.findByText(/Columns that are not read:/)).toBeTruthy();
    expect(screen.getByText(/ip\. Their cells are never read/)).toBeTruthy();
    // Click counts: three radio buttons; the file has counts, so "import" is the default.
    const clicks = screen.getByRole("group", { name: "Click counts" });
    expect(within(clicks).getAllByRole("radio")).toHaveLength(3);
    expect(
      (within(clicks).getByRole("radio", { name: /Import the click counts/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (screen.getByRole("checkbox", { name: "Add tags to links that exist" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    await submitDryRun();
    await dryRunDone();
    checkKeyboardControls();
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(screen.getByText("2 new links")).toBeTruthy();

    fireEvent.click(startButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.path)).toEqual([
      "/domains/1/import/runs",
      "/domains/1/import/runs/7/links",
      "/domains/1/import/runs/7/finish",
    ]);
    expect(posts[0]?.body).toMatchObject({
      kind: "csv",
      settings: { timeZone: "UTC", clicks: "import", addTags: false, maxRowsPerDay: 0 },
      totalsTotal: 0,
      linksTotal: 2,
    });
    // The run keeps numbers only of the dry run.
    const report =
      (posts[0]?.body as { report: Record<string, unknown> } | undefined)?.report ?? {};
    expect(Object.keys(report).sort()).toEqual(["counts", "safety", "writes"]);
    const sent = (posts[1]?.body as { links: ImportLink[] } | undefined)?.links ?? [];
    expect(sent[0]).toMatchObject({
      slug: "one",
      tags: ["a", "b"],
      imported_click_offset: 5,
      created_at: Date.UTC(2026, 10, 28),
    });
    expect(sent[1]).toMatchObject({ slug: "two", imported_click_offset: null, created_at: null });
    const text = JSON.stringify(calls.map((c) => c.body));
    for (const ip of IPS) expect(text).not.toContain(ip);
  });

  it("shows the reader's text at the file field and in the error summary for a file that is not UTF-8", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    await chooseSource(/CSV file/);
    // "slug,destination\na\xff,…": a byte that is not UTF-8 on line 2.
    const bytes = new Uint8Array([
      ...new TextEncoder().encode("slug,destination\nab"),
      0xff,
      ...new TextEncoder().encode(",https://example.com/\n"),
    ]);
    await chooseFile("CSV file", file(bytes));
    const message = await screen.findByText(/Line 2 of the file has bytes that are not UTF-8/, {
      selector: "#import-file-error",
    });
    expect(message.textContent).toContain('Save it again as "CSV UTF-8');
    const input = screen.getByLabelText("CSV file") as HTMLInputElement;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("import-file-error");
    const summary = screen.getByRole("heading", { name: "There is a problem" })
      .parentElement as HTMLElement;
    const link = within(summary).getByRole("link", { name: /not UTF-8/ });
    expect(link.getAttribute("href")).toBe("#import-file");
    fireEvent.click(link);
    expect(document.activeElement).toBe(input);

    // A UTF-16 file, a semicolon file, and a file over 64 MB: each with its own text.
    await chooseFile("CSV file", file(new Uint8Array([0xff, 0xfe, 0x73, 0x00])));
    expect(
      await screen.findByText(/The file is UTF-16, not UTF-8/, { selector: "#import-file-error" }),
    ).toBeTruthy();
    await chooseFile("CSV file", file("slug;destination\na;https://example.com/\n"));
    expect(
      await screen.findByText(/separated by a semicolon/, { selector: "#import-file-error" }),
    ).toBeTruthy();
    const big = file("slug,destination\n");
    Object.defineProperty(big, "size", { value: 65 * 1024 * 1024 });
    const workersBefore = FakeWorker.created.length;
    await chooseFile("CSV file", big);
    expect(
      await screen.findByText(/larger than 64 MB/, { selector: "#import-file-error" }),
    ).toBeTruthy();
    expect(FakeWorker.created.length).toBe(workersBefore);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("skips a slug that YOURLS gave out (Q54), with the numbers of the domain", async () => {
    mockApi(
      routes({
        "GET /domains/1/import/runs": () => ({
          body: { ...STATE_EMPTY, yourls: { nextId: "12", convert: 36 } },
        }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    await chooseFile(
      "CSV file",
      file("slug,destination\n5,https://example.com/5\nfresh,https://example.com/f\n"),
    );
    await submitDryRun();
    await dryRunDone();
    const rows = screen.getByRole("table", { name: "Rows that are renamed, kept, or skipped" });
    expect(
      within(rows).getByText("YOURLS gave out this slug, and it is not a CLCK link."),
    ).toBeTruthy();
    expect(screen.getByText("1 new link")).toBeTruthy();
  });

  it("blocks Start import until each case collision group has a pick", async () => {
    const { calls } = mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: runOf("csv"), needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/7/links": linksHandler,
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    await chooseFile(
      "CSV file",
      file(
        [
          "slug,destination",
          "Promo,https://example.com/upper",
          "promo,https://example.com/lower",
          "Sale,https://example.com/s1",
          "SALE,https://example.com/s2",
          "x,https://example.com/x",
        ].join("\n"),
      ),
    );
    await submitDryRun();
    await dryRunDone();
    expect(screen.getByText(/The import cannot start yet/)).toBeTruthy();
    expect(screen.getByText(/2 slugs collide in lowercase/)).toBeTruthy();
    expect(screen.getByText(/2 groups have no pick yet/)).toBeTruthy();
    // Start import says what is missing, with a link to each field, and sends nothing.
    fireEvent.click(startButton());
    const summary = (await screen.findByRole("heading", { name: "There is a problem" }))
      .parentElement as HTMLElement;
    const links = within(summary).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      "Choose the one that keeps the slug promo.",
      "Choose the one that keeps the slug sale.",
    ]);
    fireEvent.click(links[0] as HTMLElement);
    expect(document.activeElement).toBe(screen.getByLabelText("promo"));
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    // One pick: still blocked. Both picks, and the dry run again: it starts.
    fireEvent.change(screen.getByLabelText("promo"), { target: { value: "Promo" } });
    fireEvent.click(startButton());
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.change(screen.getByLabelText("sale"), { target: { value: "SALE" } });
    fireEvent.click(startButton());
    expect(
      await within(
        screen.getByRole("heading", { name: "There is a problem" }).parentElement as HTMLElement,
      ).findByRole("link", { name: /Run the dry run again before you import/ }),
    ).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await submitDryRun();
    await dryRunDone();
    expect(screen.queryByText(/The import cannot start yet/)).toBeNull();
    fireEvent.click(startButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    const start = calls.find((c) => c.method === "POST" && c.path === "/domains/1/import/runs");
    expect(start?.body).toMatchObject({
      settings: {
        choices: {
          caseCollisions: {
            promo: { keep: "Promo", others: "skip" },
            sale: { keep: "SALE", others: "skip" },
          },
        },
      },
    });
  });

  it("keeps Run the dry run on before a file is chosen, and says what is missing at the file field", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    for (const [source, label] of [
      [/CSV file/, "CSV file"],
      [/Bitly export/, "Bitly export (CSV file)"],
    ] as const) {
      await chooseSource(source);
      const input = (await screen.findByLabelText(label)) as HTMLInputElement;
      const button = screen.getByRole("button", { name: "Run the dry run" }) as HTMLButtonElement;
      // Not off, in any way: a keyboard and a screen reader reach it and can press it.
      expect(button.disabled).toBe(false);
      expect(button.hasAttribute("aria-disabled")).toBe(false);
      expect(input.getAttribute("aria-invalid")).toBe("false");
      fireEvent.click(button);
      const error = await screen.findByText("Choose a file first.");
      // The message is the error of the file field, and the field has the focus.
      expect(error.closest("p")?.id).toBe("import-file-error");
      expect(input.getAttribute("aria-describedby")).toContain("import-file-error");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      await waitFor(() => expect(document.activeElement).toBe(input));
      expect(screen.queryByRole("heading", { name: "There is a problem" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Dry run result" })).toBeNull();
    }
    // Nothing was read and nothing was sent.
    expect(FakeWorker.created).toHaveLength(0);
    expect(calls.every((c) => c.method === "GET")).toBe(true);

    // With a file, the message goes, and the button is `aria-disabled` only while a step runs.
    await chooseFile(
      "Bitly export (CSV file)",
      file(
        "Link,Custom Link,Date Created,Title,Destination URL,Engagements,Status\nhttps://links.example.com/a,,1/2/2026,T,https://example.com/a,1,Active\n",
      ),
    );
    await waitFor(() => expect(screen.queryByText("Choose a file first.")).toBeNull());
    const button = screen.getByRole("button", { name: "Run the dry run" }) as HTMLButtonElement;
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(button.disabled).toBe(false);
    // A press while the file is read starts nothing.
    fireEvent.click(button);
    await screen.findByRole("group", { name: "Short domain of the links" });
    await waitFor(() => expect(button.hasAttribute("aria-disabled")).toBe(false));
    expect(screen.queryByRole("heading", { name: "Dry run result" })).toBeNull();
    await submitDryRun();
    await dryRunDone();
  });

  it("makes a new worker after a worker error, and says to reload when that one fails too (F6)", async () => {
    mockApi(routes());
    render(<App />);
    await chooseSource(/CSV file/);
    const csv = () => file("slug,destination\na,https://example.com/a\n");
    const idle = () =>
      waitFor(() =>
        expect((screen.getByLabelText("CSV file") as HTMLInputElement).disabled).toBe(false),
      );

    // The first worker does not load: one error event, then no answer to anything.
    FakeWorker.breakNext = 1;
    await chooseFile("CSV file", csv());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The file could not be read. Try again.",
    );
    await idle();
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]?.terminated).toBe(true);

    // The next try makes a new worker. Before, it waited for the dead one, with every control off.
    await chooseFile("CSV file", csv());
    expect(await screen.findByText(/Columns that are read:/)).toBeTruthy();
    expect(FakeWorker.created).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    await submitDryRun();
    await dryRunDone();

    // Two workers in a row that fail: the files of this tab are old. The text says what to do.
    FakeWorker.breakNext = 2;
    // The session of the dry run is alive; a new screen starts with a new worker.
    cleanup();
    clearReportCache();
    goTo("/admin/import");
    render(<App />);
    await chooseSource(/CSV file/);
    await chooseFile("CSV file", csv());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The file could not be read. Try again.",
    );
    await idle();
    await chooseFile("CSV file", csv());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "The file could not be read again. Reload the page, then choose the file again.",
      ),
    );
    await idle();
    expect(FakeWorker.created).toHaveLength(4);
    expect(FakeWorker.created.slice(2).every((w) => w.terminated)).toBe(true);
  });

  it("estimates the days and the Safe Browsing checks with the plan values of the install (I5)", async () => {
    const lines = ["slug,destination"];
    for (let i = 0; i < 60; i++) lines.push(`p${i},https://a${i}.example.com/p/q?x=${i}`);
    const csv = lines.join("\n");
    const dryRunOf = async (me: Record<string, unknown>) => {
      cleanup();
      clearReportCache();
      mockApi(routes({ "GET /me": () => ({ body: me }) }));
      goTo("/admin/import");
      render(<App />);
      await chooseSource(/CSV file/);
      await chooseFile("CSV file", file(csv));
      await screen.findByText(/Columns that are read:/);
      await submitDryRun();
      await dryRunDone();
      return (screen.getByRole("heading", { name: "Rows and days" }).parentElement as HTMLElement)
        .textContent as string;
    };
    // The Free plan values: a write budget, and a share of 40 hashes in a daily checks run.
    const free = await dryRunOf({ ...ME, safeBrowsing: true, freePlanValues: true });
    expect(free).toContain("With the Free plan values");
    expect(free).toMatch(/that takes about \d\d days with the Free plan values\./);
    // The Paid plan values: no write budget, and one checks run for these links.
    const paid = await dryRunOf({ ...ME, safeBrowsing: true, freePlanValues: false });
    expect(paid).toContain("The write budget is off (the Workers Paid plan values)");
    expect(paid).toContain("the import has no daily limit");
    expect(paid).toContain(
      "that takes about 1 checks run with the Paid plan values (one run a day).",
    );
    expect(paid).not.toContain("Free plan values");
  });

  it("shows where the click count of a Bitly row goes when its custom back-half is not imported", async () => {
    mockApi(routes());
    render(<App />);
    await chooseSource(/Bitly export/);
    // The CLCK domain is the short domain of the file, so it is chosen.
    await chooseFile(
      "Bitly export (CSV file)",
      file(
        [
          "Link,Custom Link,Date Created,Title,Destination URL,Engagements,Status",
          "https://links.example.com/3abc,https://links.example.com/login,1/2/2026,T,https://example.com/a,500,Active",
          "https://links.example.com/admin,https://links.example.com/api,1/2/2026,T,https://example.com/b,70,Active",
        ].join("\n"),
        "bitly.csv",
      ),
    );
    await screen.findByRole("group", { name: "Short domain of the links" });
    await submitDryRun();
    await dryRunDone();
    // `login` is a reserved path: the 500 clicks go on `3abc`, the other link of the row.
    const lost = screen.getByRole("table", { name: "Rows whose click count is not imported" });
    // Neither `admin` nor `api` is imported: the row is listed, with its count.
    expect(within(lost).getAllByRole("row")).toHaveLength(2);
    expect(within(lost).getByText("api")).toBeTruthy();
    expect(within(lost).getByText("70")).toBeTruthy();
    expect(screen.getByText("1 new link")).toBeTruthy();
  });

  it("imports a Bitly export: the short domain, tombstones, and no IP address in any request", async () => {
    const { calls } = mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: runOf("bitly"), needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/7/links": linksHandler,
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/Bitly export/);
    await chooseFile("Bitly export (CSV file)", file(BITLY_CURRENT, "bitly.csv"));
    const hosts = await screen.findByRole("group", { name: "Short domain of the links" });
    const radios = await within(hosts).findAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(["brand.example", "bit.ly"]);
    // The CLCK domain is not in the file: no default, and the dry run says what to choose.
    await submitDryRun();
    const summary = (await screen.findByRole("heading", { name: "There is a problem" }))
      .parentElement as HTMLElement;
    fireEvent.click(within(summary).getByRole("link", { name: /Choose the short domain/ }));
    expect(document.activeElement).toBe(
      within(hosts).getByRole("radio", { name: /brand\.example/ }),
    );
    expect(
      screen.getByText("Choose the short domain of the links to import.", {
        selector: "#import-host-error",
      }),
    ).toBeTruthy();
    fireEvent.click(within(hosts).getByRole("radio", { name: /brand\.example/ }));
    expect(
      (screen.getByRole("radio", { name: /Keep the slug taken/ }) as HTMLInputElement).checked,
    ).toBe(true);
    await submitDryRun();
    await dryRunDone();
    // The dry run lists the date samples, the short domains, and the collision note (Q137).
    expect(screen.getByRole("table", { name: "Date samples" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Short domains of the file" })).toBeTruthy();
    expect(screen.getByText(/CLCK compares slugs without case/, { exact: false })).toBeTruthy();
    expect(screen.getByText(/2 links deleted at Bitly, made as deleted links/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep the first one of each group" }));
    await submitDryRun();
    await dryRunDone();
    fireEvent.click(startButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]?.body).toMatchObject({
      kind: "bitly",
      settings: {
        host: "brand.example",
        dates: "mdy",
        deleted: "tombstone",
        clicks: "import",
        maxRowsPerDay: 0,
      },
      totalsTotal: 0,
    });
    const sent = posts
      .filter((c) => c.path.endsWith("/links"))
      .flatMap((c) => (c.body as { links: ImportLink[] }).links);
    expect(sent.filter((l) => l.deleted).map((l) => l.slug)).toEqual(["7gone00", "old-promo"]);
    const text = JSON.stringify(calls.map((c) => c.body));
    for (const ip of IPS) expect(text).not.toContain(ip);
  });

  it("asks for the domain name before it sets click counts to 0, with the links that go to 0", async () => {
    const { calls } = mockApi(
      routes({
        "GET /domains/1/import/links": () => ({
          body: {
            links: [
              {
                slug: "a",
                destination: "https://example.com/a",
                source: "csv-import",
                deleted: false,
                importKind: "csv",
                offset: 12,
                createdAt: Date.UTC(2026, 0, 1),
                tags: [],
              },
            ],
            next: null,
          },
        }),
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: runOf("csv"), needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/7/links": () => ({
          body: { results: [{ slug: "a", id: 1, status: "matched" }] },
        }),
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    await chooseFile("CSV file", file("slug,destination,clicks\na,https://example.com/a,99\n"));
    // The settings are off while the file is read.
    await screen.findByText(/Columns that are read:/);
    fireEvent.click(await screen.findByRole("radio", { name: "Set the click counts to 0" }));
    await submitDryRun();
    await dryRunDone();
    expect(
      within(screen.getByRole("table", { name: "Click counts that change" })).getByText("12"),
    ).toBeTruthy();
    fireEvent.click(startButton());
    const dialog = await screen.findByRole("dialog", {
      name: "Set the click counts of this file to 0 on links.example.com?",
    });
    expect(within(dialog).getByText("a: 12 → 0")).toBeTruthy();
    // Cancel has the focus first; an empty or wrong name never confirms.
    const confirm = within(dialog).getByRole("button", { name: "Set to 0 and import" });
    fireEvent.click(confirm);
    expect(within(dialog).getByText("Type links.example.com exactly.")).toBeTruthy();
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "links.example.co" },
    });
    fireEvent.click(confirm);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "links.example.com" },
    });
    fireEvent.click(confirm);
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    expect(
      calls.find((c) => c.path === "/domains/1/import/runs" && c.method === "POST")?.body,
    ).toMatchObject({
      settings: { clicks: "reset" },
      confirm: "links.example.com",
    });
  });

  it("does not send a batch again whose links are imported, and reads the tags only for Add tags", async () => {
    // 150 of the 250 links of the file are imported already, with the same count and date.
    const at = Date.UTC(2026, 0, 2);
    const { calls } = mockApi(
      routes({
        "GET /domains/1/import/links": () => ({
          body: {
            links: Array.from({ length: 150 }, (_, i) => ({
              id: i + 1,
              slug: `s${i}`,
              destination: `https://example.com/${i}`,
              source: "csv-import",
              deleted: false,
              importKind: "csv",
              offset: i,
              createdAt: at,
            })),
            next: null,
          },
        }),
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: runOf("csv"), needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/7/links": linksHandler,
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    const lines = ["slug,destination,clicks,created_at,tags"];
    for (let i = 0; i < 250; i++) lines.push(`s${i},https://example.com/${i},${i},2026-01-02,a`);
    await chooseFile("CSV file", file(lines.join("\n")));
    await screen.findByText(/Columns that are read:/);
    await submitDryRun();
    await dryRunDone();
    // No dry run but one with "Add tags to links that exist" asks for the tags of the links.
    const reads = () => calls.filter((c) => c.path.startsWith("/domains/1/import/links"));
    expect(reads().map((c) => c.path)).toEqual(["/domains/1/import/links?after="]);

    fireEvent.click(startButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    // The first batch (s0 to s99) is imported and the same: it is not sent. The second has new
    // links, and the last batch is always sent.
    const sent = calls.filter((c) => c.path === "/domains/1/import/runs/7/links");
    expect(sent.map((c) => (c.body as { start: number }).start)).toEqual([100, 200]);
    // Its 100 links count as imported already.
    expect(screen.getByText(/150 links are new, 100 were already imported/)).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Add tags to links that exist" }));
    await submitDryRun();
    await waitFor(() => expect(reads()).toHaveLength(2));
    expect(reads()[1]?.path).toBe("/domains/1/import/links?after=&tags=1");
  });

  it("names an open import of another kind, goes on with it, or stops it", async () => {
    const open = runOf("bitly", {
      status: "paused",
      settings: {
        host: "brand.example",
        dates: "dmy",
        deleted: "skip",
        clicks: "keep",
        choices: {},
        maxRowsPerDay: 500,
      },
    });
    let stopped = false;
    const { calls } = mockApi(
      routes({
        "GET /domains/1/import/runs": () => ({
          body: { ...STATE_EMPTY, runs: stopped ? [{ ...open, status: "stopped" }] : [open] },
        }),
        "POST /domains/1/import/runs/7/stop": () => {
          stopped = true;
          return { body: { run: { ...open, status: "stopped" } } };
        },
      }),
    );
    render(<App />);
    const note = await screen.findByRole("heading", { name: "An import is not finished" });
    const card = note.parentElement as HTMLElement;
    expect(card.textContent).toContain("Bitly export");
    expect(card.textContent).toContain("paused, 3 of 10 links");

    // Go on with it: the screen switches to Bitly, with the run's settings.
    fireEvent.click(within(card).getByRole("button", { name: "Go on with it (Bitly export)" }));
    const fileInput = await screen.findByLabelText("Bitly export (CSV file)");
    await waitFor(() => expect(document.activeElement).toBe(fileInput));
    expect((screen.getByRole("radio", { name: "Skip them" }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(
      (screen.getByRole("radio", { name: /Keep the click counts/ }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (screen.getByLabelText("Rows to write each day (optional)") as HTMLInputElement).value,
    ).toBe("500");

    // Stop this import: a confirm, then the stop route.
    fireEvent.click(screen.getByRole("button", { name: "Stop this import" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Stop the import into links.example.com?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop this import" }));
    expect(await screen.findByText("The import is stopped. Its links stay.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toEqual([
      { method: "POST", path: "/domains/1/import/runs/7/stop", body: {} },
    ]);
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "An import is not finished" })).toBeNull(),
    );
  });

  it("pauses at the budget, and Resume goes on with the open run without a new start", async () => {
    let started: { fingerprint: string } | null = null;
    let budgetHit = false;
    const { calls } = mockApi(
      routes({
        "GET /domains/1/import/runs": () => ({
          body: {
            ...STATE_EMPTY,
            runs: started
              ? [runOf("csv", { status: "paused", fingerprint: started.fingerprint })]
              : [],
          },
        }),
        "POST /domains/1/import/runs": (body) => {
          started = body as { fingerprint: string };
          return {
            status: 201,
            body: { run: runOf("csv", { fingerprint: started.fingerprint }), resumed: false },
          };
        },
        "POST /domains/1/import/runs/7/links": (body) => {
          if (!budgetHit) {
            budgetHit = true;
            return {
              status: 429,
              body: {
                error: {
                  code: "budget_reached",
                  message: "Today's limit is reached. Come back tomorrow and select Resume.",
                  retryAt: "2026-12-03T00:00:00.000Z",
                },
              },
            };
          }
          return linksHandler(body, {});
        },
        "POST /domains/1/import/runs/7/finish": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    await chooseSource(/CSV file/);
    await chooseFile("CSV file", file("slug,destination\na,https://example.com/a\n"));
    await submitDryRun();
    await dryRunDone();
    fireEvent.click(startButton());
    const note = await screen.findByText(/Today's limit is reached, and the import is paused/);
    expect(note.closest('[role="alert"]')).toBeTruthy();
    await waitFor(() => expect(startButton().textContent).toBe("Resume the import"));
    fireEvent.click(startButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/domains/1/import/runs",
      "/domains/1/import/runs/7/links",
      "/domains/1/import/runs/7/links",
      "/domains/1/import/runs/7/finish",
    ]);
  });
});

describe("the import engine for CSV and Bitly files", () => {
  /** Runs the engine as the worker does, and keeps the batches that it asks the page to send. */
  async function engineRun(
    kind: "csv" | "bitly",
    bytes: Uint8Array<ArrayBuffer>,
    settings: LinksSettings,
  ) {
    const messages: FromWorker[] = [];
    let waiter: ((m: FromWorker) => void) | null = null;
    const handle = createEngine((m) => {
      messages.push(m);
      if (m.type === "write") {
        void handle({
          type: "reply",
          call: m.call,
          value: (m.request as { links: ImportLink[] }).links.map((l, i) => ({
            slug: l.slug,
            id: i + 1,
            status: "created",
          })),
        });
        return;
      }
      if (m.type !== "progress") waiter?.(m);
    });
    const ask = (message: ToWorker) =>
      new Promise<FromWorker>((resolve) => {
        waiter = resolve;
        void handle(message);
      });
    const blob = new Blob([bytes]);
    const detected = await ask({ type: "detectLinks", kind, file: blob });
    expect(detected.type).toBe("detectedLinks");
    const dry = await ask({
      type: "dryRunLinks",
      file: blob,
      fileName: "f.csv",
      settings,
      caseSensitive: false,
      existing: [],
      now: Date.UTC(2026, 11, 2),
      hostname: "brand.example",
      reservation: null,
      freePlanValues: true,
    });
    if (dry.type !== "linksDryRunDone") throw new Error(JSON.stringify(dry));
    const imported = await ask({ type: "import", skipTotalsRows: 0 });
    expect(imported.type).toBe("imported");
    const batches = messages.flatMap((m) =>
      m.type === "write" ? [(m.request as { links: ImportLink[] }).links] : [],
    );
    return { dry: dry.result, batches };
  }

  it("gives the same batches and fingerprint as the importer in Node.js, over chunks of 1 MiB", async () => {
    // A file over two chunks, with a character of 4 bytes across the first chunk boundary.
    const line = (n: number, note: string) =>
      `s${n},https://example.com/${n},${note},${n % 50},192.0.2.${n % 250}\n`;
    let text = "slug,destination,note,clicks,ip\n";
    let bytesSoFar = text.length;
    let i = 0;
    while (bytesSoFar < READ_CHUNK - 1000) {
      const l = line(i++, "x".repeat(400));
      text += l;
      bytesSoFar += l.length;
    }
    const prefix = `s${i},https://example.com/${i},`;
    text += line(i++, `${"y".repeat(READ_CHUNK - 2 - bytesSoFar - prefix.length)}😀z`);
    for (let k = 0; k < 150; k++) text += line(i++, "after");
    const bytes = new TextEncoder().encode(text);
    expect(bytes[READ_CHUNK - 2]).toBe(0xf0);
    const context: ImportContext = {
      caseSensitive: false,
      now: Date.UTC(2026, 11, 2),
      existing: new Map(),
      hostname: "brand.example",
      reservation: null,
    };
    const csvSettings = { ...DEFAULT_CSV_SETTINGS, choices: {} };
    const csv = await engineRun("csv", bytes, { kind: "csv", settings: csvSettings });
    const node = await csvDryRun(() => [text], csvSettings, context);
    expect(csv.batches).toEqual(linkBatches(node.links));
    expect(csv.batches.length).toBeGreaterThan(20);
    expect(csv.dry.fingerprint).toBe(
      await fingerprint([bytes], csvFingerprintSettings(csvSettings, context)),
    );
    expect(JSON.stringify(csv.batches)).not.toContain("192.0.2.");

    const generic = new TextEncoder().encode(GENERIC_CSV);
    const choices = { caseCollisions: { mixed: { keep: "mixed", others: "skip" as const } } };
    const g = await engineRun("csv", generic, {
      kind: "csv",
      settings: { ...csvSettings, choices },
    });
    const gNode = await csvDryRun(() => [GENERIC_CSV], { ...csvSettings, choices }, context);
    expect(g.batches).toEqual(linkBatches(gNode.links));

    const bitlySettings = {
      ...DEFAULT_BITLY_SETTINGS,
      choices: { caseCollisions: { promo: { keep: "Promo", others: "skip" as const } } },
    };
    const b = await engineRun("bitly", new TextEncoder().encode(BITLY_CURRENT), {
      kind: "bitly",
      settings: bitlySettings,
    });
    const bNode = await bitlyDryRun(() => [BITLY_CURRENT], bitlySettings, context);
    expect(b.batches).toEqual(linkBatches(bNode.links));
    expect(b.dry.fingerprint).toBe(
      await fingerprint(
        [new TextEncoder().encode(BITLY_CURRENT)],
        bitlyFingerprintSettings(bitlySettings, context),
      ),
    );
    expect(JSON.stringify(b.batches)).not.toMatch(/192\.0\.2\.|2001:db8/);
  }, 60_000);
});
