import type { ComponentChildren } from "preact";
import { useId, useState } from "preact/hooks";
import { dayCount, formatDay, parseDay } from "../../../shared/day";

/**
 * The range of a report (LinkDetail.dc.html): "24 h", "7 days", "30 days", "90 days", and
 * "Custom". Days are UTC days (Q62). The buttons are toggle buttons (`aria-pressed`) in one
 * labeled group. "Custom" shows two date fields and an "Apply" button.
 */

export type RangeChoice = "24h" | "7d" | "30d" | "90d" | "custom";

export const MAX_RANGE_DAYS = 366;

const CHOICES: { value: RangeChoice; label: string }[] = [
  { value: "24h", label: "24 h" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "custom", label: "Custom" },
];

const PRESET_DAYS: Record<"7d" | "30d" | "90d", number> = { "7d": 7, "30d": 30, "90d": 90 };

/** The days of a preset that ends today (UTC), as `YYYY-MM-DD`. */
export function presetRange(
  choice: "7d" | "30d" | "90d",
  today: number,
): { from: string; to: string } {
  return { from: formatDay(today - (PRESET_DAYS[choice] - 1)), to: formatDay(today) };
}

/** The problem with a custom range, or null when it is good. */
export function customRangeProblem(from: string, to: string, today: number): string | null {
  const f = parseDay(from);
  const t = parseDay(to);
  if (f === null || t === null) return "Enter both dates.";
  if (t < f) return "The end date is before the start date.";
  if (t > today) return "The end date is after today.";
  if (dayCount(f, t) > MAX_RANGE_DAYS) return `A range has at most ${MAX_RANGE_DAYS} days.`;
  return null;
}

export function DateRange(props: {
  choice: RangeChoice;
  /** The days of the report on screen, to fill the custom fields. */
  shown: { from: string; to: string };
  today: number;
  onPreset: (choice: Exclude<RangeChoice, "custom">) => void;
  onCustom: (range: { from: string; to: string }) => void;
  /** More controls in the same row, after the range buttons. */
  children?: ComponentChildren;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [from, setFrom] = useState(props.shown.from);
  const [to, setTo] = useState(props.shown.to);
  const [problem, setProblem] = useState<string | null>(null);
  const max = formatDay(props.today);
  const errorId = `${id}-error`;

  const pick = (choice: RangeChoice) => {
    if (choice === "custom") {
      setFrom(props.shown.from);
      setTo(props.shown.to);
      setProblem(null);
      setEditing(true);
      return;
    }
    setEditing(false);
    props.onPreset(choice);
  };

  const apply = (e: Event) => {
    e.preventDefault();
    const p = customRangeProblem(from, to, props.today);
    setProblem(p);
    if (p) return;
    props.onCustom({ from, to });
  };

  const pressed = (choice: RangeChoice) =>
    editing ? choice === "custom" : choice === props.choice;

  return (
    <div class="stack-sm">
      <div class="cluster">
        <fieldset class="segmented">
          <legend class="visually-hidden">Date range</legend>
          {CHOICES.map((c) => (
            <button
              key={c.value}
              type="button"
              class="segment"
              aria-pressed={pressed(c.value) ? "true" : "false"}
              onClick={() => pick(c.value)}
            >
              {c.label}
            </button>
          ))}
        </fieldset>
        {props.children}
      </div>
      {editing ? (
        <form class="cluster custom-range" onSubmit={apply} noValidate>
          <div class="field">
            <label for={`${id}-from`}>From (UTC)</label>
            <input
              id={`${id}-from`}
              class="input"
              type="date"
              max={max}
              value={from}
              aria-invalid={problem ? "true" : "false"}
              aria-describedby={problem ? errorId : undefined}
              onInput={(e) => setFrom((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <div class="field">
            <label for={`${id}-to`}>To (UTC)</label>
            <input
              id={`${id}-to`}
              class="input"
              type="date"
              max={max}
              value={to}
              aria-invalid={problem ? "true" : "false"}
              aria-describedby={problem ? errorId : undefined}
              onInput={(e) => setTo((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <button type="submit" class="button">
            Apply
          </button>
          {problem ? (
            <p id={errorId} class="error-text" role="alert">
              {problem}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
