import { useEffect, useRef, useState } from "preact/hooks";
import { dayOf, formatDay, parseDay } from "../../../shared/day";
import { apiFetch, apiReport, errorMessage } from "../api/client";
import { Sparkline, type Stat, StatCards, sparklineLabel } from "../components/charts";
import { CopyButton } from "../components/copy";
import { ConfirmDialog } from "../components/dialog";
import { PageHeading } from "../components/page";
import { TableWrap } from "../components/table";
import { type LinkItem, SOURCE_LABELS } from "../links";
import {
  changeText,
  type DomainStats,
  dateTime,
  formatNumber,
  longDate,
  type SeriesDay,
  type UsageNotes,
  UTC_NOTE,
} from "../reports";
import { useApp } from "../state";

const SEARCH_MIN = 2;

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return Boolean(
    el &&
      (el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        el.isContentEditable),
  );
}

type Sort = "newest" | "clicks";

/**
 * Links list (Main.dc.html within Phase 2): the totals cards of the active domain, the
 * owner's notes, search directly above the table, and for each link its all-time clicks
 * and a 14-day sparkline.
 */
export function Links() {
  const { me, active, domain, canEditLinks, toast } = useApp();
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [source, setSource] = useState("");
  const [sort, setSort] = useState<Sort>("newest");
  const [items, setItems] = useState<LinkItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // One counter for the first page and for "Show more links". A response is used only
  // when no newer request started after it, so a late page of another domain or
  // another search is never added to the list.
  const requestId = useRef(0);
  const [failed, setFailed] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<LinkItem | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const all = active === "all";
  const query = q.trim().length >= SEARCH_MIN ? q.trim() : "";

  const pathFor = (cursor?: string) => {
    const params = new URLSearchParams();
    if (!all) params.set("stats", "1");
    if (query) params.set("q", query);
    if (!all && tag.trim()) params.set("tag", tag.trim());
    if (!all && source) params.set("source", source);
    if (!all && sort !== "newest") params.set("sort", sort);
    if (cursor) params.set("cursor", cursor);
    if (all) return `/links?scope=all${params.size ? `&${params}` : ""}`;
    return `/domains/${active}/links${params.size ? `?${params}` : ""}`;
  };

  useEffect(() => {
    // A change of domain or filters makes every request before it stale, also a
    // "Show more links" request that is still on its way.
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setNext(null);
    setLoadingMore(false);
    const timer = setTimeout(
      async () => {
        setLoading(true);
        try {
          const res = await apiFetch<{ links: LinkItem[]; nextCursor: string | null }>(pathFor());
          if (!current()) return;
          setItems(res.links);
          setNext(res.nextCursor);
          setFailed(null);
        } catch (error) {
          if (current()) setFailed(errorMessage(error));
        } finally {
          if (current()) setLoading(false);
        }
      },
      query ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [active, query, tag, source, sort]);

  // "/" moves focus to the search box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target)) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const loadMore = async () => {
    if (!next || loadingMore) return;
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setLoadingMore(true);
    try {
      const res = await apiFetch<{ links: LinkItem[]; nextCursor: string | null }>(pathFor(next));
      if (!current()) return;
      setItems((list) => [...list, ...res.links]);
      setNext(res.nextCursor);
    } catch (error) {
      if (current()) setFailed(errorMessage(error));
    } finally {
      if (current()) setLoadingMore(false);
    }
  };

  const confirmDelete = async () => {
    const link = toDelete;
    setToDelete(null);
    if (!link || all) return;
    try {
      await apiFetch(`/domains/${active}/links/${link.id}`, { method: "DELETE" });
      setItems((list) => list.filter((l) => l.id !== link.id));
      toast(`Deleted /${link.slug}. Its slug stays taken.`);
    } catch (error) {
      toast(errorMessage(error));
    }
  };

  const subtitle = all
    ? "All domains · read only"
    : `${domain?.hostname ?? ""}${domain?.role === "viewer" ? " · viewer, read only" : ""}`;

  return (
    <section class="stack" aria-labelledby="page-title">
      <div class="page-header">
        <div class="stack-sm">
          <PageHeading title="Links" />
          <span class="muted small">{subtitle}</span>
        </div>
        {canEditLinks ? (
          <a class="button primary" href="/admin/links/new">
            New link
          </a>
        ) : null}
      </div>

      {active === "all" && me.domains.length === 0 ? (
        <p class="note">
          You have no domains yet. Ask the owner of this CLCK to give you a role on a domain.
        </p>
      ) : active === "all" ? (
        <p class="note">
          This view shows links of {me.user.role === "owner" ? "every domain" : "your domains"}. It
          is read only. Choose a domain to change links and to see clicks.
        </p>
      ) : (
        <Overview domainId={active} />
      )}

      <search>
        <form class="cluster" onSubmit={(e) => e.preventDefault()}>
          <div class="field grow-3">
            <label for="search">Search links</label>
            <input
              ref={searchRef}
              id="search"
              class="input"
              type="search"
              enterkeyhint="search"
              autocomplete="off"
              value={q}
              onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
              aria-describedby="search-hint"
            />
            <span id="search-hint" class="hint">
              Slug, destination, title, campaign, or note. Type at least {SEARCH_MIN} characters.
              Press / to search.
            </span>
          </div>
          {all ? null : (
            <>
              <div class="field grow-1">
                <label for="tag-filter">Tag</label>
                <input
                  id="tag-filter"
                  class="input"
                  type="text"
                  autocomplete="off"
                  value={tag}
                  onInput={(e) => setTag((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="field grow-1">
                <label for="sort">Sort</label>
                <select
                  id="sort"
                  class="select"
                  value={sort}
                  onChange={(e) => setSort((e.currentTarget as HTMLSelectElement).value as Sort)}
                >
                  <option value="newest">Newest</option>
                  <option value="clicks">Clicks, all time</option>
                </select>
              </div>
              <div class="field grow-1">
                <label for="source-filter">Source</label>
                <select
                  id="source-filter"
                  class="select"
                  value={source}
                  onChange={(e) => setSource((e.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="">All sources</option>
                  {Object.entries(SOURCE_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </form>
      </search>

      {failed ? (
        <p class="error-text" role="alert">
          {failed}
        </p>
      ) : null}

      {!loading && items.length === 0 && !failed ? (
        <div class="card stack">
          <p>{query || tag || source ? "No links match." : "No links yet."}</p>
          {canEditLinks && !query ? (
            <p>
              <a href="/admin/links/new">Make your first link</a>
            </p>
          ) : null}
        </div>
      ) : null}

      {items.length > 0 ? (
        <TableWrap label="Links">
          <table class={all ? undefined : "links-table"}>
            <caption class="visually-hidden">Links</caption>
            <thead>
              <tr>
                <th scope="col">Short link</th>
                <th scope="col">Destination</th>
                <th scope="col">Tags</th>
                {all ? null : (
                  <>
                    <th scope="col">Last 14 days</th>
                    <th scope="col" class="num">
                      Clicks, all time
                    </th>
                  </>
                )}
                <th scope="col">{all ? "Domain" : "Actions"}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((link) => (
                <tr key={`${link.domain ?? ""}${link.id}`}>
                  <td>
                    <div class="stack-sm">
                      {all ? (
                        <a
                          class="slug"
                          href={link.short_url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          /{link.slug}
                        </a>
                      ) : (
                        // The report of the link (LinkDetail.dc.html), as in Main.dc.html.
                        <a class="slug" href={`/admin/links/${link.id}/stats`}>
                          /{link.slug}
                        </a>
                      )}
                      <CopyButton text={link.short_url} label="Copy" small />
                    </div>
                  </td>
                  <td>
                    {link.title ? <strong class="truncate">{link.title}</strong> : null}
                    <span class="truncate muted" title={link.destination}>
                      {link.destination}
                    </span>
                  </td>
                  <td>
                    {link.tags.length > 0 ? (
                      <ul class="tags">
                        {link.tags.map((t) => (
                          <li key={t} class="badge">
                            {t}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                  {all ? null : <ClickCells link={link} />}
                  <td>
                    {all ? (
                      link.domain
                    ) : canEditLinks ? (
                      <div class="cluster">
                        <a class="button small" href={`/admin/links/${link.id}`}>
                          Edit<span class="visually-hidden"> /{link.slug}</span>
                        </a>
                        <button
                          type="button"
                          class="button small danger"
                          onClick={() => setToDelete(link)}
                        >
                          Delete<span class="visually-hidden"> /{link.slug}</span>
                        </button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : null}

      {next ? (
        <button
          type="button"
          class="button"
          onClick={loadMore}
          aria-disabled={loadingMore ? "true" : undefined}
        >
          {loadingMore ? "Loading more links…" : "Show more links"}
        </button>
      ) : null}

      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete /${toDelete?.slug ?? ""}?`}
        confirmLabel="Delete link"
        danger
        onConfirm={confirmDelete}
        onClose={() => setToDelete(null)}
      >
        <p>The short link stops working. Its slug stays taken and cannot be used again.</p>
      </ConfirmDialog>
    </section>
  );
}

/** The two click cells of a row: the 14-day sparkline and the all-time clicks. */
function ClickCells(props: { link: LinkItem }) {
  const stats = props.link.stats;
  const days = stats?.last_14_days ?? new Array<number>(14).fill(0);
  return (
    <>
      <td>
        <Sparkline values={days} label={sparklineLabel(days)} />
      </td>
      <td class="num">
        <strong>{formatNumber(stats?.all_time ?? 0)}</strong>
      </td>
    </>
  );
}

/**
 * The totals of the active domain for the last 30 days, and the notes for the owner. The
 * report is kept in memory for 60 seconds (apiReport). While another domain loads, the old
 * numbers stay, marked as busy, so the page does not jump.
 */
function Overview(props: { domainId: number }) {
  const [data, setData] = useState<{ domainId: number; report: DomainStats } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setFailed(null);
    apiReport<DomainStats>(`/domains/${props.domainId}/stats`)
      .then((report) => {
        if (live) setData({ domainId: props.domainId, report });
      })
      .catch((error) => {
        if (live) setFailed(errorMessage(error));
      });
    return () => {
      live = false;
    };
  }, [props.domainId]);

  if (failed) {
    return (
      <p class="error-text" role="alert">
        The totals did not load. {failed}
      </p>
    );
  }
  if (!data) return <p class="muted">Loading totals…</p>;
  const r = data.report;
  const busy = data.domainId !== props.domainId;
  const period = `${r.days} days`;
  const stats: Stat[] = [
    {
      label: `Clicks, ${period}`,
      value: formatNumber(r.totals.clicks),
      sub: changeText(r.totals.clicks, r.previous.totals.clicks, period),
    },
    {
      label: "Unique visitors",
      value: formatNumber(r.totals.estimated_uniques ?? 0),
      sub: "Estimated. IP addresses are never stored.",
    },
    {
      label: "Bot clicks filtered",
      value: formatNumber(r.totals.bots),
      sub: "Not counted in the clicks",
    },
  ];
  if (r.totals.imported > 0) {
    stats.push({
      label: `Imported clicks, ${period}`,
      value: formatNumber(r.totals.imported),
      sub: "From the YOURLS import",
    });
  }
  return (
    <>
      {r.usage && !busy ? <OwnerNotes usage={r.usage} today={r.today} series={r.series} /> : null}
      <div class="stack-sm">
        <StatCards stats={stats} label={`Totals of the last ${period}`} busy={busy} />
        <p class="muted small">
          {UTC_NOTE} Bot clicks are not counted. Your own clicks are not counted while you are
          signed in, but only on the primary domain. IP addresses are never stored.
        </p>
      </div>
    </>
  );
}

const JOB_LATE_MS = 36 * 60 * 60 * 1000;

/**
 * Why the daily job needs the owner's attention (Task 4, Task 7), or an empty list:
 * - the last good run is more than 36 hours ago,
 * - a domain is more than one day behind (`lag_days` > 1),
 * - a step of the last run has a code that is not `ok`,
 * - the job never ran, but there are clicks of a day before yesterday, which the job
 *   should have rolled up. (A new install with no clicks gets no warning.)
 */
export function jobProblems(
  usage: UsageNotes,
  now: number,
  today: string,
  series: SeriesDay[],
): string[] {
  const status = usage.cron_status;
  if (!status) {
    const todayDay = parseDay(today) ?? dayOf(now);
    const before = formatDay(todayDay - 1);
    const old = series.some((d) => d.date < before && d.clicks + d.bots > 0);
    return old ? ["It has not run yet. It runs each day at 06:17 UTC."] : [];
  }
  const out: string[] = [];
  const lastOk = status.last_ok_at ? Date.parse(status.last_ok_at) : null;
  const started = status.started_at ? Date.parse(status.started_at) : null;
  if (lastOk !== null) {
    if (now - lastOk > JOB_LATE_MS) {
      out.push(
        `Its last run in which every step ended well was ${dateTime(status.last_ok_at ?? "")}.`,
      );
    }
  } else if (started === null || now - started > JOB_LATE_MS) {
    out.push("No run has ended well yet.");
  }
  if (status.lag_days !== null && status.lag_days > 1) {
    out.push(`It is ${formatNumber(status.lag_days)} days behind with the daily totals.`);
  }
  const failed = Object.entries(status.steps).filter(([, code]) => code !== "ok");
  if (failed.length > 0) {
    const when = status.ended_at ? ` (${dateTime(status.ended_at)})` : "";
    const list = failed.map(([step, code]) => `${step}: ${code}`).join(", ");
    out.push(`In its last run${when}, these steps did not end with ok: ${list}.`);
  }
  return out;
}

/** The notes for the owner: clicks stopped today, the storage warning, and the daily job. */
function OwnerNotes(props: { usage: UsageNotes; today: string; series: SeriesDay[] }) {
  const { usage } = props;
  const job = jobProblems(usage, Date.now(), props.today, props.series);
  const storage = usage.storage_warning;
  if (!usage.clicks_stopped && !storage && job.length === 0) return null;
  return (
    <div class="stack-sm">
      {usage.clicks_stopped ? (
        <div class="note warn stack-sm">
          <p>
            <strong>Clicks are not recorded today.</strong> The click limit (
            <code>MAX_CLICKS_PER_DAY</code>) or the write budget (<code>D1_WRITE_BUDGET</code>) was
            reached. Redirects still work. Clicks are recorded again from 00:00 UTC.
          </p>
          <p>If this happens often, see "Plan limits" in docs/setup.md.</p>
        </div>
      ) : null}
      {storage ? (
        <div class="note warn stack-sm">
          <p>
            <strong>
              The database is {formatNumber(Math.round(storage.size_bytes / 1_000_000))} MB. The
              storage guard is {formatNumber(storage.guard_mb)} MB.
            </strong>{" "}
            Since {longDate(storage.at.slice(0, 10))}, the daily job deletes the oldest raw clicks
            that are already in the daily totals, and then the oldest breakdown rows. Link and
            domain totals are kept.
          </p>
          <p>
            Lower <code>RAW_CLICK_RETENTION_DAYS</code>, or use the Workers Paid plan. See "Plan
            limits" in docs/setup.md.
          </p>
        </div>
      ) : null}
      {job.length > 0 ? (
        <div class="note warn stack-sm">
          <p>
            <strong>The daily job needs your attention.</strong>
          </p>
          <ul class="note-list">
            {job.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <p>
            Reports still include the clicks of days that are not rolled up. See "The daily job" in
            docs/setup.md for what each code means and what to do.
          </p>
        </div>
      ) : null}
    </div>
  );
}
