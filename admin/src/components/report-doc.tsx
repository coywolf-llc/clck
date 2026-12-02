import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { formatDay } from "../../../shared/day";
import { type AllTime, formatNumber, longDate, type Totals } from "../reports";
import { customRangeProblem, presetRange } from "./date-range";
import { TableWrap } from "./table";

/**
 * The parts of a report view (docs/plan-phase-5.md, "PDF export", Q140 to Q142): a page of the
 * admin that shows one report as a document, for paper and for the browser's "Save as PDF".
 *
 * The toolbar (back, the range, "Print or save as PDF") is not printed. The document part has
 * one `h1`, an `h2` for each part, and tables with a caption and header cells with a scope. It
 * has no button and no link. A chart is inline SVG with a text label, and its table follows it.
 * The numbers are the ones of the screen's API answer: nothing more is read.
 */

/** The range of a report view: days only (a report view has no "24 h"). */
export interface ReportRange {
  from: string;
  to: string;
  bots: boolean;
}

/**
 * The range from the address (`?from&to&bots=1`). Without dates: the last 30 days, as on the
 * screens. Dates that are not a good range give a problem and no report.
 */
export function readReportRange(
  query: Record<string, string | undefined>,
  today: number,
): { range: ReportRange; problem: string | null } {
  const bots = query.bots === "1";
  if (query.from === undefined && query.to === undefined) {
    return { range: { ...presetRange("30d", today), bots }, problem: null };
  }
  const from = query.from ?? "";
  const to = query.to ?? "";
  return { range: { from, to, bots }, problem: customRangeProblem(from, to, today) };
}

/** `from=…&to=…`, and `&bots=1`: the order of the screens, so a report read there is reused. */
export function reportQuery(range: ReportRange): string {
  const q = new URLSearchParams({ from: range.from, to: range.to });
  if (range.bots) q.set("bots", "1");
  return q.toString();
}

/** "Nov 25, 2026 to Dec 1, 2026", or one day. */
export function rangeText(from: string, to: string): string {
  return from === to ? longDate(from) : `${longDate(from)} to ${longDate(to)}`;
}

/**
 * What a report view says after "Show this range", and where the focus goes.
 *
 * The view stays on the page when the range changes: only the address and the report change.
 * So no route change moves the focus or names the new page. When the report of a new range
 * is on the page, the focus moves to the heading (`#page-title`), as on a route change, and
 * the returned text names the range. The toolbar shows it in a `role="status"` region, which
 * is not in the printed part. The first report of the view says nothing: the route change
 * that opened the view moved the focus already.
 *
 * `path` is the request of the range that the address asks for (null when there is none), and
 * `shown` the request whose report is on the page (null while it loads, or after an error).
 */
export function useRangeShown(path: string | null, shown: string | null, range: ReportRange) {
  const opened = useRef(path);
  const changed = useRef(false);
  const said = useRef<string | null>(null);
  const [text, setText] = useState("");
  useEffect(() => {
    if (path === opened.current) return;
    opened.current = path;
    changed.current = true;
    if (path !== null) setText("Loading the report…");
  }, [path]);
  useEffect(() => {
    if (shown === null || !changed.current || said.current === shown) return;
    said.current = shown;
    setText(
      `The report of ${rangeText(range.from, range.to)} is shown${range.bots ? ", with bot clicks" : ""}.`,
    );
    document.getElementById("page-title")?.focus();
  }, [shown, range.from, range.to, range.bots]);
  return text;
}

/**
 * The toolbar of a report view: back to the screen, the range, and the print button with a
 * note on "Save as PDF". `@media print` hides it (styles/print.css).
 *
 * It stays mounted when the range changes, so "Show this range" keeps the focus until the
 * new report is there. Its fields follow the range of the address.
 */
