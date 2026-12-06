import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { dayOf } from "../../../shared/day";
import { ApiError, apiFetch, apiReport, errorMessage } from "../api/client";
import { ChannelPicker } from "../components/channel-picker";
import {
  BarChart,
  type BarPoint,
  type BreakdownItem,
  BreakdownList,
  barSummary,
  dayPoints,
  type Stat,
  StatCards,
} from "../components/charts";
import { CopyButton } from "../components/copy";
import { DateRange, presetRange, type RangeChoice } from "../components/date-range";
import { DestinationCheck, FlaggedWarning } from "../components/destination-check";
import { ConfirmDialog, FormDialog } from "../components/dialog";
import { ErrorSummary, type Problem } from "../components/forms";
import { FathomFunnel } from "../components/funnel";
import { PageHeading } from "../components/page";
import { QrDialog, type QrTarget } from "../components/qr";
import { PasswordLockNote } from "../components/redirect-rules";
import { reportQuery } from "../components/report-doc";
import { TableWrap } from "../components/table";
import { focusSoonIfLost } from "../focus";
import {
  checksOn,
  type LinkItem,
  type MadeLinks,
  makeLinksMessage,
  type PasswordLock,
  ruleNotes,
  SOURCE_LABELS,
  shortText,
} from "../links";
import {
  type AllTime,
  allTimeParts,
  changeText,
  countryName,
  dateTime,
  dateTimeYear,
  type FathomLinkNumbers,
  formatNumber,
  type GroupNumbers,
  longDate,
  type SeriesDay,
  type SeriesHour,
  shareText,
  type Totals,
  UTC_NOTE,
  type VariantNumbers,
} from "../reports";
import { useApp } from "../state";
import type { ChannelItem } from "../templates";

/** The five breakdowns, in the order of the screen (spec section 14). */
export const DIMS = ["referrer_host", "country", "device", "browser", "os"] as const;
export type Dim = (typeof DIMS)[number];

export const DIM_TITLES: Record<Dim, string> = {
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
  /** The links of the group of a link in a group, with their clicks (Q93), or null. */
  group: GroupNumbers | null;
  /** The clicks of each targeting rule and A/B variant (Phase 4). */
  variants?: VariantNumbers[];
  /** The lock of the link password, or null for a link without one (Q103). */
  password_lock?: PasswordLock | null;
  /**
   * The Fathom numbers of the link (Phase 4, Q120), or null: the domain has no Fathom site, or
   * the range is the last 24 hours.
   */
  fathom?: FathomLinkNumbers | null;
  /** The all-time clicks without bots (Phase 5), or null for the last 24 hours. */
  all_time?: AllTime | null;
}

