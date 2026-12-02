import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BASIC from "../../test/fixtures/yourls/basic.sql?raw";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { createEngine, type FromWorker, type ToWorker } from "../src/import/engine";
import { goTo, type Handler, ME, memberMe, mockApi } from "./helpers";

/**
 * The import screen with a YOURLS dump (docs/plan-phase-2.md, Task 12). The CSV and Bitly
 * steps of Phase 5 are in import-links.test.tsx. The Web Worker runs in the test's own
 * thread here (the same engine as admin/src/import-worker.ts), with the real importer core
 * and the fixture dump. The admin API is mocked.
 */

/** Every IP address of the fixture basic.sql. */
const BASIC_IPS = [
  "192.0.2.10",
  "2001:db8::1",
  "198.51.100.23",
  "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
  "203.0.113.5",
  "::ffff:192.0.2.77",
  "203.0.113.250",
  "198.51.100.99",
  "2001:db8:abcd:12::5",
  "192.0.2.11",
  "192.0.2.12",
  "2001:db8::ff",
  "198.51.100.7",
  "192.0.2.150",
  "2001:db8::150",
  "192.0.2.1",
  "2001:db8::2",
  "203.0.113.77",
  "198.51.100.1",
  "192.0.2.33",
  "192.0.2.34",
  "2001:db8:0:0:0:0:0:44",
  "192.0.2.100",
  "192.0.2.35",
  "2001:db8:1::77",
  "192.0.2.200",
];

/** A Worker that runs the engine in this thread. */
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
  budget: { allowed: 75_000, resetsAt: "2026-12-02T00:00:00.000Z" },
};

const RUN = {
  id: 5,
  kind: "yourls",
  source: "admin",
  status: "running",
  fingerprint: "a".repeat(64),
  settings: {},
  report: null,
  linksTotal: 8,
  linksDone: 0,
  totalsTotal: 20,
  totalsDone: 0,
  rowsWritten: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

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

function finishHandler(): Handler {
  let calls = 0;
  return () => {
    calls += 1;
    return { body: calls === 1 ? { done: false, cursor: "d" } : { done: true, cursor: null } };
  };
}

function routes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /me": () => ({ body: ME }),
    "GET /domains/1/import/runs": () => ({ body: STATE_EMPTY }),
    "GET /domains/1/import/links": () => ({ body: { links: [], next: null } }),
    ...extra,
  };
}

async function chooseFixture(): Promise<void> {
  const input = (await screen.findByLabelText("mysqldump file")) as HTMLInputElement;
  const file = new File([BASIC], "yourls.sql", { type: "application/sql" });
  fireEvent.change(input, { target: { files: [file] } });
  await screen.findByText(/YOURLS tables found with the prefix yourls_/);
}

async function dryRun(): Promise<void> {
  await chooseFixture();
  fireEvent.input(screen.getByLabelText("MySQL time zone"), { target: { value: "UTC" } });
  fireEvent.click(screen.getByRole("button", { name: "Run the dry run" }));
  await screen.findByRole("heading", { name: "Dry run result" });
  // The screen is busy until the state of the domain is read again.
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Run the dry run again" }).getAttribute("aria-disabled"),
    ).toBeNull(),
  );
}

function importButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: /^Import \d+ links and click totals for \d+ days$/ });
}