export function ReportToolbar(props: {
  back: { href: string; label: string };
  range: ReportRange;
  today: number;
  problem: string | null;
  /** The report is on the page, so it can be printed. */
  ready: boolean;
  /** The text of `useRangeShown`. */
  status: string;
}) {
  const id = useId();
  const { path, route } = useLocation();
  const [from, setFrom] = useState(props.range.from);
  const [to, setTo] = useState(props.range.to);
  const [bots, setBots] = useState(props.range.bots);
  const [problem, setProblem] = useState<string | null>(null);
  // The range of the address changed (this form, or back and forward in the browser). Not
  // when the toolbar opens: its fields have the range already, and may be typed in by now.
  const address = `${props.range.from} ${props.range.to} ${props.range.bots}`;
  const synced = useRef(address);
  useEffect(() => {
    if (synced.current === address) return;
    synced.current = address;
    setFrom(props.range.from);
    setTo(props.range.to);
    setBots(props.range.bots);
    setProblem(null);
  }, [address, props.range.from, props.range.to, props.range.bots]);
  const shown = problem ?? props.problem;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;

  const apply = (e: Event) => {
    e.preventDefault();
    const p = customRangeProblem(from, to, props.today);
    setProblem(p);
    if (p) return;
    route(`${path}?${reportQuery({ from, to, bots })}`);
  };

  return (
    <div class="report-toolbar stack-sm">
      <p>
        <a href={props.back.href}>{props.back.label}</a>
      </p>
      <form class="cluster custom-range" onSubmit={apply} noValidate>
        <div class="field">
          <label for={`${id}-from`}>From (UTC)</label>
          <input
            id={`${id}-from`}
            class="input"
            type="date"
            max={formatDay(props.today)}
            value={from}
            aria-invalid={shown ? "true" : "false"}
            aria-describedby={shown ? errorId : undefined}
            onInput={(e) => setFrom((e.currentTarget as HTMLInputElement).value)}
          />
        </div>
        <div class="field">
          <label for={`${id}-to`}>To (UTC)</label>
          <input
            id={`${id}-to`}
            class="input"
            type="date"
            max={formatDay(props.today)}
            value={to}
            aria-invalid={shown ? "true" : "false"}
            aria-describedby={shown ? errorId : undefined}
            onInput={(e) => setTo((e.currentTarget as HTMLInputElement).value)}
          />
        </div>
        <label class="choice">
          <input
            type="checkbox"
            checked={bots}
            onChange={(e) => setBots((e.currentTarget as HTMLInputElement).checked)}
          />
          Include bots
        </label>
        <button type="submit" class="button">
          Show this range
        </button>
        {shown ? (
          <p id={errorId} class="error-text" role="alert">
            {shown}
          </p>
        ) : null}
      </form>
      <div class="cluster">
        <button
          type="button"
          class="button primary"
          disabled={!props.ready}
          aria-describedby={hintId}
          onClick={() => window.print()}
        >
          Print or save as PDF
        </button>
      </div>
      {/* Always on the page, and empty at first, so that a change of its text is announced. */}
      <p class="visually-hidden" role="status">
        {props.status}
      </p>
      <p id={hintId} class="muted small">
        In the print dialog, choose Save as PDF as the destination. To leave out the date, the
        address, and the page numbers at the top and bottom of each page, turn off Headers and
        footers. The PDF holds the numbers of this page: keep it as safe as the admin.
      </p>
    </div>
  );
}

