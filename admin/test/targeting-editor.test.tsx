import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTargeting, type Targeting } from "../../shared/targeting";
import {
  draftFromTargeting,
  EMPTY_TARGETING,
  newTargetId,
  type TargetingDraft,
  TargetingEditor,
  targetingFieldId,
  targetingInput,
  targetingMessage,
} from "../src/components/targeting-editor";

const STORED: Targeting = {
  rules: [
    { id: "de", countries: ["DE", "AT"], devices: [], destination: "https://example.com/de" },
    {
      id: "app",
      countries: [],
      devices: ["mobile", "tablet"],
      destination: "https://example.com/app",
    },
  ],
  split: [
    { id: "a", weight: 1, destination: null },
    { id: "b", weight: 3, destination: "https://example.com/b" },
  ],
};

/** The editor with its own state, as the link form holds it. */
function Harness(props: {
  initial: TargetingDraft;
  announce: (text: string) => void;
  errors?: Record<string, string>;
  storedIds?: string[];
  onValue?: (value: TargetingDraft) => void;
}) {
  const [value, setValue] = useState(props.initial);
  return (
    <TargetingEditor
      value={value}
      onChange={(next) => {
        setValue(next);
        props.onValue?.(next);
      }}
      errors={props.errors ?? {}}
      storedIds={props.storedIds ?? []}
      announce={props.announce}
    />
  );
}

