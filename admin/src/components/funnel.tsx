import {
  FATHOM_CODE_TEXT,
  FATHOM_DASHBOARD_URL,
  FATHOM_UPDATE_NOTE,
  type FathomLinkNumbers,
  formatNumber,
  longDate,
  shareText,
} from "../reports";

/**
 * The Fathom funnel card of link analytics (LinkDetail.dc.html, docs/plan-phase-4.md, Q118,
 * Q120): clicks → Fathom visits → conversions, each with its share of the step before. The
 * numbers are text; the bars only repeat them (`aria-hidden`). The three numbers use the same
 * days: the days of the range that Fathom numbers are stored for.
 */

/** The days of the numbers as text, or null when none is stored. */
export function fathomDaysText(f: { from: string | null; to: string | null }): string | null {
  if (!f.from || !f.to) return null;
  return f.from === f.to ? longDate(f.from) : `${longDate(f.from)} to ${longDate(f.to)}`;
}

/** What the funnel of a link matches, in words. */
export function matchText(f: FathomLinkNumbers): string {
  if (!f.campaign) return "";
  if (f.group)
    return `Matched by utm_campaign=${f.campaign}, every source: the clicks of the group`;
  if (f.source) return `Matched by utm_campaign=${f.campaign} and utm_source=${f.source}`;
  return `Matched by utm_campaign=${f.campaign}, every source`;
}

interface Step {
  label: string;
  value: number;
  note: string;
}

export function FathomFunnel(props: {
  fathom: FathomLinkNumbers;
  /** The CSV file of the Fathom numbers, or null. */
  csv: string | null;
}) {
  const f = props.fathom;
  const days = fathomDaysText(f);
  const steps: Step[] = [
    {
      label: f.group ? "Short-link clicks of the group" : "Short-link clicks",
      value: f.clicks,
      note: "Without bots, on the same days",
    },
    {
      label: "Fathom visits",
      value: f.visits,
      note: `${shareText(f.visits, f.clicks)} of clicks`,
    },
  ];
  if (f.event) {
    steps.push({
      label: f.event,
      value: f.conversions,
      note: `${shareText(f.conversions, f.visits)} of visits`,
    });
  }
  const max = Math.max(1, ...steps.map((s) => s.value));
  const problem =
    f.code && f.code !== "ok" && f.code !== "capped" ? FATHOM_CODE_TEXT[f.code] : null;
  return (
    <section class="card report-card" aria-labelledby="funnel-title">
      <div class="report-card-head">
        <h2 id="funnel-title">Fathom funnel</h2>
        {props.csv && f.campaign && days ? (
          <a class="button small" href={props.csv} download>
            Export CSV<span class="visually-hidden"> of the Fathom numbers</span>
          </a>
        ) : null}
      </div>
      {f.campaign ? (
        <p class="muted small">
          {matchText(f)}. {FATHOM_UPDATE_NOTE}
          {f.through ? ` Last day read: ${longDate(f.through)}.` : " Not read yet."}
        </p>
      ) : null}
      {!f.campaign ? (
        <p class="note">
          This link has no <code>utm_campaign</code>, so Fathom visits cannot be matched to it. Give
          it a campaign in Edit link: Fathom numbers start from the next daily read.
        </p>
      ) : !days ? (
        <p class="note">
          {f.through
            ? "Fathom has no stored numbers for these days. Fathom numbers start with the first daily read, go back up to 31 days before it, and end with the last day read."
            : "Fathom was not read for this domain yet. The checks run reads it each day at 06:47 UTC."}
        </p>
      ) : (
        <>
          <p class="small">
            {days} ({formatNumber(f.days)} {f.days === 1 ? "day" : "days"} with Fathom numbers)
          </p>
          <ol class="funnel">
            {steps.map((s) => (
              <li key={s.label}>
                <span class="breakdown-row">
                  <span class="breakdown-name">{s.label}</span>
                  <strong class="funnel-value">{formatNumber(s.value)}</strong>
                </span>
                <span class="breakdown-track" aria-hidden="true">
                  <span
                    class="breakdown-bar"
                    style={{
                      inlineSize: `${s.value > 0 ? Math.max(1, Math.round((s.value / max) * 100)) : 0}%`,
                    }}
                  />
                </span>
                <span class="muted small">{s.note}</span>
              </li>
            ))}
          </ol>
          {f.event ? null : (
            <p class="muted small">
              No conversion event is set for this domain. The owner sets it in Domains and API.
            </p>
          )}
        </>
      )}
      {problem ? <p class="note warn">Last Fathom read: {problem}</p> : null}
      {f.campaign ? (
        <p class="muted small">
          Estimated. Fathom numbers and clicks do not have to agree: a visitor can block Fathom, a
          bot click is not a visit, and other links or sites can use the same campaign.
        </p>
      ) : null}
      <p>
        <a href={FATHOM_DASHBOARD_URL} rel="noopener noreferrer">
          Open in Fathom
        </a>
      </p>
    </section>
  );
}
