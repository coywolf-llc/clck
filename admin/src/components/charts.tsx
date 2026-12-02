import { useId, useState } from "preact/hooks";
import { formatNumber, longDate, type SeriesDay, shortDate } from "../reports";
import { TableWrap } from "./table";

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

/** One bar of the bar chart: a day or an hour, and the same position in the period before. */
export interface BarPoint {
  /** Short text under the axis, for example "Nov 28" or "14:00". */
  label: string;
  /** Full text for the table and the tooltip, for example "Nov 28, 2026". */
  long: string;
  value: number;
  previous?: { long: string; value: number } | undefined;
}

/**
 * The columns of a series of days, with the day at the same place in the period before. A
 * column holds the live and the imported clicks of its day.
 */
export function dayPoints(series: SeriesDay[], previous: SeriesDay[]): BarPoint[] {
  return series.map((d, i) => {
    const prev = previous[i];
    return {
      label: shortDate(d.date),
      long: longDate(d.date),
      value: d.clicks + d.imported,
      previous: prev
        ? { long: longDate(prev.date), value: prev.clicks + prev.imported }
        : undefined,
    };
  });
}

/** A round top for the axis: 2, 4, 6, 8, or 10 times a power of 10, so the middle line is whole. */
export function niceMax(max: number): number {
  if (max <= 2) return 2;
  const mag = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 4, 6, 8, 10]) {
    if (m * mag >= max) return m * mag;
  }
  return 10 * mag;
}

const SLOT = 12;
const PLOT_HEIGHT = 100;

/**
 * The text label of a bar chart: the range, the sum, the day with the most, and the sum of
 * the previous period. The screen reader reads it, and a PDF takes it as the chart's text.
 */
export function barSummary(title: string, points: BarPoint[], compare: boolean): string {
  const total = points.reduce((a, p) => a + p.value, 0);
  const peak = points.reduce<BarPoint | null>((a, p) => (!a || p.value > a.value ? p : a), null);
  const first = points[0];
  const last = points[points.length - 1];
  let summary = `${title}, ${first?.long ?? ""} to ${last?.long ?? ""}: ${formatNumber(total)} in all.`;
  if (peak && peak.value > 0) summary += ` The most: ${formatNumber(peak.value)}, ${peak.long}.`;
  if (compare) {
    const before = points.reduce((a, p) => a + (p.previous?.value ?? 0), 0);
    summary += ` Previous period: ${formatNumber(before)}.`;
  }
  return summary;
}

/**
 * Clicks for each day (or hour) as columns, with the previous period as a gray column next
 * to each one when `compare` is on. The SVG has one text label that sums it up. A "Show as
 * table" button shows the same numbers in a table. Each column also has a tooltip.
 *
 * `static` (a report view, docs/plan-phase-5.md, "PDF export"): the table is always shown,
 * with a visible caption, and there is no button. So the numbers are text on paper and in a
 * PDF, and the chart is a vector drawing.
 */
