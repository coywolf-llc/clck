import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageHeading, resetFirstRoute } from "../src/components/page";
import { lazyScreen } from "../src/lazy";

/** Screens loaded on demand (docs/plan-phase-5.md, Task 12). */
describe("lazyScreen", () => {
  beforeEach(() => {
    // Each test starts as a route change inside the admin, not as a page load.
    resetFirstRoute(false);
    document.title = "Links – CLCK";
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows Loading… first, then the screen with its props, and loads the chunk one time", async () => {
    let loads = 0;
    const Screen = lazyScreen<{ name: string }>(async () => {
      loads += 1;
      return (props) => <h1>Hello {props.name}</h1>;
    });
    render(<Screen name="report" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(await screen.findByRole("heading", { level: 1, name: "Hello report" })).toBeTruthy();
    cleanup();
    // A second visit renders at once from the loaded chunk.
    render(<Screen name="again" />);
    expect(screen.getByRole("heading", { level: 1, name: "Hello again" })).toBeTruthy();
    expect(loads).toBe(1);
  });

  it("shows Loading… in a card in the middle of the page for a page outside the frame", async () => {
    const Screen = lazyScreen<object>(async () => () => <PageHeading title="Accept the invite" />, {
      card: true,
    });
    render(<Screen />);
    const loading = screen.getByRole("heading", { level: 1, name: "Loading…" });
    const card = loading.closest("section.card") as HTMLElement;
    expect(card.getAttribute("aria-labelledby")).toBe("page-title");
    expect(card.parentElement?.className).toBe("center-page");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Accept the invite" }),
    ).toBeTruthy();
    expect(document.querySelectorAll("h1")).toHaveLength(1);
  });

  it("has a heading with the focus and a title while it loads, and the heading of the screen takes both (F3)", async () => {
    let release: ((c: () => preact.JSX.Element) => void) | undefined;
    const Screen = lazyScreen<object>(
      () =>
        new Promise((ok) => {
          release = ok;
        }),
    );
    // The link that opened the screen: a route change takes it off the page.
    const link = document.createElement("a");
    link.href = "#";
    document.body.append(link);
    link.focus();
    render(<Screen />);
    link.remove();
    const loading = screen.getByRole("heading", { level: 1, name: "Loading…" });
    await waitFor(() => expect(document.activeElement).toBe(loading));
    expect(document.title).toBe("Loading… – CLCK");
    expect(screen.getByRole("status").textContent).toBe("The screen is loading.");
    release?.(() => <PageHeading title="Import" />);
    const h1 = await screen.findByRole("heading", { level: 1, name: "Import" });
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(document.title).toBe("Import – CLCK");
  });

  it("gives the loaded screen the title of the page before, so a report view puts that one back (F3)", async () => {
    const Screen = lazyScreen<object>(async () => () => (
      <PageHeading title="Report" fullTitle="CLCK report" />
    ));
    render(<Screen />);
    await waitFor(() => expect(document.title).toBe("Loading… – CLCK"));
    await waitFor(() => expect(document.title).toBe("CLCK report"));
    cleanup();
    await waitFor(() => expect(document.title).toBe("Links – CLCK"));
  });

  it("does not move the focus when the page was opened on the screen (F3)", async () => {
    resetFirstRoute(true);
    const Screen = lazyScreen<object>(async () => () => <PageHeading title="Import" />);
    render(<Screen />);
    expect(screen.getByRole("heading", { level: 1, name: "Loading…" })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    await screen.findByRole("heading", { level: 1, name: "Import" });
    await waitFor(() => expect(document.title).toBe("Import – CLCK"));
    expect(document.activeElement).toBe(document.body);
    // The next heading is a route change again.
    cleanup();
    render(<PageHeading title="Links" />);
    const next = screen.getByRole("heading", { level: 1, name: "Links" });
    await waitFor(() => expect(document.activeElement).toBe(next));
  });

  it("says that the screen could not be loaded, and tries again on the next visit", async () => {
    let loads = 0;
    const Screen = lazyScreen<object>(async () => {
      loads += 1;
      if (loads === 1) throw new Error("network");
      return () => <h1>Loaded</h1>;
    });
    render(<Screen />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This screen could not be loaded. Check the connection, then reload the page.",
    );
    // The error has a heading with the focus, a title, and a way on (F3).
    const h1 = screen.getByRole("heading", { level: 1, name: "This screen could not be loaded" });
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(h1));
    await waitFor(() => expect(document.title).toBe("This screen could not be loaded – CLCK"));
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    fireEvent.click(screen.getByRole("button", { name: "Reload the page" }));
    expect(reload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    cleanup();
    render(<Screen />);
    expect(await screen.findByRole("heading", { level: 1, name: "Loaded" })).toBeTruthy();
    expect(loads).toBe(2);
  });
});