/** `GET …/links/:id/stats?from&to`. The report view of a link reads it too. */
export interface DayStats extends Common {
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
    const name = countryName(value);
    return name ? `${name} (${value})` : value;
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
 * Link analytics (LinkDetail.dc.html within Phase 4): the link with its state and its rules,
 * the lock of its password with "Unlock now" for editors, the range, totals, the clicks of
 * each day (or hour) with the previous period, the clicks of each targeting rule and A/B
 * variant, five breakdowns, the destination history (Q53, a list), and a CSV for each report.
 * Days are UTC days (Q62).
 */
export function LinkDetail(props: { id: number }) {
  const { me, active, canEditLinks, toast } = useApp();
  const on = checksOn(me);
  const today = dayOf(Date.now());
  const [choice, setChoice] = useState<RangeChoice>("30d");
  const [custom, setCustom] = useState(() => presetRange("30d", today));
  const [compare, setCompare] = useState(true);
  const [bots, setBots] = useState(false);
  const [data, setData] = useState<{ path: string; report: LinkStats } | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string } | null>(null);
  // Goes up after "Add channel", so the report reads again (a change clears its memory).
  const [version, setVersion] = useState(0);
  // The link whose QR code the dialog shows: this link or a link of its group.
  const [qrFor, setQrFor] = useState<QrTarget | null>(null);
  // The lock after "Unlock now", until the report is read again.
  const [lockNow, setLockNow] = useState<{ path: string; lock: PasswordLock | null } | null>(null);
  // Set by "Restore" until the report is read again: the selected button goes away with its
  // row, so the focus goes to the heading of the history card (spec section 12), and no
  // "Restore" starts on the report of before.
  const focusHistory = useRef(false);
  const [rereading, setRereading] = useState(false);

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
    const afterRestore = () => {
      if (!focusHistory.current) return;
      focusHistory.current = false;
      setRereading(false);
      // Only when the focus is lost: a person who changed the range meanwhile keeps it, and
      // after a failed read the button is still there, with the focus.
      focusSoonIfLost("history-title");
    };
    apiReport<LinkStats>(path)
      .then((report) => {
        if (!live) return;
        setData({ path, report });
        afterRestore();
      })
      .catch((error) => {
        if (!live) return;
        setFailed({
          status: error instanceof ApiError ? error.status : 0,
          message: errorMessage(error),
        });
        afterRestore();
      });
    return () => {
      live = false;
    };
  }, [path, version]);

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
      <LinkHeader link={report?.link ?? null} canEdit={canEditLinks} onQr={setQrFor} />
      {report && typeof active === "number" && report.link.has_password ? (
        <PasswordLockNote
          domainId={active}
          linkId={report.link.id}
          lock={lockNow?.path === path ? lockNow.lock : report.password_lock}
          canEdit={canEditLinks}
          onUnlocked={(lock) => setLockNow({ path: path ?? "", lock })}
        />
      ) : null}
      {report ? <FlaggedWarning safety={report.link.safety} keySet={on.safety} /> : null}
      {report && typeof active === "number" && (on.health || on.safety) ? (
        // The stored checks of the destination (Q111, Q116), and "Check on the next run" for
        // editors. Nothing is asked from the destination or from Google here.
        <section class="card stack-sm" aria-labelledby="checks-title">
          <h2 id="checks-title">Destination checks</h2>
          <DestinationCheck
            link={report.link}
            domainId={active}
            on={on}
            canQueue={canEditLinks}
            onStale={() => setVersion((v) => v + 1)}
          />
        </section>
      ) : null}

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
            {isHours(report) ? null : (
              // The report view of the same range, for print and "Save as PDF" (Q140).
              <a
                class="button small"
                href={`/admin/links/${props.id}/report?${reportQuery({
                  from: report.from,
                  to: report.to,
                  bots: report.bots_included,
                })}`}
              >
                Export PDF
              </a>
            )}
          </DateRange>
          <Report
            report={report}
            compare={compare}
            busy={busy}
            csvBase={`/admin/api${base}/stats.csv`}
          >
            {typeof active === "number" ? (
              <ChannelLinks
                domainId={active}
                link={report.link}
                group={report.group ?? null}
                fathom={report.fathom ?? null}
                canEdit={canEditLinks}
                period={isHours(report) ? "the last 24 hours" : `these ${report.days} days`}
                withBots={report.bots_included}
                onQr={setQrFor}
                onAdded={(text) => {
                  setVersion((v) => v + 1);
                  toast(text);
                }}
              />
            ) : null}
          </Report>
          <History
            link={report.link}
            items={report.destination_history}
            domainId={typeof active === "number" ? active : null}
            canEdit={canEditLinks}
            group={report.group ?? null}
            rereading={rereading}
            onRestored={(text) => {
              focusHistory.current = true;
              setRereading(true);
              setVersion((v) => v + 1);
              toast(text);
            }}
          />
          <p class="muted small">
            {UTC_NOTE} Bot clicks are not counted unless you select Include bots. Breakdowns never
            count bot clicks. Your own clicks are not counted while you are signed in, but only on
            the primary domain. IP addresses are never stored.
          </p>
        </>
      ) : !failed ? (
        <p class="muted">Loading the report…</p>
      ) : null}
      <QrDialog link={qrFor} onClose={() => setQrFor(null)} />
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
function LinkHeader(props: {
  link: LinkItem | null;
  canEdit: boolean;
  onQr: (link: QrTarget) => void;
}) {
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
  // The state (active, expired, click limit reached) is a badge with its word. Expired and
  // limit reached come from ruleNotes(), the same notes as in the links list.
  const notes = ruleNotes(link);
  const inactive = link.inactive_reason ?? null;
  return (
    <div class="page-header">
      <div class="stack-sm">
        <PageHeading title="Link report">
          <span class="slug">{hostOf(link.short_url)}</span>
        </PageHeading>
        <ul class="tags">
          {inactive === null ? <li class="badge ok">Active</li> : null}
          <li class="badge accent">{link.status_code} redirect</li>
          <li class="badge">From {SOURCE_LABELS[link.source] ?? link.source}</li>
          {notes.map((n) => (
            <li key={n.text} class={n.warn ? "badge warn" : "badge"}>
              {n.text}
            </li>
          ))}
        </ul>
        {inactive === "expired" && link.expires_at ? (
          <p class="note warn">
            This link no longer redirects: it expired on {dateTimeYear(link.expires_at)}. Visitors
            get the not-found behavior of the domain.
          </p>
        ) : null}
        {inactive === "limit_reached" && typeof link.max_clicks === "number" ? (
          <p class="note warn">
            This link no longer redirects: its click limit of {formatNumber(link.max_clicks)} is
            reached. Visitors get the not-found behavior of the domain.
          </p>
        ) : null}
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
        <button
          type="button"
          class="button"
          aria-haspopup="dialog"
          onClick={() => props.onQr({ url: link.short_url, slug: link.slug })}
        >
          QR code
        </button>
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

function Report(props: {
  report: LinkStats;
  compare: boolean;
  busy: boolean;
  csvBase: string;
  /** Shown after the chart: the channel links card (LinkDetail.dc.html). */
  children?: ComponentChildren;
}) {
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
  // "Clicks, all time", as in the links list, with the clicks from before CLCK named (Phase 5).
  const allTime = !hours && r.all_time ? r.all_time : null;
  if (allTime) {
    stats.push({
      label: "Clicks, all time",
      value: formatNumber(allTime.total),
      sub: allTimeParts(allTime) ?? "Since the link was made, without bots",
    });
  }
  // The Fathom cards (LinkDetail.dc.html, Q118): on the days that Fathom numbers are stored for.
  const fathom = !hours && r.fathom && r.fathom.campaign && r.fathom.days > 0 ? r.fathom : null;
  if (fathom) {
    const on = `${formatNumber(fathom.days)} ${fathom.days === 1 ? "day" : "days"} with Fathom numbers`;
    stats.push({
      label: "Fathom visits",
      value: formatNumber(fathom.visits),
      sub: `${shareText(fathom.visits, fathom.clicks)} of clicks, on ${on}`,
    });
    stats.push({
      label: "Conversions",
      value: fathom.event ? formatNumber(fathom.conversions) : "–",
      sub: fathom.event ? `Event: ${fathom.event}` : "No conversion event is set",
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
    : dayPoints(r.series, r.previous.series);
  const title = hours ? "Clicks per hour" : "Clicks per day";
  const summary = barSummary(title, points, compare);

  return (
    <>
      <StatCards
        stats={stats}
        label={`Totals of the last ${period}${allTime ? ", and all-time clicks" : ""}`}
        busy={busy}
      />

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
            The last 24 hours, by hour (UTC). CSV files and PDF reports are for ranges of days.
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

      {!hours && r.fathom ? (
        <FathomFunnel
          fathom={r.fathom}
          csv={days ? csvLink(props.csvBase, days, "fathom", withBots) : null}
        />
      ) : null}

      {props.children}

      {r.variants && r.variants.length > 0 ? (
        <Variants
          variants={r.variants}
          csv={days ? csvLink(props.csvBase, days, "variants", withBots) : null}
          period={hours ? "the last 24 hours" : `these ${r.days} days`}
        />
      ) : null}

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

/**
 * "Rules and variants" (Phase 4): the clicks of each targeting rule and A/B variant of the
 * link in the range, with its share. A rule or variant that the link no longer has shows with
 * its ID. Bot clicks are never counted here.
 */
function Variants(props: { variants: VariantNumbers[]; csv: string | null; period: string }) {
  const total = props.variants.reduce((a, v) => a + v.clicks, 0);
  return (
    <section class="card report-card" aria-labelledby="variants-title">
      <div class="report-card-head">
        <h2 id="variants-title">Rules and variants</h2>
        <ExportLink href={props.csv} what="rules and variants" />
      </div>
      <TableWrap label="Clicks of each rule and variant">
        <table class="variants-table">
          <thead>
            <tr>
              <th scope="col">Rule or variant</th>
              <th scope="col">Destination</th>
              <th scope="col" class="num">
                Clicks
              </th>
              <th scope="col">Share of clicks</th>
            </tr>
          </thead>
          <tbody>
            {props.variants.map((v) => {
              const share = total > 0 ? Math.round((v.clicks / total) * 100) : 0;
              const kind = v.kind === "rule" ? "Rule" : "Variant";
              return (
                <tr key={v.variant}>
                  <th scope="row">
                    {v.removed || v.name === null ? `${kind} ${v.id} (removed)` : v.name}
                  </th>
                  <td class="history-dest">
                    {v.removed ? "–" : (v.destination ?? "The link's own destination")}
                  </td>
                  <td class="num">{formatNumber(v.clicks)}</td>
                  <td>
                    <span class="share">
                      <span class="breakdown-track" aria-hidden="true">
                        <span
                          class="breakdown-bar"
                          style={{ inlineSize: `${Math.max(share > 0 ? 1 : 0, share)}%` }}
                        />
                      </span>
                      <span class="share-value">{total > 0 ? `${share}%` : "–"}</span>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
      <p class="muted small">
        Clicks in {props.period}, without bots. A visitor that no rule matched, on a link without an
        A/B split, is in the totals only.
      </p>
    </section>
  );
}

/**
 * The destination history (Q53): a list, newest first. An editor or the owner gets "Restore"
 * on each old destination that is not the destination of now (LinkDetail.dc.html). After a
 * confirm, it sends the old destination as a change of the link (`PATCH`, only `destination`),
 * the same change as a save of the link form: the destination rules, the Safe Browsing check,
 * the group (every link of a group moves, Q77), the history rows, the hold of an app (Q182),
 * and the `links.updated` event are those of the server's change of a destination.
 */
function History(props: {
  link: LinkItem;
  items: HistoryItem[];
  /** The active domain, or null for "All domains" (read-only). */
  domainId: number | null;
  canEdit: boolean;
  group: GroupNumbers | null;
  /** True after a restore, until the report is read again. */
  rereading: boolean;
  /** After a restore: read the report again and show `text`. */
  onRestored: (text: string) => void;
}) {
  const { link, items } = props;
  const { toast } = useApp();
  // The old destination of the open dialog, or null.
  const [target, setTarget] = useState<HistoryItem | null>(null);
  // A ref, so that a second click before the next render sends nothing.
  const sending = useRef(false);
  const [sendingNow, setSendingNow] = useState(false);
  // No new restore while one is sent, or until the report of after it is on the page.
  const busy = sendingNow || props.rereading;
  const since = items[0]?.changed_at ?? link.created_at;
  const domainId = props.domainId;
  const canRestore = props.canEdit && domainId !== null;
  // The links that a destination change moves: every link of the group that is not deleted,
  // this link included (Q77).
  const moving = Math.max(1, props.group?.links.length ?? 1);
  const others = moving - 1;
  const hasRules = Boolean(
    link.targeting && (link.targeting.rules.length > 0 || link.targeting.split.length > 0),
  );

  const restore = async () => {
    const h = target;
    // The dialog closes first: no message shows while a dialog is open (spec section 12).
    setTarget(null);
    if (!h || domainId === null || sending.current || props.rereading) return;
    sending.current = true;
    setSendingNow(true);
    try {
      // Only `destination`: every other value of the link stays as it is.
      await apiFetch(`/domains/${domainId}/links/${link.id}`, {
        method: "PATCH",
        body: { destination: h.destination },
      });
      props.onRestored(
        moving > 1
          ? `Restored the destination ${h.destination} for ${moving} links.`
          : `Restored the destination ${h.destination}.`,
      );
    } catch (error) {
      // The server's text as it is: a Safe Browsing refusal keeps "may be unsafe" and
      // "Advisory provided by Google".
      toast(`The destination was not restored. ${errorMessage(error)}`, "error");
    } finally {
      sending.current = false;
      setSendingNow(false);
    }
  };

  return (
    <>
      <section class="card report-card" aria-labelledby="history-title">
        <h2 id="history-title" tabIndex={-1}>
          Destination history
        </h2>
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
              {canRestore && h.destination !== link.destination ? (
                <button
                  type="button"
                  class="button small"
                  aria-haspopup="dialog"
                  // Not `disabled` while a restore runs, so the focus stays on the button.
                  aria-disabled={busy ? "true" : undefined}
                  onClick={() => {
                    if (!busy) setTarget(h);
                  }}
                >
                  Restore
                  <span class="visually-hidden">
                    {" "}
                    the destination {h.destination}, used until {dateTime(h.changed_at)}
                  </span>
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        {items.length === 0 ? <p class="muted small">The destination has not changed.</p> : null}
      </section>
      {canRestore ? (
        <ConfirmDialog
          open={target !== null}
          title="Restore this destination?"
          confirmLabel="Restore"
          onConfirm={() => void restore()}
          onClose={() => setTarget(null)}
        >
          {target ? (
            <>
              <p>{shortText(link.short_url)} will go to this destination again:</p>
              <p class="history-dest">
                <code>{target.destination}</code>
              </p>
              <p>
                It goes to <span class="history-dest">{link.destination}</span> now. That
                destination stays in the history, so you can restore it later.
              </p>
              {others > 0 ? (
                <p>
                  This link shares its destination with {others} other{" "}
                  {others === 1 ? "link" : "links"}.{" "}
                  {others === 1 ? "Both links" : `All ${moving} links`} will go to the restored
                  destination.
                </p>
              ) : null}
              {hasRules ? (
                <p>
                  The targeting rules and A/B variants of this link do not change. Visitors that a
                  rule or a variant sends to another destination still go there.
                </p>
              ) : null}
            </>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** "A", "A and B", or "A, B, and C". */
function listText(items: string[]): string {
  return new Intl.ListFormat("en-US", { style: "long", type: "conjunction" }).format(items);
}

/** "bluesky / social", "bluesky", or "None". */
export function utmPair(source: string | null, medium: string | null): string {
  if (source && medium) return `${source} / ${medium}`;
  return source ?? medium ?? "None";
}

/**
 * The "Channel links" card (LinkDetail.dc.html within Phase 3): every link of the group with
 * its clicks in the range and its share of the group's clicks, and a "Total" row. Each link
 * has its own clicks: the main link does not add the clicks of its channel links (Q93).
 * Editors get "Add channel" with the channels that the group does not have yet.
 * With a Fathom site and a conversion event (Phase 4, Q120), the "Conversions" column has the
 * conversions of each link's source of the campaign, on the days that Fathom numbers are stored
 * for: the main link has the visits without a source (or of its own source).
 */
function ChannelLinks(props: {
  domainId: number;
  link: LinkItem;
  group: GroupNumbers | null;
  /** The Fathom numbers of the report, for the "Conversions" column, or null. */
  fathom: FathomLinkNumbers | null;
  canEdit: boolean;
  period: string;
  withBots: boolean;
  onQr: (link: QrTarget) => void;
  onAdded: (text: string) => void;
}) {
  const { group, link, canEdit, domainId } = props;
  // "Add channel" works on the main link of the group.
  const mainId = group
    ? (group.links.find((l) => l.channel === null)?.id ?? null)
    : !link.channel
      ? link.id
      : null;
  const [channels, setChannels] = useState<ChannelItem[] | null>(null);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canEdit || mainId === null) return;
    let live = true;
    apiFetch<{ channels: ChannelItem[] }>(`/domains/${domainId}/channels`)
      .then((r) => {
        if (live) setChannels(r.channels);
      })
      .catch(() => {
        if (live) setChannels([]);
      });
    return () => {
      live = false;
    };
  }, [canEdit, mainId, domainId]);

  const have = new Set((group?.links ?? []).map((l) => l.channel).filter((c) => c !== null));
  // A deleted channel link is never made again (Q76), so its channel is not offered. The
  // card says why, with the channel's name, or its key when the channel is gone too.
  const deleted = group?.deleted_channels ?? [];
  const missing = (channels ?? []).filter((c) => !have.has(c.key) && !deleted.includes(c.key));
  const deletedNames =
    canEdit && channels !== null
      ? deleted.map((key) => channels.find((c) => c.key === key)?.name ?? key)
      : [];
  const canAdd = canEdit && mainId !== null && missing.length > 0;
  // A link without a group gets the card only when channels can be added to it.
  if (!group && !canAdd) return null;

  const add = async () => {
    if (picked.length === 0) {
      setProblems([{ field: null, message: "Choose at least one channel." }]);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      const res = await apiFetch<MadeLinks>(`/domains/${domainId}/links/${mainId}/channels`, {
        body: { channels: picked },
      });
      const made = res.links.filter((l) => l.created).length;
      const parts = [`Made ${made} channel ${made === 1 ? "link" : "links"}.`];
      for (const s of res.skipped) {
        parts.push(
          `The ${s.channel} channel link /${s.slug} was deleted before. It is not made again.`,
        );
      }
      setOpen(false);
      setPicked([]);
      props.onAdded(parts.join(" "));
    } catch (error) {
      setProblems([{ field: null, message: makeLinksMessage(error, errorMessage) }]);
    } finally {
      setBusy(false);
    }
  };

  const total = group?.total_clicks ?? 0;
  // The conversions of each link: the row of its source of the campaign. Only with an event.
  const f = props.fathom;
  const showConversions = f !== null && f.campaign !== null && f.event !== null;
  const conversionsOf = (source: string | null): number | null => {
    if (!showConversions || !f || f.days === 0) return null;
    return f.by_source.find((s) => s.source === (source ?? ""))?.conversions ?? 0;
  };
  const totalConversions = (group?.links ?? []).reduce(
    (n, l) => n + (conversionsOf(l.utm_source) ?? 0),
    0,
  );
  return (
    <section class="card report-card" aria-labelledby="channel-links-title">
      <div class="report-card-head">
        <h2 id="channel-links-title">Channel links</h2>
        {canAdd ? (
          <button
            type="button"
            class="button small"
            onClick={() => {
              setPicked([]);
              setProblems([]);
              setOpen(true);
            }}
          >
            Add channel
          </button>
        ) : null}
      </div>
      {group ? (
        <>
          <TableWrap label="Channel links of this group">
            <table class="group-table">
              <thead>
                <tr>
                  <th scope="col">Short link</th>
                  <th scope="col">utm_source / utm_medium</th>
                  <th scope="col" class="num">
                    Clicks
                  </th>
                  {showConversions ? (
                    <th scope="col" class="num">
                      Conversions
                    </th>
                  ) : null}
                  <th scope="col">Share of clicks</th>
                </tr>
              </thead>
              <tbody>
                {group.links.map((l) => {
                  const share = total > 0 ? Math.round((l.clicks / total) * 100) : 0;
                  return (
                    <tr key={l.id}>
                      <td>
                        <div class="stack-sm">
                          {l.id === link.id ? (
                            <span class="slug">{shortText(l.short_url)}</span>
                          ) : (
                            <a class="slug" href={`/admin/links/${l.id}/stats`}>
                              {shortText(l.short_url)}
                            </a>
                          )}
                          <span class="small muted">
                            {l.channel === null ? "Main link" : (l.channel_name ?? l.channel)}
                            {l.id === link.id ? " · this report" : ""}
                          </span>
                          <div>
                            <button
                              type="button"
                              class="button small"
                              aria-haspopup="dialog"
                              onClick={() => props.onQr({ url: l.short_url, slug: l.slug })}
                            >
                              QR code
                              <span class="visually-hidden"> for {shortText(l.short_url)}</span>
                            </button>
                          </div>
                        </div>
                      </td>
                      <td>
                        <code>{utmPair(l.utm_source, l.utm_medium)}</code>
                      </td>
                      <td class="num">{formatNumber(l.clicks)}</td>
                      {showConversions ? (
                        <td class="num">
                          {(() => {
                            const c = conversionsOf(l.utm_source);
                            return c === null ? "–" : formatNumber(c);
                          })()}
                        </td>
                      ) : null}
                      <td>
                        <span class="share">
                          <span class="breakdown-track" aria-hidden="true">
                            <span
                              class="breakdown-bar"
                              style={{ inlineSize: `${Math.max(share > 0 ? 1 : 0, share)}%` }}
                            />
                          </span>
                          <span class="share-value">{total > 0 ? `${share}%` : "–"}</span>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td />
                  <td class="num">
                    <strong>{formatNumber(total)}</strong>
                  </td>
                  {showConversions ? (
                    <td class="num">
                      <strong>{f && f.days > 0 ? formatNumber(totalConversions) : "–"}</strong>
                    </td>
                  ) : null}
                  <td>{total > 0 ? "100%" : "–"}</td>
                </tr>
              </tfoot>
            </table>
          </TableWrap>
          <p class="muted small">
            Clicks in {props.period}
            {props.withBots ? ", with bots" : ""}. Each link counts its own clicks: the main link
            does not include the clicks of its channel links.
            {showConversions && f
              ? f.days > 0
                ? ` Conversions: Fathom's ${f.event} by the source of each link, on ${f.days} ${f.days === 1 ? "day" : "days"} with Fathom numbers (estimated). Sources that no link uses are not in the table.`
                : " Conversions: Fathom has no stored numbers for these days."
              : ""}
          </p>
        </>
      ) : (
        <p class="muted">This link has no channel links yet.</p>
      )}
      {deletedNames.length > 0 ? (
        <p class="muted small">
          The {listText(deletedNames)} channel {deletedNames.length === 1 ? "link" : "links"} of
          this group {deletedNames.length === 1 ? "was" : "were"} deleted. A deleted channel link is
          not made again.
        </p>
      ) : null}
      <FormDialog
        open={open}
        title="Add channel links"
        submitLabel="Add links"
        busy={busy}
        onSubmit={add}
        onClose={() => setOpen(false)}
      >
        <ErrorSummary problems={problems} />
        <ChannelPicker
          idPrefix="add-channel"
          legend="Channels"
          hint="Each channel link gets the destination of this group, the channel's utm_source and utm_medium, and the slug of the main link with the channel's ending."
          channels={missing}
          selected={picked}
          onChange={setPicked}
        />
      </FormDialog>
    </section>
  );
}