export function BarChart(props: {
  title: string;
  points: BarPoint[];
  compare: boolean;
  /** What the first column of the table holds: "Day" or "Hour". */
  unit: string;
  summary: string;
  busy?: boolean;
  static?: boolean;
  /** The caption of the table. The title when it is not given. */
  caption?: string;
}) {
  const id = useId();
  const [shown, setTable] = useState(false);
  const fixed = props.static === true;
  const table = fixed || shown;
  const { points, compare } = props;
  const highest = Math.max(
    0,
    ...points.map((p) => p.value),
    ...(compare ? points.map((p) => p.previous?.value ?? 0) : []),
  );
  const top = niceMax(highest);
  const width = Math.max(1, points.length) * SLOT;
  const y = (v: number) => PLOT_HEIGHT - (v / top) * PLOT_HEIGHT;
  const h = (v: number) => (v > 0 ? Math.max(1, (v / top) * PLOT_HEIGHT) : 0);
  const first = points[0];
  const middle = points[Math.floor((points.length - 1) / 2)];
  const last = points[points.length - 1];
  const tableId = `${id}-table`;
  return (
    <div class="bar-chart stack-sm" aria-busy={props.busy ? "true" : undefined}>
      {compare ? (
        <ul class="legend">
          <li>
            <span class="key current" aria-hidden="true" />
            This period
          </li>
          <li>
            <span class="key previous" aria-hidden="true" />
            Previous period
          </li>
        </ul>
      ) : null}
      <div class="plot">
        <div class="y-axis" aria-hidden="true">
          <span>{formatNumber(top)}</span>
          <span>{formatNumber(top / 2)}</span>
          <span>0</span>
        </div>
        <svg
          class="bars"
          role="img"
          aria-label={props.summary}
          viewBox={`0 0 ${width} ${PLOT_HEIGHT}`}
          preserveAspectRatio="none"
        >
          {[0, PLOT_HEIGHT / 2, PLOT_HEIGHT].map((gy) => (
            <line
              key={gy}
              class={gy === PLOT_HEIGHT ? "axis" : "grid"}
              x1={0}
              x2={width}
              y1={gy}
              y2={gy}
              vector-effect="non-scaling-stroke"
            />
          ))}
          {points.map((p, i) => {
            const x = i * SLOT;
            const prev = compare ? p.previous : undefined;
            const tip = `${p.long}: ${formatNumber(p.value)}${
              prev ? `. Previous period, ${prev.long}: ${formatNumber(prev.value)}` : ""
            }`;
            return (
              <g key={p.long}>
                <title>{tip}</title>
                <rect class="hit" x={x} y={0} width={SLOT} height={PLOT_HEIGHT} />
                {prev ? (
                  <rect
                    class="bar previous"
                    x={x + 1.5}
                    y={y(prev.value)}
                    width={4}
                    height={h(prev.value)}
                  />
                ) : null}
                <rect
                  class="bar current"
                  x={prev ? x + 6.5 : x + 2}
                  y={y(p.value)}
                  width={prev ? 4 : 8}
                  height={h(p.value)}
                />
              </g>
            );
          })}
        </svg>
        <div class="x-axis" aria-hidden="true">
          <span>{first?.label}</span>
          {points.length > 2 ? <span>{middle?.label}</span> : null}
          {points.length > 1 ? <span>{last?.label}</span> : null}
        </div>
      </div>
      {fixed ? null : (
        <div class="cluster">
          <button
            type="button"
            class="button small"
            aria-expanded={table ? "true" : "false"}
            aria-controls={tableId}
            onClick={() => setTable((t) => !t)}
          >
            {table ? "Hide the table" : "Show as table"}
          </button>
        </div>
      )}
      <TableWrap id={tableId} label={props.caption ?? props.title} hidden={!table}>
        <table>
          <caption class={fixed ? undefined : "visually-hidden"}>
            {props.caption ?? props.title}
          </caption>
          <thead>
            <tr>
              <th scope="col">{props.unit}</th>
              <th scope="col" class="num">
                Clicks
              </th>
              {compare ? (
                <>
                  <th scope="col">Previous period</th>
                  <th scope="col" class="num">
                    Clicks before
                  </th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.long}>
                <th scope="row">{p.long}</th>
                <td class="num">{formatNumber(p.value)}</td>
                {compare ? (
                  <>
                    <td>{p.previous?.long ?? ""}</td>
                    <td class="num">{formatNumber(p.previous?.value ?? 0)}</td>
                  </>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>
    </div>
  );
}

/** One row of a breakdown: a name (always text, never a link) and a number. */
export interface BreakdownItem {
  name: string;
  value: number;
}

const BREAKDOWN_FIRST = 5;

/**
 * A breakdown as a list: the name, the number, and a bar for the share of the largest row.
 * The bar is decoration: the number is text. The first 5 rows show, and a button shows the rest.
 */
export function BreakdownList(props: { items: BreakdownItem[]; label: string }) {
  const id = useId();
  const [all, setAll] = useState(false);
  const { items } = props;
  if (items.length === 0) return <p class="muted small">No clicks in this range.</p>;
  const top = Math.max(1, ...items.map((i) => i.value));
  const shown = all ? items : items.slice(0, BREAKDOWN_FIRST);
  return (
    <div class="stack-sm">
      <ul class="breakdown" id={`${id}-list`} aria-label={props.label}>
        {shown.map((item) => (
          <li key={item.name}>
            <span class="breakdown-row">
              <span class="breakdown-name">{item.name}</span>
              <span class="breakdown-value">{formatNumber(item.value)}</span>
            </span>
            <span class="breakdown-track" aria-hidden="true">
              <span
                class="breakdown-bar"
                style={{ inlineSize: `${Math.max(1, Math.round((item.value / top) * 100))}%` }}
              />
            </span>
          </li>
        ))}
      </ul>
      {items.length > BREAKDOWN_FIRST ? (
        <div>
          <button
            type="button"
            class="link-button"
            aria-expanded={all ? "true" : "false"}
            aria-controls={`${id}-list`}
            onClick={() => setAll((a) => !a)}
          >
            {all ? "Show fewer" : `Show all ${formatNumber(items.length)}`}
          </button>
        </div>
      ) : null}
    </div>
  );
}
