import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { dayOf } from "../../../shared/day";
import { apiReport, errorMessage } from "../api/client";
import { BarChart, barSummary, dayPoints } from "../components/charts";
import { fathomDaysText } from "../components/funnel";
import { PageHeading } from "../components/page";
import {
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
import {
  type DomainStats,
  dateTimeYear,
  FATHOM_CODE_TEXT,
  type FathomNumbers,
  formatNumber,
  shareText,
  UTC_NOTE,
} from "../reports";
import { useApp } from "../state";

/**
 * The report view of the active domain (docs/plan-phase-5.md, "PDF export", Task 9): the
 * domain, the range, the totals with the previous period, the clicks of each day as a chart
 * and a table, and the Fathom totals. It reads `GET /domains/:domainId/stats?from&to`, the
 * route of the totals on the links list, and shows nothing else of it: the owner's notes on
 * the daily job are not part of a report. "All domains" has no report view, as it has no CSV.
 */
export function DomainReport() {
  const { active, domain } = useApp();
  const { query } = useLocation();
  const today = dayOf(Date.now());
  const { range, problem } = readReportRange(query, today);
  const path =
    active === "all" || problem ? null : `/domains/${active}/stats?${reportQuery(range)}`;
  const [data, setData] = useState<{ path: string; report: DomainStats; made: string } | null>(
    null,
  );
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!path) return;
    let live = true;
    setFailed(null);
    apiReport<DomainStats>(path)
      .then((report) => {
        if (live) setData({ path, report, made: new Date().toISOString() });
      })
      .catch((error) => {
        if (live) setFailed(errorMessage(error));
      });
    return () => {
      live = false;
    };
  }, [path]);

  const current = data && data.path === path ? data : null;
  const status = useRangeShown(path, current?.path ?? null, range);
  const host = active === "all" ? null : (domain?.hostname ?? null);
  return (
    <div class="report-view stack">
      <ReportToolbar
        back={{ href: "/admin/links", label: "Back to links" }}
        range={range}
        today={today}
        problem={problem}
        ready={current !== null}
        status={status}
      />
      <article class="report-doc stack" aria-labelledby="page-title">
        <PageHeading
          title="Domain report"
          fullTitle={
            host && current
              ? `CLCK report: ${host}, ${range.from} to ${range.to}`
              : "CLCK report: domain"
          }
        >
          {host ? `Domain report: ${host}` : "Domain report"}
        </PageHeading>
        {active === "all" ? (
          <p class="note">Choose a domain to see its report.</p>
        ) : failed ? (
          <p class="error-text" role="alert">
            {failed}
          </p>
        ) : current && host ? (
          <DomainDocument host={host} report={current.report} made={current.made} />
        ) : path ? (
          <p>Loading the report…</p>
        ) : null}
      </article>
    </div>
  );
}

function DomainDocument(props: { host: string; report: DomainStats; made: string }) {
  const { report: r } = props;
  const points = dayPoints(r.series, r.previous.series);
  return (
    <>
      <ReportFacts
        items={[
          { label: "Domain", value: props.host },
          { label: "Range", value: `${rangeText(r.from, r.to)} (${r.days} days, UTC)` },
          { label: "Previous period", value: rangeText(r.previous.from, r.previous.to) },
          {
            label: "Bot clicks",
            value: r.bots_included ? "Included in the clicks" : "Not counted in the clicks",
          },
          { label: "Made", value: dateTimeYear(props.made) },
        ]}
      />
      <ReportPart id="totals" title="Totals">
        <TotalsTable
          caption="Totals of every link of the domain, this period and the previous period"
          totals={r.totals}
          previous={r.previous.totals}
          botsIncluded={r.bots_included}
        />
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
      {r.fathom ? <FathomPart fathom={r.fathom} /> : null}
      <ReportPart id="notes" title="About these numbers">
        <p class="small">
          {UTC_NOTE} Bot clicks are not counted unless the report includes them. Clicks of a
          signed-in user of the admin are not counted on the primary domain. IP addresses are never
          stored.
        </p>
      </ReportPart>
    </>
  );
}

/** The Fathom totals of the domain (Q118): the campaigns of its links, on the days Fathom has. */
function FathomPart(props: { fathom: FathomNumbers }) {
  const f = props.fathom;
  const days = fathomDaysText(f);
  const problem =
    f.code && f.code !== "ok" && f.code !== "capped" ? FATHOM_CODE_TEXT[f.code] : null;
  return (
    <ReportPart id="fathom" title="Fathom">
      {!days ? (
        <p>
          {f.through
            ? "Fathom has no stored numbers for these days."
            : "Fathom was not read for this domain yet."}
        </p>
      ) : (
        <>
          <p class="small">
            The campaigns of your links. Days: {days} ({formatNumber(f.days)}{" "}
            {f.days === 1 ? "day" : "days"} with Fathom numbers).
          </p>
          <DocTable
            caption="Clicks, Fathom visits, and conversions on the same days"
            columns={[
              { label: "Step" },
              { label: "Number", num: true },
              { label: "Share of clicks", num: true },
            ]}
            rows={[
              {
                key: "clicks",
                cells: ["Short-link clicks, without bots", formatNumber(f.clicks), "–"],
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
                        shareText(f.conversions, f.clicks),
                      ],
                    },
                  ]
                : []),
            ]}
          />
        </>
      )}
      {problem ? <p>Last Fathom read: {problem}</p> : null}
      <p class="small">
        Estimated. Fathom numbers and clicks do not have to agree: a visitor can block Fathom, a bot
        click is not a visit, and other sites can use the same campaigns.
      </p>
    </ReportPart>
  );
}
