import { formatNumber } from "../reports";

/**
 * Charts as inline SVG, made by Preact (no chart package, plan section 5). Every chart has
 * a text label, and the larger charts have a table with the same numbers. Colors come from
 * the tokens in styles/tokens.css. Text never has the color of a mark.
 */

export interface Stat {
  label: string;
  value: string;
  /** A short line under the value: a change, or what the number means. */
  sub?: string | undefined;
}

/** Totals cards: one `<dl>`, a card for each number. */
export function StatCards(props: { stats: Stat[]; label: string; busy?: boolean }) {
  return (
    <dl class="stat-cards" aria-label={props.label} aria-busy={props.busy ? "true" : undefined}>
      {props.stats.map((s) => (
        <div class="stat-card" key={s.label}>
          <dt>{s.label}</dt>
          <dd class="stat-value">{s.value}</dd>
          {s.sub ? <dd class="stat-sub">{s.sub}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

const SPARK_BAR = 6;
const SPARK_GAP = 2;
const SPARK_HEIGHT = 28;

/**
 * The 14-day sparkline of the links list. One bar for each day, today last and in the
 * accent color. A day with no clicks has a short gray mark, so the reader sees that the day
 * is there. The text label has the sum, and the screen reader reads only that label.
 */
export function Sparkline(props: { values: number[]; label: string }) {
  const values = props.values;
  const max = Math.max(1, ...values);
  const width = values.length * (SPARK_BAR + SPARK_GAP) - SPARK_GAP;
  return (
    <svg
      class="sparkline"
      role="img"
      aria-label={props.label}
      width={width}
      height={SPARK_HEIGHT}
      viewBox={`0 0 ${width} ${SPARK_HEIGHT}`}
    >
      <title>{props.label}</title>
      {values.map((v, i) => {
        const h = v > 0 ? Math.max(3, Math.round((v / max) * SPARK_HEIGHT)) : 2;
        const today = i === values.length - 1;
        const cls = v === 0 ? "spark-bar zero" : today ? "spark-bar today" : "spark-bar";
        return (
          <rect
            key={i}
            class={cls}
            x={i * (SPARK_BAR + SPARK_GAP)}
            y={SPARK_HEIGHT - h}
            width={SPARK_BAR}
            height={h}
            rx={1.5}
          />
        );
      })}
    </svg>
  );
}

/** The label of the 14-day sparkline. */
export function sparklineLabel(values: number[]): string {
  const sum = values.reduce((a, b) => a + b, 0);
  return `Clicks in the last ${values.length} days: ${formatNumber(sum)}`;
}