/** The facts of a report: what, which days, made when, with or without bots. */
export function ReportFacts(props: { items: { label: string; value: ComponentChildren }[] }) {
  return (
    <dl class="report-facts">
      {props.items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One part of the document: an `h2` and what it holds. */
export function ReportPart(props: { id: string; title: string; children: ComponentChildren }) {
  const titleId = `${props.id}-title`;
  return (
    <section class="report-part stack-sm" aria-labelledby={titleId}>
      <h2 id={titleId}>{props.title}</h2>
      {props.children}
    </section>
  );
}

export interface DocColumn {
  label: string;
  /** A column of numbers: aligned to the end, with tabular figures. */
  num?: boolean;
}

/** One row: the first cell is the row header (`th scope="row"`). */
export interface DocRow {
  key: string;
  cells: string[];
}

/**
 * A table of the document: a visible caption, `th scope="col"` for the columns, and
 * `th scope="row"` for the first cell of each row and of the foot. Every cell is text.
 */
export function DocTable(props: {
  caption: string;
  columns: DocColumn[];
  rows: DocRow[];
  foot?: string[];
}) {
  const numeric = (i: number) => (props.columns[i]?.num ? "num" : undefined);
  const row = (cells: string[]) =>
    cells.map((cell, i) =>
      i === 0 ? (
        <th key={i} scope="row">
          {cell}
        </th>
      ) : (
        <td key={i} class={numeric(i)}>
          {cell}
        </td>
      ),
    );
  return (
    <TableWrap label={props.caption}>
      <table class="doc-table">
        <caption>{props.caption}</caption>
        <thead>
          <tr>
            {props.columns.map((c, i) => (
              <th key={c.label} scope="col" class={numeric(i)}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((r) => (
            <tr key={r.key}>{row(r.cells)}</tr>
          ))}
        </tbody>
        {props.foot ? (
          <tfoot>
            <tr>{row(props.foot)}</tr>
          </tfoot>
        ) : null}
      </table>
    </TableWrap>
  );
}

/** The change from the previous period as text: "+12%", "−5%", "0%", or "–" without a base. */
export function changePct(current: number, previous: number): string {
  if (previous === 0) return "–";
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return "0%";
  return `${pct > 0 ? "+" : "−"}${formatNumber(Math.abs(pct))}%`;
}

/**
 * The totals of this period and of the period before, as the screens show them: clicks (with
 * bots only when the report asks for them), estimated unique visitors, bot clicks, and the
 * imported clicks when there are any.
 */
export function TotalsTable(props: {
  caption: string;
  totals: Totals;
  previous: Totals;
  botsIncluded: boolean;
}) {
  const { totals: t, previous: p } = props;
  const n = (v: number | null) => (v === null ? "–" : formatNumber(v));
  const rows: DocRow[] = [
    {
      key: "clicks",
      cells: [
        props.botsIncluded ? "Clicks with bots" : "Clicks",
        n(t.clicks),
        n(p.clicks),
        changePct(t.clicks, p.clicks),
      ],
    },
    {
      key: "uniques",
      cells: [
        "Unique visitors (estimated)",
        n(t.estimated_uniques),
        n(p.estimated_uniques),
        t.estimated_uniques === null || p.estimated_uniques === null
          ? "–"
          : changePct(t.estimated_uniques, p.estimated_uniques),
      ],
    },
    {
      key: "bots",
      cells: [
        props.botsIncluded ? "Bot clicks (in the clicks)" : "Bot clicks (not in the clicks)",
        n(t.bots),
        n(p.bots),
        changePct(t.bots, p.bots),
      ],
    },
  ];
  if (t.imported > 0 || p.imported > 0) {
    rows.push({
      key: "imported",
      cells: [
        "Imported clicks (YOURLS import)",
        n(t.imported),
        n(p.imported),
        changePct(t.imported, p.imported),
      ],
    });
  }
  return (
    <DocTable
      caption={props.caption}
      columns={[
        { label: "Number" },
        { label: "This period", num: true },
        { label: "Previous period", num: true },
        { label: "Change", num: true },
      ]}
      rows={rows}
    />
  );
}

/**
 * The all-time clicks of a link without bots, by where they come from (Phase 5): the clicks
 * that CLCK counted, the YOURLS click log, and the clicks from before the import. The two
 * imported rows are there only when they are not 0.
 */
export function AllTimeTable(props: { allTime: AllTime }) {
  const a = props.allTime;
  const n = formatNumber;
  const rows: DocRow[] = [
    { key: "clicks", cells: ["Counted by CLCK since the link was made", n(a.clicks)] },
    ...(a.imported > 0
      ? [{ key: "imported", cells: ["Imported from the YOURLS click log", n(a.imported)] }]
      : []),
    ...(a.offset > 0
      ? [
          {
            key: "offset",
            cells: ["From before the import (CSV, Bitly, or YOURLS counter)", n(a.offset)],
          },
        ]
      : []),
  ];
  return (
    <DocTable
      caption="All-time clicks without bots, as in the links list"
      columns={[{ label: "Clicks" }, { label: "Number", num: true }]}
      rows={rows}
      foot={["Clicks, all time", n(a.total)]}
    />
  );
}

/** The rows of a breakdown in a report view: the 20 with the most clicks (Q141). */
export const REPORT_TOP_ROWS = 20;

/**
 * A breakdown as a table: the 20 values with the most clicks, then one "Other" row with the
 * rest (with the referrer hosts that the daily totals keep as "Other hosts"), and the share of
 * each row. A referrer host is text, never a link.
 */
export function BreakdownTable(props: {
  caption: string;
  /** The header of the first column: "Referrer host", "Country", … */
  name: string;
  /**
   * Most clicks first, as the API sends them. `key`: the value as stored. `other`: a row that
   * is already a rest.
   */
  items: { key: string; name: string; value: number; other?: boolean }[];
}) {
  const total = props.items.reduce((a, i) => a + i.value, 0);
  if (total === 0) return <p class="small">{props.caption}: no clicks in this range.</p>;
  const top = props.items.filter((i) => !i.other).slice(0, REPORT_TOP_ROWS);
  const rest = total - top.reduce((a, i) => a + i.value, 0);
  const share = (v: number) => `${Math.round((v / total) * 100)}%`;
  const rows: DocRow[] = top.map((i) => ({
    key: `v:${i.key}`,
    cells: [i.name, formatNumber(i.value), share(i.value)],
  }));
  if (rest > 0) rows.push({ key: "other", cells: ["Other", formatNumber(rest), share(rest)] });
  return (
    <DocTable
      caption={props.caption}
      columns={[
        { label: props.name },
        { label: "Clicks", num: true },
        { label: "Share", num: true },
      ]}
      rows={rows}
      foot={["Total", formatNumber(total), "100%"]}
    />
  );
}
