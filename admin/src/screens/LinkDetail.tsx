import { useEffect, useState } from "preact/hooks";
import { dayOf } from "../../../shared/day";
import { ApiError, apiReport, errorMessage } from "../api/client";
import {
  BarChart,
  type BarPoint,
  type BreakdownItem,
  BreakdownList,
  type Stat,
  StatCards,
} from "../components/charts";
import { CopyButton } from "../components/copy";
import { DateRange, presetRange, type RangeChoice } from "../components/date-range";
import { PageHeading } from "../components/page";
import { type LinkItem, SOURCE_LABELS } from "../links";
import {
  changeText,
  dateTime,
  formatNumber,
  longDate,
  type SeriesDay,
  type SeriesHour,
  shortDate,
  type Totals,
  UTC_NOTE,
} from "../reports";
import { useApp } from "../state";

/** The five breakdowns, in the order of the screen (spec section 14). */
const DIMS = ["referrer_host", "country", "device", "browser", "os"] as const;
type Dim = (typeof DIMS)[number];

const DIM_TITLES: Record<Dim, string> = {
  referrer_host: "Referrers",
  country: "Countries",
  device: "Devices",
  browser: "Browsers",
  os: "Operating systems",
};

interface BreakdownRow {
  value: string;
  clicks: number;
  imported: number;
}

interface HistoryItem {
  destination: string;
  source: string;
  changed_at: string;
}

interface Common {
  link: LinkItem;
  today: string;
  bots_included: boolean;
  totals: Totals;
  breakdowns: Record<Dim, BreakdownRow[]>;
  destination_history: HistoryItem[];
}

/** `GET …/links/:id/stats?from&to`. */
interface DayStats extends Common {
  from: string;
  to: string;
  days: number;
  series: SeriesDay[];
  previous: { from: string; to: string; days: number; totals: Totals; series: SeriesDay[] };
}

/** `GET …/links/:id/stats?range=24h`. */
interface HourStats extends Common {
  range: "24h";
  from: string;
  to: string;
  hours: number;
  series: SeriesHour[];
  previous: { from: string; to: string; hours: number; totals: Totals; series: SeriesHour[] };
}

type LinkStats = DayStats | HourStats;

function isHours(r: LinkStats): r is HourStats {
  return "range" in r && r.range === "24h";
}

/** Who changed a destination, as `destination_history.source` names it. */
const CHANGED_BY: Record<string, string> = {
  admin: "the admin",
  api: "the API",
  emdash: "EmDash",
};

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

/** The text of a breakdown value. A referrer is always text, never a link. */
export function breakdownName(dim: Dim, value: string): string {
  if (dim === "referrer_host") {
    if (value === "") return "Direct";
    if (value === "(other)") return "Other hosts";
    return value;
  }
  if (value === "") return "Unknown";
  if (dim === "country") {
    if (value === "T1") return "Tor";
    if (value === "XX") return "Unknown";
    try {
      const name = regionNames?.of(value);
      return name && name !== value ? `${name} (${value})` : value;
    } catch {
      return value;
    }
  }
  if (dim === "device") return value.charAt(0).toUpperCase() + value.slice(1);
  return value;
}

function hourLabel(iso: string): string {
  return iso.slice(11, 16);
}