/** The IDs of the rules, in the order of the screen. */
function ruleIds(): string[] {
  return [...document.querySelectorAll("#targeting-title ~ ol > li > fieldset > legend")].map(
    (l) => /ID (\S+)/.exec(l.textContent ?? "")?.[1] ?? "",
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("targeting values", () => {
  it("reads a stored value and gives back the same value", () => {
    const draft = draftFromTargeting(STORED);
    expect(draft.rules[0]?.countries).toBe("DE, AT");
    expect(draft.split[0]?.destination).toBe("");
    const checked = checkTargeting(targetingInput(draft));
    expect(checked.ok && checked.targeting).toEqual(STORED);
    expect(targetingInput(EMPTY_TARGETING)).toBeNull();
  });

  it("names the form field of each place of a problem", () => {
    const draft = draftFromTargeting(STORED);
    expect(targetingFieldId("targeting.rules.1.countries.0", draft)).toBe("rule-1-countries");
    expect(targetingFieldId("targeting.rules.1", draft)).toBe("rule-1-countries");
    expect(targetingFieldId("targeting.rules.0.devices.2", draft)).toBe("rule-0-devices");
    expect(targetingFieldId("targeting.rules.0.destination", draft)).toBe("rule-0-destination");
    expect(targetingFieldId("targeting.split.1.weight", draft)).toBe("variant-1-weight");
    expect(targetingFieldId("targeting.split.0.destination", draft)).toBe("variant-0-destination");
    expect(targetingFieldId("targeting.split", draft)).toBe("variant-0-weight");
    // A place that the form does not have, and the whole value (16 KB).
    expect(targetingFieldId("targeting.rules.9.countries", draft)).toBe("targeting-add");
    expect(targetingFieldId("targeting", draft)).toBe("targeting-add");
    expect(
      targetingMessage("targeting.rules.2.destination", "The destination is not a valid URL."),
    ).toBe("Rule 3: The destination is not a valid URL.");
    expect(targetingMessage("targeting.split.0.weight", "Variant 1: the weight is…")).toBe(
      "Variant 1: the weight is…",
    );
  });

  it("never gives a new rule an ID that the link has or had in this form", () => {
    const values = [
      [17, 0, 0],
      [17, 0, 0],
      [1, 2, 3],
    ];
    vi.spyOn(crypto, "getRandomValues").mockImplementation(
      <T extends ArrayBufferView | null>(array: T): T => {
        (array as unknown as Uint8Array).set(values.shift() ?? [5, 5, 5]);
        return array;
      },
    );
    // "rraa" is taken twice, then "rbcd".
    expect(newTargetId("r", new Set(["rraa"]))).toBe("rbcd");
    expect(newTargetId("v", new Set())).toMatch(/^v[a-z0-9]{3}$/);
  });
});

describe("targeting editor", () => {
  it("adds rules with new IDs and moves them with the keyboard, keeping the focus", async () => {
    const announce = vi.fn();
    render(<Harness initial={EMPTY_TARGETING} announce={announce} storedIds={["r111"]} />);
    const add = screen.getByRole("button", { name: "Add targeting rule (country, device)" });
    for (let i = 0; i < 3; i++) {
      add.focus();
      fireEvent.click(add);
      await waitFor(() => expect(document.activeElement?.id).toBe(`rule-${i}-countries`));
    }
    const ids = ruleIds();
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^r[a-z0-9]{3}$/);
    expect(ids).not.toContain("r111");

    // The first "Move up" is off but keeps its place in the Tab order.
    const firstUp = document.getElementById("rule-0-up") as HTMLButtonElement;
    expect(firstUp.getAttribute("aria-disabled")).toBe("true");
    expect(firstUp.disabled).toBe(false);
    fireEvent.click(firstUp);
    expect(ruleIds()).toEqual(ids);

    // Rule 3 moves up: the focus stays on its "Move up" button in the new place.
    const up = screen.getByRole("button", { name: "Move up rule 3" });
    up.focus();
    fireEvent.click(up);
    expect(ruleIds()).toEqual([ids[0], ids[2], ids[1]]);
    await waitFor(() => expect(document.activeElement?.id).toBe("rule-1-up"));
    expect(announce).toHaveBeenLastCalledWith(`Moved rule ${ids[2]} to position 2 of 3.`);

    // And down again to the end, where "Move down" is off.
    const down = document.getElementById("rule-1-down") as HTMLButtonElement;
    down.focus();
    fireEvent.click(down);
    await waitFor(() => expect(document.activeElement?.id).toBe("rule-2-down"));
    expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
    expect(ruleIds()).toEqual(ids);

    // Remove: the focus goes to the rule that takes its place, then to "Add" when none is left.
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("rule-0-remove"));
    expect(ruleIds()).toEqual([ids[1], ids[2]]);
    expect(announce).toHaveBeenLastCalledWith("Removed rule 1. 2 rules left.");
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 2" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("rule-0-remove"));
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("targeting-add"));
    expect(announce).toHaveBeenLastCalledWith("Removed rule 1. No rules left.");
  });

  it("shows country names, device boxes, and the share of each weight", async () => {
    const seen: { last: TargetingDraft | null } = { last: null };
    render(
      <Harness
        initial={draftFromTargeting(STORED)}
        announce={() => {}}
        onValue={(v) => {
          seen.last = v;
        }}
      />,
    );
    const rule1 = screen.getByRole("group", { name: /^Rule 1/ });
    expect(within(rule1).getByText("Germany (DE), Austria (AT)")).toBeTruthy();
    const countries = within(rule1).getByLabelText("Countries");
    expect(countries.getAttribute("aria-describedby")).toBe(
      "rule-0-countries-hint rule-0-countries-names",
    );
    fireEvent.input(countries, { target: { value: "fr, zz9" } });
    expect(within(rule1).getByText("France (FR), ZZ9")).toBeTruthy();

    const rule2 = screen.getByRole("group", { name: /^Rule 2/ });
    const devices = within(rule2).getByRole("group", { name: "Devices" });
    expect(
      within(devices)
        .getAllByRole("checkbox")
        .map((c) => (c as HTMLInputElement).checked),
    ).toEqual([false, true, true]);
    fireEvent.click(within(devices).getByLabelText("Desktop"));
    expect(seen.last?.rules[1]?.devices).toEqual(["desktop", "mobile", "tablet"]);

    const variant1 = screen.getByRole("group", { name: /^Variant 1/ });
    const variant2 = screen.getByRole("group", { name: /^Variant 2/ });
    expect(within(variant1).getByText(/This variant gets 25% of the split\./)).toBeTruthy();
    expect(within(variant2).getByText(/This variant gets 75% of the split\./)).toBeTruthy();
    fireEvent.input(within(variant2).getByLabelText("Weight"), { target: { value: "x" } });
    expect(within(variant1).getByText(/The share shows when every weight is valid\./)).toBeTruthy();
    // Two variants is the least: no "Remove" for one variant, but the whole split can go.
    expect(within(variant1).queryByRole("button", { name: /Remove/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove the A/B split" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("split-add"));
    expect(seen.last?.split).toEqual([]);
  });

  it("makes a split of two variants, and the second needs its destination", async () => {
    const seen: { last: TargetingDraft | null } = { last: null };
    render(
      <Harness
        initial={EMPTY_TARGETING}
        announce={() => {}}
        onValue={(v) => {
          seen.last = v;
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add A/B split" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("variant-1-destination"));
    expect(seen.last?.split.map((v) => v.weight)).toEqual(["50", "50"]);
    fireEvent.click(screen.getByRole("button", { name: "Add variant" }));
    fireEvent.click(screen.getByRole("button", { name: "Add variant" }));
    expect(screen.queryByRole("button", { name: "Add variant" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Remove variant/ })).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Remove variant 4" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("variant-2-weight"));
    expect(seen.last?.split).toHaveLength(3);
  });

  it("shows an error at its field, linked to the input", () => {
    render(
      <Harness
        initial={draftFromTargeting(STORED)}
        announce={() => {}}
        errors={{
          "rule-1-countries": "Rule 2: a country is a two-letter code, for example DE.",
          "rule-0-devices": "Rule 1: a device is desktop, mobile, or tablet.",
        }}
      />,
    );
    const input = document.getElementById("rule-1-countries") as HTMLInputElement;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("rule-1-countries-error");
    expect(document.getElementById("rule-1-countries-error")?.textContent).toBe(
      "Error: Rule 2: a country is a two-letter code, for example DE.",
    );
    // The link of the error summary goes to the first device box.
    expect((document.getElementById("rule-0-devices") as HTMLInputElement).type).toBe("checkbox");
    expect(document.getElementById("rule-0-devices-error")).toBeTruthy();
  });
});
