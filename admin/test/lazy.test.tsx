import { cleanup, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import { lazyScreen } from "../src/lazy";

/** Screens loaded on demand (docs/plan-phase-5.md, Task 12). */
describe("lazyScreen", () => {
  afterEach(() => cleanup());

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
    cleanup();
    render(<Screen />);
    expect(await screen.findByRole("heading", { level: 1, name: "Loaded" })).toBeTruthy();
    expect(loads).toBe(2);
  });
});
