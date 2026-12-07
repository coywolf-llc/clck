import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { toCsv } from "../../../shared/csv";
import { dayOf, formatDay, parseDay } from "../../../shared/day";
import { checkDestination } from "../../../shared/link-rules";
import { SLUG_PROBLEM_TEXT, slugProblem } from "../../../shared/slug";
import {
  ApiError,
  apiFetch,
  apiReport,
  cacheGenerationNow,
  errorMessage,
  forgetList,
  peekList,
  rememberList,
} from "../api/client";
import {
  type BulkTagAnswer,
  type BulkTagChange,
  BulkTagDialog,
  bulkTagToast,
  retagged,
} from "../components/bulk-tags";
import { Sparkline, type Stat, StatCards, sparklineLabel } from "../components/charts";
import { CopyButton, copyWhenReady, downloadText } from "../components/copy";
import { GoogleAdvisory } from "../components/destination-check";
import { ConfirmDialog, TypedConfirmDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { QrDialog, type QrTarget } from "../components/qr";
import { reportQuery } from "../components/report-doc";
import { TableWrap } from "../components/table";
import { focusSoon, focusSoonIfLost } from "../focus";
import {
  CHECKS_RUN_TIME,
  type ChecksOn,
  checkNotes,
  checksOn,
  type LinkItem,
  type MadeLinks,
  makeLinksMessage,
  ruleNotes,
  SOURCE_LABELS,
} from "../links";
import { LIST_HASH_DEFAULTS, listHash, readListHash } from "../list-hash";
import {
  type CheckCode,
  type CheckStepName,
  changeText,
  type DomainStats,
  dateTime,
  FATHOM_CODE_TEXT,
  FATHOM_UPDATE_NOTE,
  formatNumber,
  longDate,
  type SeriesDay,
  shareText,
  type UsageNotes,
  UTC_NOTE,
} from "../reports";
import { singleKeyShortcutsOn } from "../shortcuts";
import { type DomainInfo, useApp } from "../state";
import { loadTemplates, type TemplateItem } from "../templates";

const SEARCH_MIN = 2;

/** The most links of one bulk delete, channel links counted (the server's limit too). */
const BULK_DELETE_MAX = 100;

/** The most links of one bulk tag change (the server's limit too). */
const BULK_TAGS_LINKS_MAX = 100;

/** How long the list waits after a key in the search box or the tag field. */
const TYPING_DELAY_MS = 150;

/** The answer of the links list. */
interface ListAnswer {
  links: LinkItem[];
  nextCursor: string | null;
  broken?: number;
  flagged?: number;
  flagged_valid?: number;
}

/** ASCII letters in lowercase: SQLite's `LIKE` ignores the case of ASCII letters only. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Which rows on screen can stay while the list reads again: the same tests as the server's
 * search and filters (`filterWhere()` in src/db/links.ts) on the values that a row has. A
 * row that the server would not return goes at once; the rows that the page did not have
 * come with the answer.
 */
export function previewFilter(f: {
  query: string;
  /** "All domains": the server searches the slug, the destination, and the title only. */
  allDomains?: boolean;
  tag?: string;
  source?: string;
  state?: string;
  /** How the list shows channel links. A search always shows them. */
  channels?: "fold" | "only" | "all";
  dest?: "" | "broken" | "flagged";
}): (link: LinkItem) => boolean {
  const q = asciiLower(f.query);
  const tag = f.tag?.trim().toLowerCase() ?? "";
  const channels = q ? "all" : (f.channels ?? "all");
  const now = Date.now();
  return (link) => {
    if (q) {
      const values = f.allDomains
        ? [link.slug, link.destination, link.title]
        : [link.slug, link.destination, link.title, link.utm.campaign, link.utm.source, link.note];
      if (!values.some((v) => v !== null && asciiLower(v).includes(q))) return false;
    }
    const isChannel = (link.channel ?? null) !== null;
    if (channels === "fold" && isChannel) return false;
    if (channels === "only" && !isChannel) return false;
    if (f.dest === "broken" && link.health?.status !== "broken") return false;
    if (f.dest === "flagged" && link.safety?.status !== "flagged") return false;
    if (tag && !link.tags.includes(tag)) return false;
    if (f.source && link.source !== f.source) return false;
    const expired = link.expires_at !== null && Date.parse(link.expires_at) <= now;
    const used = link.max_clicks !== null && link.counted_clicks >= link.max_clicks;
    if (f.state === "expired" && !expired) return false;
    if (f.state === "limit_reached" && !used) return false;
    if (f.state === "active" && (expired || used)) return false;
    return true;
  };
}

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

/** How the list shows channel links (Q92): under their main link, only them, or every link. */
type ChannelsMode = "fold" | "only" | "all";

/** The `state` filter (Phase 4): every link, or the links that redirect, expired, or used up. */
type StateFilter = "" | "active" | "expired" | "limit_reached";

/** The destination filters of Main.dc.html: broken destinations, or flagged by Safe Browsing. */
type DestinationFilter = "" | "broken" | "flagged";

/** The counts of the destination filters, from the list answer (index reads, Phase 4). */
interface FilterCounts {
  broken: number;
  flagged: number;
  /** The flagged links whose flag Google's answer still covers. */
  flaggedValid: number;
}

/** A moment after a focus move, so the status text is not lost under the new focus. */
const ANNOUNCE_AFTER_FOCUS_MS = 300;

/** What a read of the list gave, for the status line: "No links match." or "12 links shown." */
function listOutcome(shown: number, more: boolean, filtered: boolean): string {
  if (shown === 0) return filtered ? "No links match." : "No links yet.";
  return `${formatNumber(shown)} ${shown === 1 ? "link" : "links"} shown.${
    more ? " More links are available." : ""
  }`;
}

/** "4 channel links". */
function channelLinksText(n: number): string {
  return `${n} channel ${n === 1 ? "link" : "links"}`;
}

/** "3 broken destinations". */
function brokenText(n: number): string {
  return `${formatNumber(n)} broken ${n === 1 ? "destination" : "destinations"}`;
}

/**
 * Links list (Main.dc.html within Phase 2): the totals cards of the active domain, the
 * owner's notes, search directly above the table, and for each link its all-time clicks
 * and a 14-day sparkline.
 */
export function Links() {
  const { me, active, domain, canEditLinks, toast, handoff, setHandoff } = useApp();
  // The search and the filters start from the fragment of the address (list-hash.ts), so Back
  // from a link and a reload show the same list.
  const [initial] = useState(() =>
    readListHash(globalThis.location?.hash ?? "", Object.keys(SOURCE_LABELS)),
  );
  const [q, setQ] = useState(initial.q);
  const [tag, setTag] = useState(initial.tag);
  const [source, setSource] = useState(initial.source);
  const [sort, setSort] = useState<Sort>(initial.sort);
  const [channelsMode, setChannelsMode] = useState<ChannelsMode>(initial.channels);
  const [state, setState] = useState<StateFilter>(initial.state);
  const [dest, setDest] = useState<DestinationFilter>(initial.dest);
  const [counts, setCounts] = useState<FilterCounts>({ broken: 0, flagged: 0, flaggedValid: 0 });
  // Goes up when a link is made here, so the list reads again.
  const [version, setVersion] = useState(0);
  const [items, setItems] = useState<LinkItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // One counter for the first page and for "Show more links". A response is used only
  // when no newer request started after it, so a late page of another domain or
  // another search is never added to the list.
  const requestId = useRef(0);
  const [failed, setFailed] = useState<string | null>(null);
  // What the last read gave, for the status line ("12 links shown"). Empty while a read is
  // on its way, so the same text is heard again after the next read.
  const [outcome, setOutcome] = useState<string | null>(null);
  const outcomeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(outcomeTimer.current), []);
  const [toDelete, setToDelete] = useState<LinkItem | null>(null);
  // "Ask before links are deleted" of the Account screen, for the user's account. Off: a delete
  // of one link and a bulk delete run at once, with no dialog. Missing (an older Worker) asks.
  const askFirst = me.confirmDelete !== false;
  // The links whose delete is on its way, so a second click sends no second request. The ref
  // is the guard (it changes at once), and the state marks the buttons.
  const deletingRef = useRef(new Set<number>());
  const [deleting, setDeleting] = useState<ReadonlySet<number>>(() => new Set());
  const bulkDeletingRef = useRef(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // The link whose QR code the dialog shows (Main.dc.html).
  const [qrFor, setQrFor] = useState<QrTarget | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Single-key shortcuts ("/") can be turned off on the Account screen, for this browser.
  const [shortcutsOn] = useState(singleKeyShortcutsOn);
  // The filters and the sort are behind "Filters", so the list starts with the search box.
  const [filtersOpen, setFiltersOpen] = useState(
    initial.tag !== LIST_HASH_DEFAULTS.tag ||
      initial.source !== LIST_HASH_DEFAULTS.source ||
      initial.sort !== LIST_HASH_DEFAULTS.sort ||
      initial.channels !== LIST_HASH_DEFAULTS.channels ||
      initial.state !== LIST_HASH_DEFAULTS.state,
  );
  // The rows chosen with their check boxes (bulk select), by link ID. Always rows on screen.
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  // The link of the last check box clicked, for Shift-click ranges (an ID, so a new read of the
  // same rows keeps it).
  const anchor = useRef<number | null>(null);
  const headerCheck = useRef<HTMLInputElement>(null);
  const [bulkDelete, setBulkDelete] = useState(false);
  const [bulkTags, setBulkTags] = useState(false);
  const all = active === "all";
  const query = q.trim().length >= SEARCH_MIN ? q.trim() : "";
  // How many of the filters (and the sort) are not at their default.
  const changedFilters =
    (tag.trim() ? 1 : 0) +
    (source ? 1 : 0) +
    (sort !== "newest" ? 1 : 0) +
    (channelsMode !== "fold" ? 1 : 0) +
    (state ? 1 : 0);
  const filtersButton = useRef<HTMLButtonElement>(null);
  const clearFilters = () => {
    setTag("");
    setSource("");
    setSort("newest");
    setChannelsMode("fold");
    setState("");
    // "Clear filters" goes away with the changed filters: the focus goes to "Filters".
    filtersButton.current?.focus();
  };

  const pathFor = (cursor?: string) => {
    const params = new URLSearchParams();
    if (!all) params.set("stats", "1");
    if (query) params.set("q", query);
    if (!all && tag.trim()) params.set("tag", tag.trim());
    if (!all && source) params.set("source", source);
    if (!all && sort !== "newest") params.set("sort", sort);
    if (!all && channelsMode !== "fold") params.set("channels", channelsMode);
    if (!all && state) params.set("state", state);
    if (!all && dest === "broken") params.set("health", "broken");
    if (!all && dest === "flagged") params.set("safety", "flagged");
    if (cursor) params.set("cursor", cursor);
    if (all) return `/links?scope=all${params.size ? `&${params}` : ""}`;
    return `/domains/${active}/links${params.size ? `?${params}` : ""}`;
  };

  // What changed since the last read: typing in the search box or the tag field waits a
  // moment, so that each key does not send a request. Every other change reads at once.
  const lastTyped = useRef({ query, tag });

  useEffect(() => {
    // A change of domain or filters makes every request before it stale, also a
    // "Show more links" request that is still on its way (its answer is not used). The
    // request of the effect before is cancelled.
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    const path = pathFor();
    const typed = lastTyped.current.query !== query || lastTyped.current.tag !== tag;
    lastTyped.current = { query, tag };
    setLoadingMore(false);
    const show = (res: ListAnswer) => {
      setItems(res.links);
      setNext(res.nextCursor);
      setCounts({
        broken: res.broken ?? 0,
        flagged: res.flagged ?? 0,
        flaggedValid: res.flagged_valid ?? 0,
      });
    };
    // At once: the last answer of the same list, or else the rows on screen that match the
    // new search and filters. The answer of the server takes their place when it comes.
    const cached = peekList<ListAnswer>(path);
    if (cached) {
      show(cached);
    } else {
      const local = previewFilter(
        all
          ? { query, allDomains: true }
          : { query, tag, source, state, channels: channelsMode, dest },
      );
      setItems((list) => list.filter(local));
      setNext(null);
    }
    setLoading(true);
    clearTimeout(outcomeTimer.current);
    setOutcome(null);
    const controller = new AbortController();
    const timer = setTimeout(
      async () => {
        const generation = cacheGenerationNow();
        try {
          const res = await apiFetch<ListAnswer>(path, { signal: controller.signal });
          if (!current()) return;
          rememberList(path, res, generation);
          show(res);
          setFailed(null);
          // One time for each read, after the wait for typing: never for each key.
          setOutcome(
            listOutcome(
              res.links.length,
              res.nextCursor !== null,
              Boolean(query || tag.trim() || source || state || dest),
            ),
          );
        } catch (error) {
          if (controller.signal.aborted) return;
          // A failed read (for example a role that was removed) is not shown from memory again.
          forgetList(path);
          if (current()) setFailed(errorMessage(error));
        } finally {
          if (current()) setLoading(false);
        }
      },
      typed ? TYPING_DELAY_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, query, tag, source, sort, channelsMode, state, dest, version]);

  // The search and the filters in the fragment of the address. `replaceState`: a filter is
  // not a page of the history, and the router does not see it. Also after a route change to
  // this page (the "Links" link of the sidebar drops the fragment), so it stays in step.
  const { url } = useLocation();
  useEffect(() => {
    const hash = listHash({ q, tag, source, sort, channels: channelsMode, state, dest });
    const loc = globalThis.location;
    if (!loc || hash === loc.hash || (hash === "" && loc.hash === "")) return;
    history.replaceState(history.state, "", `${loc.pathname}${loc.search}${hash}`);
  }, [q, tag, source, sort, channelsMode, state, dest, url]);

  // The selection keeps only rows on screen: a search or a filter drops the rows it hides.
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const shown = new Set(items.map((l) => l.id));
      const kept = new Set([...prev].filter((id) => shown.has(id)));
      return kept.size === prev.size ? prev : kept;
    });
  }, [items]);
  // Another domain: nothing stays chosen.
  useEffect(() => {
    setSelected(new Set());
  }, [active]);

  // "Search links for …" in the command palette: the search comes in memory, and the focus
  // goes to the search box.
  useEffect(() => {
    if (handoff?.kind !== "search") return;
    setQ(handoff.value);
    setHandoff(null);
    searchRef.current?.focus();
  }, [handoff]);

  // "/" moves focus to the search box. The Account screen turns single-key shortcuts off.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      // Read for each key, so a change on the Account screen needs no reload.
      if (singleKeyShortcutsOn()) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const loadMore = async () => {
    // While the first page reads again (a list from memory), its cursor may be stale, and a
    // second request would make the answer of the first one unused.
    if (!next || loadingMore || loading) return;
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setLoadingMore(true);
    // As for the first page: the status text goes away before the request. Two pages in a
    // row can have the same text ("50 more links shown. More links are available."), and a
    // screen reader says a live region only when its text changes.
    clearTimeout(outcomeTimer.current);
    setOutcome(null);
    try {
      const res = await apiFetch<{ links: LinkItem[]; nextCursor: string | null }>(pathFor(next));
      if (!current()) return;
      setItems((list) => [...list, ...res.links]);
      setNext(res.nextCursor);
      const n = res.links.length;
      const text = `${formatNumber(n)} more ${n === 1 ? "link" : "links"} shown.${
        res.nextCursor ? " More links are available." : ""
      }`;
      clearTimeout(outcomeTimer.current);
      if (res.nextCursor) {
        setOutcome(text);
      } else {
        // The last page: the button goes away, so the focus goes to the first new row (its
        // slug link), or to the list. The status text comes a moment later, so the new
        // focus is not read over it.
        const first = res.links[0];
        focusSoon(...(first ? [`link-slug-${first.id}`] : []), "links-list", "page-title");
        setOutcome(null);
        outcomeTimer.current = setTimeout(() => {
          if (current()) setOutcome(text);
        }, ANNOUNCE_AFTER_FOCUS_MS);
      }
    } catch (error) {
      if (current()) setFailed(errorMessage(error));
    } finally {
      if (current()) setLoadingMore(false);
    }
  };

  const deleteLink = async (link: LinkItem) => {
    if (all || deletingRef.current.has(link.id)) return;
    const markDeleting = (on: boolean) => {
      if (on) deletingRef.current.add(link.id);
      else deletingRef.current.delete(link.id);
      setDeleting(new Set(deletingRef.current));
    };
    markDeleting(true);
    // Deleting a main link deletes its channel links too, in one batch (Q98).
    const channelLinks = link.channel ? 0 : (link.channel_links ?? 0);
    const inGroup = (l: LinkItem) =>
      channelLinks > 0 && l.group_id === link.group_id && Boolean(l.channel);
    try {
      await apiFetch(`/domains/${active}/links/${link.id}`, { method: "DELETE" });
      setItems((list) => list.filter((l) => l.id !== link.id && !inGroup(l)));
      // The row and its button are gone. A person who moved on while the delete was on its
      // way (another row, the search box) keeps the focus.
      focusSoonIfLost("links-list", "page-title");
      toast(
        channelLinks > 0
          ? `Deleted /${link.slug} and its ${channelLinksText(channelLinks)}. Their slugs stay taken.`
          : `Deleted /${link.slug}. Its slug stays taken.`,
      );
    } catch (error) {
      toast(errorMessage(error), "error");
    } finally {
      markDeleting(false);
    }
  };

  const confirmDelete = async () => {
    const link = toDelete;
    setToDelete(null);
    if (link) await deleteLink(link);
  };

  // The "Delete" of a row: the dialog first, unless the user turned it off.
  const askDelete = (link: LinkItem) => {
    if (askFirst) setToDelete(link);
    else void deleteLink(link);
  };

  // Bulk select (Main.dc.html): the chosen rows, in the order of the list.
  const chosen = items.filter((l) => selected.has(l.id));
  const allShown = items.length > 0 && chosen.length === items.length;
  const someShown = chosen.length > 0 && !allShown;
  useEffect(() => {
    if (headerCheck.current) headerCheck.current.indeterminate = someShown;
  });
  // What "Delete" deletes: a channel link whose main link is chosen too goes with its main
  // link, and a main link takes its channel links (as the server counts them).
  const chosenGroups = new Set(
    chosen.filter((l) => !l.channel && l.group_id !== null).map((l) => l.group_id),
  );
  const deleteRoots = chosen.filter((l) => !l.channel || !chosenGroups.has(l.group_id));
  const deleteChannels = deleteRoots.reduce(
    (n, l) => n + (l.channel ? 0 : (l.channel_links ?? 0)),
    0,
  );
  const deleteTotal = deleteRoots.length + deleteChannels;
  const canBulkDelete = canEditLinks && !all;
  const tagsOver = chosen.length > BULK_TAGS_LINKS_MAX;

  const toggleRow = (index: number, checked: boolean, range: boolean) => {
    const at = anchor.current === null ? -1 : items.findIndex((l) => l.id === anchor.current);
    const from = range && at >= 0 ? Math.min(at, index) : index;
    const to = range && at >= 0 ? Math.max(at, index) : index;
    setSelected((prev) => {
      const out = new Set(prev);
      for (const link of items.slice(from, to + 1)) {
        if (checked) out.add(link.id);
        else out.delete(link.id);
      }
      return out;
    });
    anchor.current = items[index]?.id ?? null;
  };
  const clearSelection = () => {
    setSelected(new Set());
    anchor.current = null;
  };

  // Escape clears the selection while the focus is in the table or the bulk bar.
  const hasSelection = selected.size > 0;
  useEffect(() => {
    if (!hasSelection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const at = document.activeElement;
      if (at?.closest("#links-list, #bulk-bar")) {
        // This key press is used: it does not also close an error message (app.tsx).
        e.preventDefault();
        setSelected(new Set());
        anchor.current = null;
        // The bar goes away with the control that had the focus: the focus goes to the list,
        // as with "Clear selection".
        if (at.closest("#bulk-bar")) focusSoon("links-list", "page-title");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasSelection]);

  const copyChosen = async () => {
    const n = chosen.length;
    try {
      await navigator.clipboard.writeText(chosen.map((l) => l.short_url).join("\n"));
      toast(`Copied ${formatNumber(n)} short ${n === 1 ? "link" : "links"}.`);
    } catch {
      toast("Copying did not work.", "error");
    }
  };

  const exportChosen = () => {
    const header = ["short_url", "slug", "destination", "title", "tags"];
    header.push(all ? "domain" : "clicks_all_time", "created_at");
    const rows = chosen.map((l) => [
      l.short_url,
      l.slug,
      l.destination,
      l.title,
      l.tags.join(" "),
      all ? (l.domain ?? "") : (l.stats?.all_time ?? null),
      l.created_at,
    ]);
    const day = new Date().toISOString().slice(0, 10);
    const host = all ? "all-domains" : (domain?.hostname ?? "links");
    downloadText(`clck-links-${host}-${day}.csv`, toCsv(header, rows), "text/csv;charset=utf-8");
    toast(`Exported ${formatNumber(chosen.length)} ${chosen.length === 1 ? "link" : "links"}.`);
  };

  const confirmBulkDelete = async () => {
    setBulkDelete(false);
    if (!canBulkDelete || deleteRoots.length === 0 || bulkDeletingRef.current) return;
    bulkDeletingRef.current = true;
    setBulkDeleting(true);
    try {
      const res = await apiFetch<{ deleted: { id: number }[]; missing: number[] }>(
        `/domains/${active}/links/delete`,
        { body: { ids: deleteRoots.map((l) => l.id), confirm: deleteTotal } },
      );
      const gone = new Set(res.deleted.map((l) => l.id));
      for (const id of res.missing) gone.add(id);
      setItems((list) => list.filter((l) => !gone.has(l.id)));
      clearSelection();
      // The list and the counts of the filter buttons read again.
      setVersion((v) => v + 1);
      focusSoonIfLost("links-list", "page-title");
      const d = res.deleted.length;
      const m = res.missing.length;
      toast(
        `Deleted ${formatNumber(d)} ${d === 1 ? "link" : "links"}. Their slugs stay taken.${
          m > 0 ? ` ${formatNumber(m)} ${m === 1 ? "was" : "were"} already deleted.` : ""
        }`,
      );
    } catch (error) {
      toast(errorMessage(error), "error");
      // The list on screen was old: read it again, with the channel links of each main link.
      if (error instanceof ApiError && error.code === "confirm_mismatch") setVersion((v) => v + 1);
    } finally {
      bulkDeletingRef.current = false;
      setBulkDeleting(false);
    }
  };

  // "Edit tags": the rows show their new tags at once, with no new read, so the rows of "Show
  // more links" and the selection stay. Only the tags change, and the tag filter is the only
  // one that reads them: a changed row without the filtered tag leaves the list, and a deleted
  // link goes. If no chosen row is left, the focus goes to the list.
  const doneBulkTags = (answer: BulkTagAnswer, change: BulkTagChange) => {
    setBulkTags(false);
    const changed = new Set(answer.changed);
    const gone = new Set(answer.missing);
    const matches = previewFilter({ query: "", tag });
    const after = (l: LinkItem): LinkItem | null => {
      if (gone.has(l.id)) return null;
      if (!changed.has(l.id)) return l;
      const next = { ...l, tags: retagged(l.tags, change) };
      return matches(next) ? next : null;
    };
    setItems((list) => list.flatMap((l) => after(l) ?? []));
    if (!chosen.some((l) => after(l) !== null)) focusSoon("links-list", "page-title");
    toast(bulkTagToast(answer, change));
  };
  // The tags on screen, for the suggestions of "Add tags".
  const knownTags = [...new Set(items.flatMap((l) => l.tags))].sort();

  // The bulk bar floats at the bottom of the window, so the table does not move when the
  // first row is chosen. The page and the toasts make room for it (components.css): for its
  // real height, since it wraps to more lines on a narrow window.
  const bulkOn = chosen.length > 0;
  // The status line shows "Searching…" only while the list is empty.
  const statusBusy = loading && items.length === 0 && !failed;
  useEffect(() => {
    const root = globalThis.document?.documentElement;
    if (!root || !bulkOn) return;
    root.dataset.bulkBar = "";
    const bar = root.ownerDocument.getElementById("bulk-bar");
    const observer =
      bar && typeof ResizeObserver === "function"
        ? new ResizeObserver(([entry]) => {
            const size = entry?.borderBoxSize?.[0]?.blockSize ?? bar.offsetHeight;
            root.style.setProperty("--bulk-bar-size", `${Math.ceil(size)}px`);
          })
        : null;
    if (bar) observer?.observe(bar);
    return () => {
      observer?.disconnect();
      root.style.removeProperty("--bulk-bar-size");
      delete root.dataset.bulkBar;
    };
  }, [bulkOn]);

  const on = checksOn(me);
  // A filter button shows while its links exist, and while it is pressed.
  const toggleDest = (value: Exclude<DestinationFilter, "">) =>
    setDest((d) => (d === value ? "" : value));
  const chips: { value: Exclude<DestinationFilter, "">; text: string; tone: string }[] = [];
  if (!all && (counts.broken > 0 || dest === "broken")) {
    chips.push({ value: "broken", text: brokenText(counts.broken), tone: "warn" });
  }
  if (!all && (counts.flagged > 0 || dest === "flagged")) {
    chips.push({
      value: "flagged",
      text: `${formatNumber(counts.flagged)} flagged`,
      tone: "danger",
    });
  }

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
        <>
          {canEditLinks && domain ? (
            <QuickShorten key={domain.id} domain={domain} onMade={() => setVersion((v) => v + 1)} />
          ) : null}
          <Overview domainId={active} />
        </>
      )}

      <search class="list-search">
        <form class="list-toolbar" onSubmit={(e) => e.preventDefault()}>
          <div class="field search-field">
            <label for="search" class="visually-hidden">
              Search links
            </label>
            <input
              ref={searchRef}
              id="search"
              class="input"
              type="search"
              enterkeyhint="search"
              autocomplete="off"
              placeholder="Search links"
              value={q}
              onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
              aria-describedby="search-hint"
            />
            <span id="search-hint" class="visually-hidden">
              Slug, destination, title, campaign, or note. Type at least {SEARCH_MIN} characters.
              {shortcutsOn ? " Press / to search." : null}
            </span>
            {q.trim().length > 0 && q.trim().length < SEARCH_MIN ? (
              <span class="hint" aria-hidden="true">
                Type at least {SEARCH_MIN} characters.
              </span>
            ) : null}
          </div>
          {all ? null : (
            <button
              ref={filtersButton}
              type="button"
              class="button"
              aria-expanded={filtersOpen ? "true" : "false"}
              aria-controls="list-filters"
              onClick={() => setFiltersOpen((o) => !o)}
            >
              {/* The space keeps "Filters 2 changed" apart for a screen reader. */}
              Filters{changedFilters > 0 ? " " : null}
              {changedFilters > 0 ? (
                <span class="count-badge">
                  {changedFilters}
                  <span class="visually-hidden"> changed</span>
                </span>
              ) : null}
            </button>
          )}
          {all ? null : (
            <div id="list-filters" class="filters-panel" hidden={!filtersOpen}>
              <div class="field">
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
              <div class="field">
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
              <div class="field">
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
              <div class="field">
                <label for="channels-filter">Channel links</label>
                <select
                  id="channels-filter"
                  class="select"
                  value={channelsMode}
                  aria-describedby="channels-filter-hint"
                  onChange={(e) =>
                    setChannelsMode((e.currentTarget as HTMLSelectElement).value as ChannelsMode)
                  }
                >
                  <option value="fold">Under main link</option>
                  <option value="only">Only channel links</option>
                  <option value="all">Every link</option>
                </select>
                <span id="channels-filter-hint" class="visually-hidden">
                  A search always finds channel links.
                </span>
              </div>
              <div class="field">
                <label for="state-filter">State</label>
                <select
                  id="state-filter"
                  class="select"
                  value={state}
                  onChange={(e) =>
                    setState((e.currentTarget as HTMLSelectElement).value as StateFilter)
                  }
                >
                  <option value="">All states</option>
                  <option value="active">Active</option>
                  <option value="expired">Expired</option>
                  <option value="limit_reached">Click limit reached</option>
                </select>
              </div>
              {changedFilters > 0 ? (
                <div class="filters-clear">
                  <button type="button" class="button small ghost" onClick={clearFilters}>
                    Clear filters
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </form>
      </search>

      {chips.length > 0 ? (
        <fieldset class="filter-chips">
          <legend class="visually-hidden">Destination filters</legend>
          {chips.map((c) => (
            <button
              key={c.value}
              id={`filter-${c.value}`}
              type="button"
              class={`filter-chip ${c.tone}`}
              aria-pressed={dest === c.value ? "true" : "false"}
              onClick={() => toggleDest(c.value)}
            >
              {c.text}
            </button>
          ))}
        </fieldset>
      ) : null}

      {!all && counts.flagged > 0 ? (
        <FlaggedLinksNote
          count={counts.flagged}
          valid={counts.flaggedValid}
          keySet={on.safety}
          shown={dest === "flagged"}
          onShow={() => {
            setDest("flagged");
            // The button goes away: the focus goes to the pressed filter button.
            focusSoon("filter-flagged");
          }}
        />
      ) : null}

      {failed ? (
        <p class="error-text" role="alert">
          {failed}
        </p>
      ) : null}

      {/* Always on the page, so that a screen reader hears the text when it comes. */}
      {/* The outcome of a read ("12 links shown.") is for a screen reader: the table or the
          "No links match." card shows it. */}
      <p class={statusBusy ? "muted list-status" : "visually-hidden"} role="status">
        {statusBusy
          ? query || tag.trim() || source || state || dest
            ? "Searching…"
            : "Loading links…"
          : !loading && !failed
            ? outcome
            : null}
      </p>

      {!loading && items.length === 0 && !failed ? (
        <div class="card stack">
          <p>{query || tag || source || state || dest ? "No links match." : "No links yet."}</p>
          {canEditLinks && !query ? (
            <p>
              <a href="/admin/links/new">Make your first link</a>
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Always on the page, so a screen reader hears the count of chosen links. */}
      <p class="visually-hidden" role="status">
        {chosen.length > 0
          ? `${formatNumber(chosen.length)} ${chosen.length === 1 ? "link" : "links"} selected`
          : null}
      </p>

      {chosen.length > 0 ? (
        <fieldset class="bulk-bar" id="bulk-bar">
          <legend class="visually-hidden">Selected links</legend>
          <span class="bulk-count">{formatNumber(chosen.length)} selected</span>
          <button type="button" class="button small" onClick={copyChosen}>
            Copy short links
          </button>
          <button type="button" class="button small" onClick={exportChosen}>
            Export CSV
          </button>
          {canBulkDelete ? (
            <button
              type="button"
              class="button small"
              aria-disabled={tagsOver ? "true" : undefined}
              aria-describedby={tagsOver ? "bulk-tags-hint" : undefined}
              onClick={() => {
                if (!tagsOver) setBulkTags(true);
              }}
            >
              Edit tags
            </button>
          ) : null}
          {canBulkDelete ? (
            <button
              type="button"
              class="button small danger"
              aria-disabled={deleteTotal > BULK_DELETE_MAX || bulkDeleting ? "true" : undefined}
              aria-describedby={deleteTotal > BULK_DELETE_MAX ? "bulk-delete-hint" : undefined}
              onClick={() => {
                if (deleteTotal > BULK_DELETE_MAX || bulkDeleting) return;
                // With "Ask before links are deleted" off, no typed number: the delete runs at
                // once. The server still checks the count that the list shows.
                if (askFirst) setBulkDelete(true);
                else void confirmBulkDelete();
              }}
            >
              {askFirst
                ? "Delete"
                : `Delete ${formatNumber(deleteTotal)} ${deleteTotal === 1 ? "link" : "links"}`}
            </button>
          ) : null}
          <button
            type="button"
            class="button small ghost"
            onClick={() => {
              clearSelection();
              // The bar goes away with its buttons: the focus goes to the list.
              focusSoon("links-list");
            }}
          >
            Clear selection
          </button>
          {canBulkDelete && tagsOver ? (
            <span id="bulk-tags-hint" class="small muted">
              Tags change on at most {BULK_TAGS_LINKS_MAX} links at a time. These are{" "}
              {formatNumber(chosen.length)}.
            </span>
          ) : null}
          {canBulkDelete && deleteTotal > BULK_DELETE_MAX ? (
            <span id="bulk-delete-hint" class="small muted">
              Delete works on at most {BULK_DELETE_MAX} links at a time, channel links counted.
              These are {formatNumber(deleteTotal)}.
            </span>
          ) : null}
        </fieldset>
      ) : null}

      {items.length > 0 ? (
        <TableWrap label="Links" id="links-list" busy={loading}>
          <table class={all ? "links-table-all" : "links-table"}>
            <caption class="visually-hidden">Links</caption>
            <thead>
              <tr>
                <th scope="col" class="check-cell">
                  <input
                    ref={headerCheck}
                    type="checkbox"
                    class="row-check"
                    aria-label={`Select all ${formatNumber(items.length)} links shown`}
                    checked={allShown}
                    onChange={(e) => {
                      anchor.current = null;
                      setSelected(
                        (e.currentTarget as HTMLInputElement).checked
                          ? new Set(items.map((l) => l.id))
                          : new Set(),
                      );
                    }}
                  />
                </th>
                <th scope="col">Short link</th>
                <th scope="col">Destination</th>
                <th scope="col">Tags</th>
                {all ? null : (
                  <>
                    <th scope="col">Last 14 days</th>
                    <th scope="col" class="num" aria-label="Clicks, all time">
                      Clicks
                    </th>
                  </>
                )}
                <th scope="col">{all ? "Domain" : <span class="visually-hidden">Actions</span>}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((link, index) => (
                <tr
                  key={`${link.domain ?? ""}${link.id}`}
                  class={selected.has(link.id) ? "is-selected" : undefined}
                >
                  <td class="check-cell">
                    <input
                      type="checkbox"
                      class="row-check"
                      aria-label={`Select /${link.slug}`}
                      checked={selected.has(link.id)}
                      onClick={(e) =>
                        toggleRow(
                          index,
                          (e.currentTarget as HTMLInputElement).checked,
                          (e as MouseEvent).shiftKey,
                        )
                      }
                    />
                  </td>
                  <td>
                    <div class="stack-xs">
                      <div class="slug-line">
                        {all ? (
                          <a
                            class="slug"
                            id={`link-slug-${link.id}`}
                            href={link.short_url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            /{link.slug}
                          </a>
                        ) : (
                          // The report of the link (LinkDetail.dc.html), as in Main.dc.html.
                          <a
                            class="slug"
                            id={`link-slug-${link.id}`}
                            href={`/admin/links/${link.id}/stats`}
                          >
                            /{link.slug}
                          </a>
                        )}
                        <CopyButton
                          text={link.short_url}
                          label="Copy"
                          small
                          ghost
                          suffix={`/${link.slug}`}
                        />
                        <button
                          type="button"
                          class="button small ghost"
                          aria-haspopup="dialog"
                          onClick={() => setQrFor({ url: link.short_url, slug: link.slug })}
                        >
                          QR<span class="visually-hidden"> code for /{link.slug}</span>
                        </button>
                      </div>
                      {link.channel ? (
                        <span class="small muted">Channel link: {link.channel}</span>
                      ) : null}
                      <RuleNotes link={link} on={all ? null : on} />
                      {!all && !link.channel && (link.channel_links ?? 0) > 0 ? (
                        // Its channel links and their clicks are in its analytics (Q92).
                        <a class="small" href={`/admin/links/${link.id}/stats`}>
                          {channelLinksText(link.channel_links ?? 0)}
                          <span class="visually-hidden"> of /{link.slug}</span>
                        </a>
                      ) : null}
                    </div>
                  </td>
                  <td class="dest-cell">
                    {link.title ? <span class="truncate dest-title">{link.title}</span> : null}
                    <span class="truncate muted small" title={link.destination}>
                      {link.destination}
                    </span>
                  </td>
                  <td>
                    {link.tags.length > 0 ? (
                      <ul class="tags">
                        {link.tags.map((t) =>
                          all ? (
                            <li key={t} class="badge">
                              {t}
                            </li>
                          ) : (
                            <li key={t}>
                              {/* A tag shows the links with it (the Tag filter). */}
                              <button
                                type="button"
                                class="badge tag-filter"
                                aria-pressed={tag.trim().toLowerCase() === t ? "true" : "false"}
                                onClick={() => {
                                  // Pressed again: every tag.
                                  const on = tag.trim().toLowerCase() === t;
                                  setTag(on ? "" : t);
                                  if (!on) setFiltersOpen(true);
                                }}
                              >
                                <span class="visually-hidden">Show links tagged </span>
                                {t}
                              </button>
                            </li>
                          ),
                        )}
                      </ul>
                    ) : null}
                  </td>
                  {all ? null : <ClickCells link={link} />}
                  <td>
                    {all ? (
                      link.domain
                    ) : canEditLinks ? (
                      <div class="row-actions">
                        <a class="button small ghost" href={`/admin/links/${link.id}`}>
                          Edit<span class="visually-hidden"> /{link.slug}</span>
                        </a>
                        <button
                          type="button"
                          class="button small ghost danger"
                          aria-disabled={deleting.has(link.id) ? "true" : undefined}
                          onClick={() => askDelete(link)}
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
          aria-disabled={loadingMore || loading ? "true" : undefined}
        >
          {loadingMore ? "Loading more links…" : "Show more links"}
        </button>
      ) : null}

      <QrDialog link={qrFor} onClose={() => setQrFor(null)} />

      {typeof active === "number" ? (
        <BulkTagDialog
          open={canBulkDelete && bulkTags}
          domainId={active}
          links={chosen}
          known={knownTags}
          onDone={doneBulkTags}
          onClose={() => setBulkTags(false)}
        />
      ) : null}

      <TypedConfirmDialog
        open={bulkDelete}
        title={`Delete ${formatNumber(deleteTotal)} ${deleteTotal === 1 ? "link" : "links"}?`}
        expected={String(deleteTotal)}
        confirmLabel={`Delete ${formatNumber(deleteTotal)} ${deleteTotal === 1 ? "link" : "links"}`}
        onConfirm={confirmBulkDelete}
        onClose={() => setBulkDelete(false)}
      >
        <p>The short links stop working. Their slugs stay taken and cannot be used again.</p>
        {deleteChannels > 0 ? (
          <p>
            <strong>
              This includes {channelLinksText(deleteChannels)} of the selected main links.
            </strong>
          </p>
        ) : null}
      </TypedConfirmDialog>

      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete /${toDelete?.slug ?? ""}?`}
        confirmLabel="Delete link"
        danger
        onConfirm={confirmDelete}
        onClose={() => setToDelete(null)}
      >
        <p>The short link stops working. Its slug stays taken and cannot be used again.</p>
        {toDelete && !toDelete.channel && (toDelete.channel_links ?? 0) > 0 ? (
          <p>
            <strong>This also deletes {channelLinksText(toDelete.channel_links ?? 0)}.</strong>
          </p>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}

/** Which quick-shorten field a server error code belongs to. */
function quickFieldFor(code: string): string | null {
  if (code.startsWith("slug_")) return "quick-slug";
  if (code === "invalid_destination") return "quick-url";
  if (code === "unknown_template") return "quick-template";
  return null;
}

/**
 * "Quick shorten" (Main.dc.html, Q90): a long URL, an optional slug, and a template. It
 * makes one link and copies its short URL. The slug is random when the field is empty.
 * The app never fetches the page, so it does not suggest a slug from its title.
 */
function QuickShorten(props: { domain: DomainInfo; onMade: (link: LinkItem) => void }) {
  const { toast } = useApp();
  const { domain } = props;
  const [url, setUrl] = useState("");
  const [slug, setSlug] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    loadTemplates(domain.id)
      .then((r) => {
        if (live) setTemplates(r.templates);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [domain.id]);

  const fail = (list: Problem[]) => {
    const found: Record<string, string> = {};
    for (const p of list) if (p.field && !found[p.field]) found[p.field] = p.message;
    setErrors(found);
    setProblems(list);
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    const list: Problem[] = [];
    const destination = url.trim();
    if (!destination) {
      list.push({ field: "quick-url", message: "Paste the long URL." });
    } else {
      try {
        checkDestination(destination);
      } catch (error) {
        list.push({ field: "quick-url", message: (error as Error).message });
      }
    }
    const wanted = slug.trim();
    const problem = wanted ? slugProblem(wanted) : null;
    if (problem) list.push({ field: "quick-slug", message: SLUG_PROBLEM_TEXT[problem] });
    if (list.length > 0) {
      fail(list);
      return;
    }
    fail([]);
    const body: Record<string, unknown> = { destination };
    if (wanted) body.slug = wanted;
    if (templateId) body.template = Number(templateId);
    setBusy(true);
    const made = apiFetch<MadeLinks>(`/domains/${domain.id}/links`, { body });
    // The copy starts in the click, so Safari allows it. The text comes with the answer.
    const copied = copyWhenReady(made.then((r) => r.link.short_url));
    try {
      const res = await made;
      const ok = await copied;
      setUrl("");
      setSlug("");
      toast(
        ok
          ? `Copied ${res.link.short_url}`
          : `Made ${res.link.short_url}. Copying did not work: copy it from the list.`,
        ok ? undefined : "error",
      );
      props.onMade(res.link);
    } catch (error) {
      await copied;
      const field = error instanceof ApiError ? quickFieldFor(error.code) : null;
      fail([{ field, message: makeLinksMessage(error, errorMessage) }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="card stack-sm" onSubmit={submit} noValidate aria-labelledby="quick-title">
      <h2 id="quick-title" class="visually-hidden">
        Quick shorten
      </h2>
      <ErrorSummary problems={problems} />
      <div class="quick-shorten">
        <div class="quick-url">
          <Field id="quick-url" label="Long URL" error={errors["quick-url"]}>
            {(aria) => (
              <input
                {...aria}
                {...codeInputProps}
                class="input"
                type="url"
                inputmode="url"
                autocomplete="off"
                placeholder="https://"
                value={url}
                onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)}
              />
            )}
          </Field>
        </div>
        <div class="field quick-slug">
          <label for="quick-slug">Slug (optional)</label>
          <div class="input-group">
            <span class="prefix" aria-hidden="true">
              {domain.hostname}/
            </span>
            <input
              id="quick-slug"
              {...codeInputProps}
              class="input"
              type="text"
              maxLength={100}
              autocomplete="off"
              placeholder="random"
              aria-describedby={`quick-hint${errors["quick-slug"] ? " quick-slug-error" : ""}`}
              aria-invalid={errors["quick-slug"] ? "true" : "false"}
              value={slug}
              onInput={(e) => setSlug((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          {errors["quick-slug"] ? (
            <p id="quick-slug-error" class="error-text">
              <span class="visually-hidden">Error: </span>
              {errors["quick-slug"]}
            </p>
          ) : null}
        </div>
        <div class="quick-template">
          <Field id="quick-template" label="UTM template" error={errors["quick-template"]}>
            {(aria) => (
              <select
                {...aria}
                class="select"
                value={templateId}
                onChange={(e) => setTemplateId((e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="">None</option>
                {templates.map((t) => (
                  <option key={t.id} value={String(t.id)}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
          Shorten and copy
        </button>
      </div>
      {/* "New link" in the page header has channel links and every other option. */}
      <p id="quick-hint" class="visually-hidden">
        Makes one link and copies its short URL. The slug is random when you leave it empty.
      </p>
    </form>
  );
}

/**
 * The notes of a row for the rules of the link (Main.dc.html): "Expired", "Click limit
 * reached", "Expires …", "37 of 100 clicks", "Password protected", "Targeting", "A/B test",
 * "Preview page", and "Path passthrough". Then the notes of its destination checks:
 * "Destination returns 404", "Flagged by Safe Browsing", "Not checked by Safe Browsing".
 * Words, never a color alone.
 */
function RuleNotes(props: { link: LinkItem; on: ChecksOn | null }) {
  const notes = ruleNotes(props.link).map((n) => ({
    text: n.text,
    cls: n.warn ? "badge warn" : "badge",
  }));
  if (props.on) {
    for (const n of checkNotes(props.link, props.on)) {
      notes.push({ text: n.text, cls: n.tone === "danger" ? "badge danger" : "badge warn" });
    }
  }
  if (notes.length === 0) return null;
  return (
    <ul class="tags">
      {notes.map((n) => (
        <li key={n.text} class={n.cls}>
          {n.text}
        </li>
      ))}
    </ul>
  );
}

/**
 * The warning of the links list for flagged links (Q116), for every member of the domain.
 *
 * - `valid` of them have a flag that Google's answer still covers: the red warning, with
 *   Google's line. It never says that a destination is unsafe without "may".
 * - The others were flagged at their last check, and Google's answer is no longer valid: only
 *   that, and that a new check is due, with no word of Google's advisory (follow-up 1 of the
 *   Phase 4 review).
 */
function FlaggedLinksNote(props: {
  count: number;
  valid: number;
  keySet: boolean;
  shown: boolean;
  onShow: () => void;
}) {
  const n = Math.min(props.valid, props.count);
  const stale = props.count - n;
  const show = props.shown ? null : (
    <p>
      <button type="button" class="button small" onClick={props.onShow}>
        Show flagged links
      </button>
    </p>
  );
  const staleText = (first: boolean) =>
    `${formatNumber(stale)} ${first ? "" : "more "}${stale === 1 ? "link was" : "links were"} flagged at the last check. A new check is due${
      props.keySet
        ? `: the next checks run (${CHECKS_RUN_TIME}) checks ${stale === 1 ? "it" : "them"} again. Until then, visitors see a page that says that the link was not checked recently.`
        : ". No Safe Browsing key is set now, so visitors are redirected as before."
    }`;
  if (n === 0) {
    return (
      <div class="note warn stack-sm">
        <p>{staleText(true)}</p>
        {show}
      </div>
    );
  }
  return (
    <div class="note danger stack-sm">
      <p>
        <strong>
          {formatNumber(n)} {n === 1 ? "link may have" : "links may have"} an unsafe destination.
        </strong>{" "}
        Google Safe Browsing lists {n === 1 ? "a destination of it" : "their destinations"} as
        suspected malware, phishing, or unwanted software.{" "}
        {props.keySet
          ? "Visitors see a warning page before the destination, or, when Google's answer is older than Google allows, a page that only says that the link was not checked recently."
          : "No Safe Browsing key is set now, so visitors are redirected as before."}
      </p>
      {stale > 0 ? <p>{staleText(false)}</p> : null}
      {show}
      <GoogleAdvisory threat={null} />
    </div>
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
  // The Fathom card (Main.dc.html, Q118): for a domain with a Fathom site, on the days of the
  // range that Fathom numbers are stored for, with the share of the clicks of the same days.
  const f = r.fathom ?? null;
  if (f) {
    const value = f.event ? f.conversions : f.visits;
    stats.push({
      label: f.event ? "Fathom conversions" : "Fathom visits",
      value: f.days > 0 ? formatNumber(value) : "–",
      sub:
        f.days > 0
          ? `${shareText(value, f.clicks)} of clicks${f.days < r.days ? `, on ${formatNumber(f.days)} ${f.days === 1 ? "day" : "days"} with Fathom numbers` : ""}`
          : f.through
            ? "No Fathom numbers for these days"
            : "Not read from Fathom yet",
    });
  }
  return (
    <>
      {r.usage && !busy ? <OwnerNotes usage={r.usage} today={r.today} series={r.series} /> : null}
      <div class="stack-sm">
        <StatCards stats={stats} label={`Totals of the last ${period}`} busy={busy} />
        <div class="totals-foot">
          {/* The report view of the domain for these days, for print and "Save as PDF" (Q141). */}
          <a
            class="button small ghost"
            href={`/admin/report?${reportQuery({ from: r.from, to: r.to, bots: r.bots_included })}`}
          >
            Export PDF<span class="visually-hidden"> of the totals of the last {period}</span>
          </a>
          <details class="totals-about">
            <summary>About these numbers</summary>
            <p class="muted small">
              {UTC_NOTE} Bot clicks are not counted. Your own clicks are not counted while you are
              signed in, but only on the primary domain. IP addresses are never stored.
              {f
                ? ` Fathom numbers are estimated, for the campaigns of your links${f.event ? ` (event: ${f.event})` : ""}. ${FATHOM_UPDATE_NOTE}${f.through ? ` Last day read: ${longDate(f.through)}.` : ""}`
                : ""}
            </p>
          </details>
        </div>
        {f?.code && FATHOM_CODE_TEXT[f.code] && f.code !== "ok" && f.code !== "capped" ? (
          <p class="note warn">Last Fathom read: {FATHOM_CODE_TEXT[f.code]}</p>
        ) : null}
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
 * - webhook events were still due after the last run, failed for good in it, or a day of a
 *   domain reached the limit of click-threshold events (Phase 3, Task 10),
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
  const events = (n: number) => `${formatNumber(n)} webhook ${n === 1 ? "event" : "events"}`;
  if (status.webhooks_due) {
    out.push(`After its last run, ${events(status.webhooks_due)} still waited to be sent.`);
  }
  if (status.webhooks_failed) {
    const n = status.webhooks_failed;
    out.push(
      `In its last run, ${events(n)} failed for good. ${n === 1 ? "It is" : "They are"} not sent again.`,
    );
  }
  if (status.thresholds_capped) {
    const n = status.thresholds_capped;
    out.push(
      `In its last run, ${formatNumber(n)} ${n === 1 ? "day" : "days"} of a domain reached the limit of 100 click-threshold events. No more events were made for ${n === 1 ? "that day" : "those days"}.`,
    );
  }
  return out;
}

/** The steps of the checks run, in words. */
const CHECK_STEP_TEXT: Record<CheckStepName, string> = {
  fathom: "Fathom",
  safety: "Safe Browsing",
  health: "Link health",
  fathom_old: "Fathom, older days",
};

/** The codes of a step that failed, in words (docs/setup.md, "The checks run"). */
const CHECK_CODE_TEXT: Partial<Record<CheckCode, string>> = {
  auth: "the service refused the key or the token",
  error: "the service failed or did not answer",
  d1_error: "the database refused a query",
  share: "the run had no room left for work that waits",
  too_large: "a link has too many destinations to check",
};

/** The codes of a Fathom step that left domains behind (`fathom_failed`), in words. */
const FATHOM_STEP_TEXT: Partial<Record<CheckCode, string>> = {
  budget: "the write budget of the day had no room",
  calls: "the run had no database call left",
  late: "the time of the run was up",
  limit: "the run had no request to other hosts left",
  rate: "Fathom's rate limit was reached",
};

/**
 * Why the checks run (the second Cron Trigger, Phase 4) needs the owner's attention, from the
 * fixed codes of `checks_warnings` and the numbers of the last run, or an empty list:
 * - `never_ran`: no run yet while a step is on (the second Cron Trigger may be missing),
 * - `no_end`: the last run did not end (Cloudflare ended it),
 * - `late`: the last run started more than 36 hours ago,
 * - `step_failed`: a step ended with `auth`, `error`, `d1_error`, `share`, or `too_large`,
 * - and links that wait for Safe Browsing for more than 24 hours (they get a page).
 */
export function checksProblems(usage: UsageNotes): string[] {
  const out: string[] = [];
  const warnings = usage.checks_warnings ?? [];
  const status = usage.checks_status ?? null;
  if (warnings.includes("never_ran")) {
    out.push(
      `It has not run yet. It runs each day at ${CHECKS_RUN_TIME} with the second Cron Trigger. If it does not run tomorrow, check that wrangler.jsonc has both cron expressions, then deploy again.`,
    );
  }
  if (warnings.includes("no_end")) {
    const when = status?.started_at ? ` (started ${dateTime(status.started_at)})` : "";
    out.push(
      `Its last run${when} did not end: Cloudflare ended it, for example at the CPU limit. The next run checks fewer links.`,
    );
  }
  if (warnings.includes("late")) {
    out.push(
      status?.started_at
        ? `Its last run started ${dateTime(status.started_at)}, more than 36 hours ago.`
        : "It has not started for more than 36 hours.",
    );
  }
  if (warnings.includes("step_failed") && status) {
    const failed = (Object.entries(status.steps) as [CheckStepName, CheckCode][])
      .filter(([, code]) => CHECK_CODE_TEXT[code])
      .map(
        ([step, code]) => `${CHECK_STEP_TEXT[step] ?? step}: ${code} (${CHECK_CODE_TEXT[code]})`,
      );
    if (failed.length > 0) out.push(`In its last run, these steps failed: ${failed.join("; ")}.`);
  }
  if (warnings.includes("fathom_failed") && status) {
    const behind = (["fathom", "fathom_old"] as const)
      .map((step) => [step, status.steps[step]] as const)
      .filter(([, code]) => code !== undefined && FATHOM_STEP_TEXT[code])
      .map(
        ([step, code]) =>
          `${CHECK_STEP_TEXT[step]}: ${code} (${FATHOM_STEP_TEXT[code as CheckCode]})`,
      );
    if (behind.length > 0) {
      out.push(
        `In its last run, Fathom did not read every domain: ${behind.join("; ")}. The domains that are left wait for the next run, so their Fathom numbers fall behind.`,
      );
    }
  }
  const old = status?.counts.pending_old ?? 0;
  if (old > 0) {
    const more = (status?.counts.pending_old_more ?? 0) > 0 ? " or more" : "";
    out.push(
      `${formatNumber(old)}${more} ${old === 1 && !more ? "link was" : "links were"} not checked by Safe Browsing for more than 24 hours. Visitors see a "not checked yet" page before their destinations until the checks run reaches them.`,
    );
  }
  return out;
}

/**
 * A short notice: one line with its title, and the rest behind "Details", so the list stays
 * near the top of the page. `about` names the notice for a screen reader ("Details of …").
 */
function Notice(props: {
  tone: "warn" | "info";
  title: string;
  lead?: string;
  about: string;
  children?: ComponentChildren;
}) {
  return (
    <div class={`note notice${props.tone === "warn" ? " warn" : ""}`}>
      <p>
        <strong>{props.title}</strong>
        {props.lead ? ` ${props.lead}` : null}
      </p>
      {props.children ? (
        <details class="notice-more">
          <summary>
            Details<span class="visually-hidden"> of {props.about}</span>
          </summary>
          <div class="stack-sm">{props.children}</div>
        </details>
      ) : null}
    </div>
  );
}

/**
 * The notes for the owner: clicks stopped today, the storage warning, the daily job, and the
 * checks run.
 */
function OwnerNotes(props: { usage: UsageNotes; today: string; series: SeriesDay[] }) {
  const { usage } = props;
  const job = jobProblems(usage, Date.now(), props.today, props.series);
  const checks = checksProblems(usage);
  const storage = usage.storage_warning;
  if (!usage.clicks_stopped && !storage && job.length === 0 && checks.length === 0) return null;
  return (
    <div class="stack-sm">
      {usage.clicks_stopped ? (
        <Notice
          tone="warn"
          title="Clicks are not recorded today."
          lead="Redirects still work."
          about="the stopped clicks"
        >
          <p>
            The click limit (<code>MAX_CLICKS_PER_DAY</code>) or the write budget (
            <code>D1_WRITE_BUDGET</code>) was reached. Clicks are recorded again from 00:00 UTC.
          </p>
          <p>If this happens often, see "Plan limits" in docs/setup.md.</p>
        </Notice>
      ) : null}
      {storage ? (
        <Notice
          tone="warn"
          title={`The database is ${formatNumber(Math.round(storage.size_bytes / 1_000_000))} MB. The storage guard is ${formatNumber(storage.guard_mb)} MB.`}
          about="the storage warning"
        >
          <p>
            Since {longDate(storage.at.slice(0, 10))}, the daily job deletes the oldest raw clicks
            that are already in the daily totals, and then the oldest breakdown rows. Link and
            domain totals are kept.
          </p>
          <p>
            Lower <code>RAW_CLICK_RETENTION_DAYS</code>, or use the Workers Paid plan. See "Plan
            limits" in docs/setup.md.
          </p>
        </Notice>
      ) : null}
      {job.length > 0 ? (
        <Notice
          tone="warn"
          title="The daily job needs your attention."
          lead="Reports still include the clicks of days that are not rolled up."
          about="the daily job"
        >
          <ul class="note-list">
            {job.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <p>See "The daily job" in docs/setup.md for what each code means and what to do.</p>
        </Notice>
      ) : null}
      {checks.length > 0 ? (
        <Notice
          tone="warn"
          title="The checks run needs your attention."
          lead={`It checks link health and Safe Browsing each day at ${CHECKS_RUN_TIME}.`}
          about="the checks run"
        >
          <ul class="note-list">
            {checks.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <p>See "The checks run" in docs/setup.md for what each code means and what to do.</p>
        </Notice>
      ) : null}
    </div>
  );
}
