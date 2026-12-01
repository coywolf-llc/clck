import { useEffect, useRef, useState } from "preact/hooks";
import { apiFetch, errorMessage } from "../api/client";
import { CopyButton } from "../components/copy";
import { ConfirmDialog } from "../components/dialog";
import { PageHeading } from "../components/page";
import { type LinkItem, SOURCE_LABELS } from "../links";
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

/** Links list (Main.dc.html, Phase 1 parts): search directly above the table. */
export function Links() {
  const { active, domain, canEditLinks, toast } = useApp();
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [source, setSource] = useState("");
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
    if (query) params.set("q", query);
    if (!all && tag.trim()) params.set("tag", tag.trim());
    if (!all && source) params.set("source", source);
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
  }, [active, query, tag, source]);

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

  const subtitle = all ? "All domains · read only" : (domain?.hostname ?? "");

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

      {all ? (
        <p class="note">
          This view shows links of every domain. It is read only. Choose a domain to change links.
        </p>
      ) : null}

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
        <div class="table-wrap">
          <table>
            <caption class="visually-hidden">Links</caption>
            <thead>
              <tr>
                <th scope="col">Short link</th>
                <th scope="col">Destination</th>
                <th scope="col">Tags</th>
                <th scope="col">{all ? "Domain" : "Actions"}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((link) => (
                <tr key={`${link.domain ?? ""}${link.id}`}>
                  <td>
                    <div class="stack-sm">
                      <a
                        class="slug"
                        href={link.short_url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        /{link.slug}
                      </a>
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
        </div>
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