function hostOf(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

/**
 * Link analytics (LinkDetail.dc.html within Phase 2): the link, the range, totals, the
 * clicks of each day (or hour) with the previous period, five breakdowns, the destination
 * history (Q53, a list), and a CSV for each report. Days are UTC days (Q62).
 */
export function LinkDetail(props: { id: number }) {
  const { active, canEditLinks } = useApp();
  const today = dayOf(Date.now());
  const [choice, setChoice] = useState<RangeChoice>("30d");
  const [custom, setCustom] = useState(() => presetRange("30d", today));
  const [compare, setCompare] = useState(true);
  const [bots, setBots] = useState(false);
  const [data, setData] = useState<{ path: string; report: LinkStats } | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string } | null>(null);

  const base = active === "all" ? null : `/domains/${active}/links/${props.id}`;
  const days = choice === "24h" ? null : choice === "custom" ? custom : presetRange(choice, today);
  const query = new URLSearchParams();
  if (days) {
    query.set("from", days.from);
    query.set("to", days.to);
  } else {
    query.set("range", "24h");
  }
  if (bots) query.set("bots", "1");
  const path = base ? `${base}/stats?${query}` : null;

  useEffect(() => {
    if (!path) return;
    let live = true;
    setFailed(null);
    apiReport<LinkStats>(path)
      .then((report) => {
        if (live) setData({ path, report });
      })
      .catch((error) => {
        if (!live) return;
        setFailed({
          status: error instanceof ApiError ? error.status : 0,
          message: errorMessage(error),
        });
      });
    return () => {
      live = false;
    };
  }, [path]);

  if (!base) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <BackLink />
        <PageHeading title="Link report" />
        <p class="note">Choose a domain to see the report of a link.</p>
      </section>
    );
  }

  const report = data?.report ?? null;
  const busy = data !== null && data.path !== path;

  return (
    <section class="stack" aria-labelledby="page-title">
      <BackLink />
      <LinkHeader link={report?.link ?? null} canEdit={canEditLinks} />

      {failed ? (
        <p class="error-text" role="alert">
          {failed.status === 404 ? "There is no such link on this domain." : failed.message}
        </p>
      ) : null}

      {report ? (
        <>
          <DateRange
            choice={choice}
            shown={isHours(report) ? presetRange("7d", today) : report}
            today={today}
            onPreset={(c) => setChoice(c)}
            onCustom={(r) => {
              setCustom(r);
              setChoice("custom");
            }}
          >
            <label class="choice">
              <input
                type="checkbox"
                checked={compare}
                onChange={(e) => setCompare((e.currentTarget as HTMLInputElement).checked)}
              />
              Compare with previous period
            </label>
            <label class="choice">
              <input
                type="checkbox"
                checked={bots}
                onChange={(e) => setBots((e.currentTarget as HTMLInputElement).checked)}
              />
              Include bots
            </label>
          </DateRange>
          <Report
            report={report}
            compare={compare}
            busy={busy}
            csvBase={`/admin/api${base}/stats.csv`}
          />
          <History link={report.link} items={report.destination_history} />
          <p class="muted small">
            {UTC_NOTE} Bot clicks are not counted unless you select Include bots. Breakdowns never
            count bot clicks. Your own clicks are not counted while you are signed in, but only on
            the primary domain. IP addresses are never stored.
          </p>
        </>
      ) : !failed ? (
        <p class="muted">Loading the report…</p>
      ) : null}
    </section>
  );
}

function BackLink() {
  return (
    <p>
      <a href="/admin/links">All links</a>
    </p>
  );
}

/**
 * The heading and the facts of the link. The heading is one element from the first render
 * on, so focus moves to it one time on a route change, not again when the report arrives.
 */
function LinkHeader(props: { link: LinkItem | null; canEdit: boolean }) {
  const { link } = props;
  if (!link) {
    return (
      <div class="page-header">
        <div class="stack-sm">
          <PageHeading title="Link report" />
        </div>
      </div>
    );
  }
  const meta = [`Created ${longDate(link.created_at.slice(0, 10))}`];
  if (link.tags.length > 0) meta.push(`Tags: ${link.tags.join(", ")}`);
  if (link.utm.campaign) meta.push(`Campaign: ${link.utm.campaign}`);
  return (
    <div class="page-header">
      <div class="stack-sm">
        <PageHeading title="Link report">
          <span class="slug">{hostOf(link.short_url)}</span>
        </PageHeading>
        <ul class="tags">
          <li class="badge accent">{link.status_code} redirect</li>
          <li class="badge">From {SOURCE_LABELS[link.source] ?? link.source}</li>
        </ul>
        {link.title ? <strong>{link.title}</strong> : null}
        <span class="truncate" title={link.destination}>
          <span aria-hidden="true">→ </span>
          <span class="visually-hidden">Destination: </span>
          {link.destination}
        </span>
        <span class="muted small">{meta.join(" · ")}</span>
      </div>
      <div class="cluster">
        <CopyButton text={link.short_url} label="Copy short link" />
        {props.canEdit ? (
          <a class="button primary" href={`/admin/links/${link.id}`}>
            Edit link
          </a>
        ) : null}
      </div>
    </div>
  );
}

function csvLink(csvBase: string, report: DayStats, name: string, bots: boolean): string {
  const q = new URLSearchParams({ report: name, from: report.from, to: report.to });
  if (bots) q.set("bots", "1");
  return `${csvBase}?${q}`;
}

function ExportLink(props: { href: string | null; what: string }) {
  if (!props.href) return null;
  return (
    <a class="button small" href={props.href} download>
      Export CSV<span class="visually-hidden"> of {props.what}</span>
    </a>
  );
}