describe("Import screen", () => {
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

  it("reads the dump in a module worker of the same origin, and the dry run writes nothing", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Import links" })).toBeTruthy();
    // Step 1 is the source (Phase 5): a YOURLS dump is the first choice.
    const source = screen.getByRole("group", { name: "What do you import?" });
    expect(
      (within(source).getByRole("radio", { name: /YOURLS database dump/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    const steps = screen.getByRole("list", { name: "Import steps" });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(5);
    expect(steps.querySelector('[aria-current="step"]')?.textContent).toContain("Source");

    await dryRun();
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]?.url).toMatch(/\/import-worker\.ts\b/);
    expect(FakeWorker.created[0]?.options).toEqual({ type: "module" });

    expect(screen.getByText(/slugs are reserved paths/)).toBeTruthy();
    expect(screen.getByText(/destinations are not http or https/)).toBeTruthy();
    // A count of one has the singular form.
    expect(screen.getByText("1 slug has characters that CLCK does not allow")).toBeTruthy();
    expect(screen.getByText("1 log row belongs to no link of the dump")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Links (timestamp)" })).toBeTruthy();
    expect(screen.getByText(/nothing written yet/)).toBeTruthy();
    expect(importButton().disabled).toBe(false);
    // The dry run read the domain's links and the runs, and sent no write request.
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.map((c) => c.path)).toContain("/domains/1/import/links?after=");
  });

  it("keeps Run the dry run on before a file is chosen, and says what is missing at the file field", async () => {
    const { calls } = mockApi(routes());
    render(<App />);
    const input = (await screen.findByLabelText("mysqldump file")) as HTMLInputElement;
    const button = screen.getByRole("button", { name: "Run the dry run" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    fireEvent.click(button);
    const error = await screen.findByText("Choose a file first.");
    expect(error.closest("p")?.id).toBe("import-file-error");
    expect(input.getAttribute("aria-describedby")).toContain("import-file-error");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(FakeWorker.created).toHaveLength(0);
    expect(calls.every((c) => c.method === "GET")).toBe(true);

    // With a file the message goes. While the file is read, the button is `aria-disabled`,
    // not `disabled`, and a press starts nothing.
    fireEvent.change(input, {
      target: { files: [new File([BASIC], "yourls.sql", { type: "application/sql" })] },
    });
    await waitFor(() => expect(screen.queryByText("Choose a file first.")).toBeNull());
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await screen.findByText(/YOURLS tables found with the prefix yourls_/);
    await waitFor(() => expect(button.hasAttribute("aria-disabled")).toBe(false));
    expect(screen.queryByRole("heading", { name: "Dry run result" })).toBeNull();
  });

  it("makes a new worker after a worker error, so the next try does not wait for ever (F6)", async () => {
    mockApi(routes());
    render(<App />);
    const input = (await screen.findByLabelText("mysqldump file")) as HTMLInputElement;
    const choose = () =>
      fireEvent.change(input, {
        target: { files: [new File([BASIC], "yourls.sql", { type: "application/sql" })] },
      });
    FakeWorker.breakNext = 1;
    choose();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The file could not be read. Try again.",
    );
    await waitFor(() => expect(input.disabled).toBe(false));
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0]?.terminated).toBe(true);
    // The second try has a new worker, and the whole dry run works.
    await dryRun();
    expect(FakeWorker.created).toHaveLength(2);
    expect(importButton().disabled).toBe(false);
  });

  it("blocks the import while the MySQL time zone is missing", async () => {
    mockApi(routes());
    render(<App />);
    await chooseFixture();
    fireEvent.click(screen.getByRole("button", { name: "Run the dry run" }));
    await screen.findByRole("heading", { name: "Dry run result" });
    await screen.findByRole("button", { name: "Run the dry run again" });
    expect(screen.getByText(/The import cannot start yet/)).toBeTruthy();
    expect(importButton().disabled).toBe(true);
  });

  it("imports in batches and finishes, with no IP address in any request", async () => {
    const { calls } = mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: RUN, needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/5/links": linksHandler,
        "POST /domains/1/import/runs/5/totals": () => ({ body: { ok: true } }),
        "POST /domains/1/import/runs/5/finish": finishHandler(),
      }),
    );
    render(<App />);
    await dryRun();
    fireEvent.click(importButton());
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.path.replace(/\d+/g, "N"))).toEqual([
      "/domains/N/import/runs",
      "/domains/N/import/runs/N/links",
      "/domains/N/import/runs/N/totals",
      "/domains/N/import/runs/N/finish",
      "/domains/N/import/runs/N/finish",
    ]);
    const start = posts[0]?.body as {
      fingerprint: string;
      settings: { mysqlTimeZone: string; maxRowsPerDay: number };
    };
    expect(start.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(start.settings).toMatchObject({ mysqlTimeZone: "UTC", maxRowsPerDay: 0 });
    const text = JSON.stringify(calls.map((c) => c.body));
    for (const ip of BASIC_IPS) expect(text).not.toContain(ip);
    for (const ua of ["Mozilla", "Googlebot", "curl/8.5.0"]) expect(text).not.toContain(ua);
  });

  it("says to come back tomorrow when today's limit is reached", async () => {
    mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: RUN, needsClear: false, resumed: false },
        }),
        "POST /domains/1/import/runs/5/links": linksHandler,
        "POST /domains/1/import/runs/5/totals": () => ({
          status: 429,
          body: {
            error: {
              code: "budget_reached",
              message: "Today's limit is reached. Come back tomorrow and select Resume.",
              retryAt: "2026-12-02T00:00:00.000Z",
            },
          },
        }),
      }),
    );
    render(<App />);
    await dryRun();
    fireEvent.click(importButton());
    const note = await screen.findByText(
      /Today's limit is reached\. Come back tomorrow and select Resume\./,
    );
    expect(note.closest('[role="alert"]')).toBeTruthy();
  });

  it("asks for the domain name before it removes the clicks of an earlier import", async () => {
    let clears = 0;
    const { calls } = mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 201,
          body: { run: RUN, needsClear: true, resumed: false },
        }),
        "POST /domains/1/import/runs/5/clear": () => {
          clears += 1;
          return {
            body: clears === 1 ? { done: false, cursor: "x" } : { done: true, cursor: null },
          };
        },
        "POST /domains/1/import/runs/5/links": linksHandler,
        "POST /domains/1/import/runs/5/totals": () => ({ body: { ok: true } }),
        "POST /domains/1/import/runs/5/finish": finishHandler(),
      }),
    );
    render(<App />);
    await dryRun();
    fireEvent.click(importButton());
    const dialog = await screen.findByRole("dialog", {
      name: "Remove the clicks of the earlier import of links.example.com?",
    });
    const confirm = within(dialog).getByRole("button", { name: "Remove imported clicks" });
    fireEvent.click(confirm);
    expect(within(dialog).getByText("Type links.example.com exactly.")).toBeTruthy();
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "links.example.com" },
    });
    fireEvent.click(confirm);
    expect(await screen.findByText("The import is done.", { selector: "strong" })).toBeTruthy();
    const clearCalls = calls.filter((c) => c.path.endsWith("/clear"));
    expect(clearCalls.map((c) => c.body)).toEqual([
      { confirm: "links.example.com", cursor: null },
      { confirm: "links.example.com", cursor: "x" },
    ]);
  });

  it("removes imported clicks with the typed domain name (Q56)", async () => {
    const { calls } = mockApi(
      routes({
        "GET /domains/1/import/runs": () => ({
          body: {
            ...STATE_EMPTY,
            runs: [{ ...RUN, status: "done" }],
            holder: { state: "import", runId: 5 },
          },
        }),
        "POST /domains/1/import/runs/5/clear": () => ({ body: { done: true, cursor: null } }),
      }),
    );
    render(<App />);
    expect(await screen.findByText(/This domain has imported clicks/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove imported clicks" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Remove the imported clicks of links.example.com?",
    });
    // Cancel has the focus first; an empty name never confirms.
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove imported clicks" }));
    expect(calls.some((c) => c.path.endsWith("/clear"))).toBe(false);
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "links.example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove imported clicks" }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path.endsWith("/clear")).map((c) => c.body)).toEqual([
        { confirm: "links.example.com", cursor: null },
      ]),
    );
  });

  it("asks to sign in again when the session is too old to start", async () => {
    mockApi(
      routes({
        "POST /domains/1/import/runs": () => ({
          status: 403,
          body: {
            error: {
              code: "reauth_required",
              message: "For your security, sign in again to make this change.",
            },
          },
        }),
      }),
    );
    render(<App />);
    await dryRun();
    fireEvent.click(importButton());
    expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
  });

  it("is not there for a user who is not the owner", async () => {
    mockApi(routes({ "GET /me": () => ({ body: memberMe({ 1: "editor" }) }) }));
    render(<App />);
    expect(await screen.findByRole("link", { name: "Links" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Import links" })).toBeNull();
    expect(FakeWorker.created).toHaveLength(0);
  });
});
