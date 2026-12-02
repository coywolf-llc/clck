import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { dayOf } from "../../../shared/day";
import { ApiError, apiReport, errorMessage } from "../api/client";
import { BarChart, barSummary, dayPoints } from "../components/charts";
import { fathomDaysText, matchText } from "../components/funnel";
import { PageHeading } from "../components/page";
import {
  AllTimeTable,
  BreakdownTable,
  DocTable,
  ReportFacts,
  ReportPart,
  ReportToolbar,
  rangeText,
  readReportRange,
  reportQuery,
  TotalsTable,
  useRangeShown,
} from "../components/report-doc";
import { ruleNotes, shortText } from "../links";
import {
  dateTimeYear,
  FATHOM_CODE_TEXT,
  type FathomLinkNumbers,
  formatNumber,
  type GroupNumbers,
  shareText,
  UTC_NOTE,
  type VariantNumbers,
} from "../reports";
import { useApp } from "../state";
import { breakdownName, type DayStats, DIM_TITLES, DIMS, type Dim, utmPair } from "./LinkDetail";

/** The header of the first column of each breakdown table. */
const DIM_COLUMNS: Record<Dim, string> = {
  referrer_host: "Referrer host",
  country: "Country",
  device: "Device",
  browser: "Browser",
  os: "Operating system",
};

/**
 * The report view of a link (docs/plan-phase-5.md, "PDF export", Task 8): the link, the range,
 * the totals with the previous period, the clicks of each day as a chart and a table, the five
 * breakdowns, the rules and variants, the channel links of its group, and the Fathom numbers.
 * It reads `GET …/links/:id/stats?from&to`, the answer of link analytics, and nothing else.
 * Viewers and up, on the active domain: a link of another domain is not found.
 */