function Report(props: { report: LinkStats; compare: boolean; busy: boolean; csvBase: string }) {
  const { report: r, compare, busy } = props;
  const hours = isHours(r);
  const period = hours ? "24 hours" : `${r.days} days`;
  const days = hours ? null : r;
  const withBots = r.bots_included;

  const stats: Stat[] = [
    {
      label: withBots ? "Clicks with bots" : "Clicks",
      value: formatNumber(r.totals.clicks),
      sub: compare
        ? changeText(r.totals.clicks, r.previous.totals.clicks, period)
        : `In the last ${period}`,
    },
    {
      label: "Unique visitors",
      value: r.totals.estimated_uniques === null ? "–" : formatNumber(r.totals.estimated_uniques),
      sub:
        r.totals.estimated_uniques === null
          ? "Counted for days, not hours"
          : "Estimated. IP addresses are never stored.",
    },
    {
      label: "Bot clicks",
      value: formatNumber(r.totals.bots),
      sub: withBots ? "Included in the clicks" : "Not counted in the clicks",
    },
  ];
  if (r.totals.imported > 0) {
    stats.push({
      label: "Imported clicks",
      value: formatNumber(r.totals.imported),
      sub: "From the YOURLS import",
    });
  }

  const points: BarPoint[] = hours
    ? r.series.map((h, i) => {
        const prev = r.previous.series[i];
        return {
          label: hourLabel(h.hour),
          long: dateTime(h.hour),
          value: h.clicks,
          previous: prev ? { long: dateTime(prev.hour), value: prev.clicks } : undefined,
        };
      })
    : r.series.map((d, i) => {
        const prev = r.previous.series[i];
        return {
          label: shortDate(d.date),
          long: longDate(d.date),
          value: d.clicks + d.imported,
          previous: prev
            ? { long: longDate(prev.date), value: prev.clicks + prev.imported }
            : undefined,
        };
      });
  const total = points.reduce((a, p) => a + p.value, 0);
  const peak = points.reduce<BarPoint | null>((a, p) => (!a || p.value > a.value ? p : a), null);
  const first = points[0];
  const last = points[points.length - 1];
  const title = hours ? "Clicks per hour" : "Clicks per day";
  let summary = `${title}, ${first?.long ?? ""} to ${last?.long ?? ""}: ${formatNumber(total)} in all.`;
  if (peak && peak.value > 0) summary += ` The most: ${formatNumber(peak.value)}, ${peak.long}.`;
  if (compare) {
    const before = points.reduce((a, p) => a + (p.previous?.value ?? 0), 0);
    summary += ` Previous period: ${formatNumber(before)}.`;
  }

  return (
    <>
      <StatCards stats={stats} label={`Totals of the last ${period}`} busy={busy} />

      <section class="card report-card" aria-labelledby="chart-title">
        <div class="report-card-head">
          <h2 id="chart-title">{title}</h2>
          <ExportLink
            href={days ? csvLink(props.csvBase, days, "daily", withBots) : null}
            what="clicks per day"
          />
        </div>
        {hours ? (
          <p class="muted small">
            The last 24 hours, by hour (UTC). CSV files are for ranges of days.
          </p>
        ) : !hours && r.totals.imported > 0 ? (
          <p class="muted small">The columns include imported clicks.</p>
        ) : null}
        <BarChart
          title={title}
          points={points}
          compare={compare}
          unit={hours ? "Hour (UTC)" : "Day (UTC)"}
          summary={summary}
          busy={busy}
        />
      </section>

      <div class="report-grid">
        {DIMS.map((dim) => {
          const items: BreakdownItem[] = r.breakdowns[dim].map((row) => ({
            name: breakdownName(dim, row.value),
            value: row.clicks + row.imported,
          }));
          const headingId = `dim-${dim}`;
          return (
            <section key={dim} class="card report-card" aria-labelledby={headingId}>
              <div class="report-card-head">
                <h2 id={headingId}>{DIM_TITLES[dim]}</h2>
                <ExportLink
                  href={days ? csvLink(props.csvBase, days, dim, withBots) : null}
                  what={DIM_TITLES[dim].toLowerCase()}
                />
              </div>
              <BreakdownList items={items} label={DIM_TITLES[dim]} />
            </section>
          );
        })}
      </div>
    </>
  );
}

/** The destination history (Q53): a list, newest first. No restore. */
function History(props: { link: LinkItem; items: HistoryItem[] }) {
  const { link, items } = props;
  const since = items[0]?.changed_at ?? link.created_at;
  return (
    <section class="card report-card" aria-labelledby="history-title">
      <h2 id="history-title">Destination history</h2>
      <ul class="history">
        <li>
          <span class="history-when">Since {dateTime(since)}</span>
          <span class="history-dest">{link.destination}</span>
          <span class="badge accent">Current</span>
        </li>
        {items.map((h, i) => (
          <li key={`${h.changed_at}-${i}`}>
            <span class="history-when">Until {dateTime(h.changed_at)}</span>
            <span class="history-dest">{h.destination}</span>
            <span class="muted small">Changed by {CHANGED_BY[h.source] ?? h.source}</span>
          </li>
        ))}
      </ul>
      {items.length === 0 ? <p class="muted small">The destination has not changed.</p> : null}
    </section>
  );
}