export function LinkReport(props: { id: number }) {
  const { active } = useApp();
  const { query } = useLocation();
  const today = dayOf(Date.now());
  const { range, problem } = readReportRange(query, today);
  const path =
    active === "all" || problem
      ? null
      : `/domains/${active}/links/${props.id}/stats?${reportQuery(range)}`;
  const [data, setData] = useState<{ path: string; report: DayStats; made: string } | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string } | null>(null);

  useEffect(() => {
    if (!path) return;
    let live = true;
    setFailed(null);
    apiReport<DayStats>(path)
      .then((report) => {
        if (live) setData({ path, report, made: new Date().toISOString() });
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

  const current = data && data.path === path ? data : null;
  const status = useRangeShown(path, current?.path ?? null, range);
  const host = current ? shortText(current.report.link.short_url) : null;
  return (
    <div class="report-view stack">
      <ReportToolbar
        back={{ href: `/admin/links/${props.id}/stats`, label: "Back to link analytics" }}
        range={range}
        today={today}
        problem={problem}
        ready={current !== null}
        status={status}
      />
      <article class="report-doc stack" aria-labelledby="page-title">
        <PageHeading
          title="Link report"
          fullTitle={
            host ? `CLCK report: ${host}, ${range.from} to ${range.to}` : "CLCK report: link"
          }
        >
          {host ? `Link report: ${host}` : "Link report"}
        </PageHeading>
        {active === "all" ? (
          <p class="note">Choose a domain to see the report of a link.</p>
        ) : failed ? (
          <p class="error-text" role="alert">
            {failed.status === 404 ? "There is no such link on this domain." : failed.message}
          </p>
        ) : current ? (
          <LinkDocument report={current.report} made={current.made} />
        ) : path ? (
          <p>Loading the report…</p>
        ) : null}
      </article>
    </div>
  );
}

function LinkDocument(props: { report: DayStats; made: string }) {
  const { report: r } = props;
  const link = r.link;
  const state = [
    ...(link.inactive_reason === null ? ["Active"] : []),
    ...ruleNotes(link).map((n) => n.text),
    `${link.status_code} redirect`,
  ];
  const points = dayPoints(r.series, r.previous.series);
  const facts = [
    { label: "Short link", value: shortText(link.short_url) },
    ...(link.title ? [{ label: "Title", value: link.title }] : []),
    { label: "Destination", value: link.destination },
    { label: "State", value: state.join(" · ") },
    { label: "Range", value: `${rangeText(r.from, r.to)} (${r.days} days, UTC)` },
    { label: "Previous period", value: rangeText(r.previous.from, r.previous.to) },
    {
      label: "Bot clicks",
      value: r.bots_included ? "Included in the clicks" : "Not counted in the clicks",
    },
    { label: "Made", value: dateTimeYear(props.made) },
  ];
  return (
    <>
      <ReportFacts items={facts} />
      <ReportPart id="totals" title="Totals">
        <TotalsTable
          caption="Totals of this period and of the previous period"
          totals={r.totals}
          previous={r.previous.totals}
          botsIncluded={r.bots_included}
        />
        {r.all_time ? <AllTimeTable allTime={r.all_time} /> : null}
      </ReportPart>
      <ReportPart id="days" title="Clicks per day">
        {r.totals.imported > 0 || r.previous.totals.imported > 0 ? (
          <p class="small">The columns include imported clicks.</p>
        ) : null}
        <BarChart
          static
          title="Clicks per day"
          caption="Clicks per day, and the same day of the previous period"
          points={points}
          compare
          unit="Day (UTC)"
          summary={barSummary("Clicks per day", points, true)}
        />
      </ReportPart>
      {DIMS.map((dim) => (
        <ReportPart key={dim} id={`dim-${dim}`} title={DIM_TITLES[dim]}>
          <BreakdownTable
            caption={`${DIM_TITLES[dim]}, most clicks first`}
            name={DIM_COLUMNS[dim]}
            items={r.breakdowns[dim].map((row) => ({
              key: row.value,
              name: breakdownName(dim, row.value),
              value: row.clicks + row.imported,
              other: dim === "referrer_host" && row.value === "(other)",
            }))}
          />
        </ReportPart>
      ))}
      {r.variants && r.variants.length > 0 ? <VariantsPart variants={r.variants} /> : null}
      {r.group ? <GroupPart group={r.group} linkId={link.id} fathom={r.fathom ?? null} /> : null}
      {r.fathom ? <FathomPart fathom={r.fathom} /> : null}
      <ReportPart id="notes" title="About these numbers">
        <p class="small">
          {UTC_NOTE} Bot clicks are not counted unless the report includes them. Breakdowns, rules,
          and variants never count bot clicks. A breakdown shows the 20 values with the most clicks,
          and the rest as Other. Clicks of a signed-in user of the admin are not counted on the
          primary domain. IP addresses are never stored.
        </p>
      </ReportPart>
    </>
  );
}

/** The clicks of each targeting rule and A/B variant, as link analytics shows them. */
function VariantsPart(props: { variants: VariantNumbers[] }) {
  const total = props.variants.reduce((a, v) => a + v.clicks, 0);
  return (
    <ReportPart id="variants" title="Rules and variants">
      <DocTable
        caption="Clicks of each rule and variant, without bots"
        columns={[
          { label: "Rule or variant" },
          { label: "Destination" },
          { label: "Clicks", num: true },
          { label: "Share", num: true },
        ]}
        rows={props.variants.map((v) => {
          const kind = v.kind === "rule" ? "Rule" : "Variant";
          return {
            key: v.variant,
            cells: [
              v.removed || v.name === null ? `${kind} ${v.id} (removed)` : v.name,
              v.removed ? "–" : (v.destination ?? "The link's own destination"),
              formatNumber(v.clicks),
              total > 0 ? `${Math.round((v.clicks / total) * 100)}%` : "–",
            ],
          };
        })}
      />
      <p class="small">
        A visitor that no rule matched, on a link without an A/B split, is in the totals only.
      </p>
    </ReportPart>
  );
}

/**
 * The channel links of the group (Q93): each link with its own clicks, its share, and with a
 * Fathom event the conversions of its source. The short links are text, not links.
 */
function GroupPart(props: {
  group: GroupNumbers;
  linkId: number;
  fathom: FathomLinkNumbers | null;
}) {
  const { group } = props;
  const total = group.total_clicks;
  const f = props.fathom;
  const conversions = f !== null && f.campaign !== null && f.event !== null;
  const conversionsOf = (source: string | null): number | null => {
    if (!conversions || !f || f.days === 0) return null;
    return f.by_source.find((s) => s.source === (source ?? ""))?.conversions ?? 0;
  };
  const totalConversions = group.links.reduce((n, l) => n + (conversionsOf(l.utm_source) ?? 0), 0);
  const share = (v: number) => (total > 0 ? `${Math.round((v / total) * 100)}%` : "–");
  return (
    <ReportPart id="group" title="Channel links">
      <DocTable
        caption="The links of this group, each with its own clicks"
        columns={[
          { label: "Short link" },
          { label: "Channel" },
          { label: "utm_source / utm_medium" },
          { label: "Clicks", num: true },
          ...(conversions ? [{ label: "Conversions", num: true }] : []),
          { label: "Share", num: true },
        ]}
        rows={group.links.map((l) => {
          const c = conversionsOf(l.utm_source);
          return {
            key: String(l.id),
            cells: [
              shortText(l.short_url),
              `${l.channel === null ? "Main link" : (l.channel_name ?? l.channel)}${
                l.id === props.linkId ? " (this report)" : ""
              }`,
              utmPair(l.utm_source, l.utm_medium),
              formatNumber(l.clicks),
              ...(conversions ? [c === null ? "–" : formatNumber(c)] : []),
              share(l.clicks),
            ],
          };
        })}
        foot={[
          "Total",
          "",
          "",
          formatNumber(total),
          ...(conversions ? [f && f.days > 0 ? formatNumber(totalConversions) : "–"] : []),
          total > 0 ? "100%" : "–",
        ]}
      />
      <p class="small">
        The main link does not include the clicks of its channel links.
        {conversions && f
          ? f.days > 0
            ? ` Conversions: Fathom's ${f.event} by the source of each link, on ${f.days} ${f.days === 1 ? "day" : "days"} with Fathom numbers (estimated).`
            : " Conversions: Fathom has no stored numbers for these days."
          : ""}
      </p>
    </ReportPart>
  );
}

/** The Fathom numbers and the funnel of the link (Q118, Q120), on the days Fathom has. */
function FathomPart(props: { fathom: FathomLinkNumbers }) {
  const f = props.fathom;
  const days = fathomDaysText(f);
  const problem =
    f.code && f.code !== "ok" && f.code !== "capped" ? FATHOM_CODE_TEXT[f.code] : null;
  return (
    <ReportPart id="fathom" title="Fathom funnel">
      {!f.campaign ? (
        <p>This link has no utm_campaign, so Fathom visits cannot be matched to it.</p>
      ) : !days ? (
        <p>Fathom has no stored numbers for these days.</p>
      ) : (
        <>
          <p class="small">
            {matchText(f)}. Days: {days} ({formatNumber(f.days)} {f.days === 1 ? "day" : "days"}{" "}
            with Fathom numbers).
          </p>
          <DocTable
            caption="Clicks, Fathom visits, and conversions on the same days"
            columns={[
              { label: "Step" },
              { label: "Number", num: true },
              { label: "Share of the step before", num: true },
            ]}
            rows={[
              {
                key: "clicks",
                cells: [
                  f.group
                    ? "Short-link clicks of the group, without bots"
                    : "Short-link clicks, without bots",
                  formatNumber(f.clicks),
                  "–",
                ],
              },
              {
                key: "visits",
                cells: ["Fathom visits", formatNumber(f.visits), shareText(f.visits, f.clicks)],
              },
              ...(f.event
                ? [
                    {
                      key: "conversions",
                      cells: [
                        `Conversions (${f.event})`,
                        formatNumber(f.conversions),
                        shareText(f.conversions, f.visits),
                      ],
                    },
                  ]
                : []),
            ]}
          />
        </>
      )}
      {problem ? <p>Last Fathom read: {problem}</p> : null}
      {f.campaign ? (
        <p class="small">
          Estimated. Fathom numbers and clicks do not have to agree: a visitor can block Fathom, a
          bot click is not a visit, and other links or sites can use the same campaign.
        </p>
      ) : null}
    </ReportPart>
  );
}
