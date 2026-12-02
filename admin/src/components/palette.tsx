import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { canStartSlug, normalizeSlug } from "../../../shared/slug";
import { apiFetch } from "../api/client";
import { type DomainInfo, type DomainRole, useApp } from "../state";

/** The wait after the last key before the palette reads links (Q89). */
export const JUMP_DELAY_MS = 200;
/** The fewest characters that start a read of links. */
export const JUMP_MIN = 2;
/** The most links of one answer (`JUMP_LIMIT` of src/db/links.ts). */
const JUMP_LIMIT = 8;
/** The wait before the result count changes in the live region, so typing is not read out. */
export const STATUS_DELAY_MS = 400;

/** A link of `GET /domains/:id/links/jump`. */
export interface JumpLink {
  id: number;
  slug: string;
  short_url: string;
  title: string | null;
  destination: string;
  channel: string | null;
}

type NavigatorWithData = Navigator & { userAgentData?: { platform?: string } };

/**
 * True on macOS, iOS, and iPadOS, where `⌘K` opens the palette. `Ctrl+K` opens it on all other
 * platforms. iPadOS with a keyboard reports `MacIntel` in `navigator.platform`.
 */
export function isApplePlatform(nav: Navigator = navigator): boolean {
  const platform = (nav as NavigatorWithData).userAgentData?.platform || nav.platform || "";
  return /mac|iphone|ipad|ipod|ios/i.test(platform);
}

/** The key of the platform, as the "Jump to" button shows it. */
export function paletteKey(apple: boolean): string {
  return apple ? "⌘K" : "Ctrl+K";
}

/**
 * True when a key event opens the palette: `⌘K` on Apple platforms (Meta without Control)
 * and `Ctrl+K` on all others (Control without Meta). So `Ctrl+K` on a Mac keeps its meaning
 * in a text field (delete to the end of the line). Never for a key that is held down
 * (`repeat`), with Alt or Shift, or during text composition. On a keyboard layout without
 * Latin letters, the K key counts by its place (`code`).
 */
export function isPaletteKey(e: KeyboardEvent, apple: boolean): boolean {
  if (e.repeat || e.altKey || e.shiftKey || e.isComposing) return false;
  const k = e.key === "k" || e.key === "K" || (!/^[a-z]$/i.test(e.key) && e.code === "KeyK");
  if (!k) return false;
  return apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/**
 * The key of the palette on the whole admin. It does nothing while a dialog is open: the
 * palette itself (the key is then kept from the browser) or another modal dialog.
 */
export function usePaletteShortcut(open: () => void, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const apple = isApplePlatform();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isPaletteKey(e, apple)) return;
      const shown = document.querySelector("dialog[open]");
      if (shown) {
        if (shown.classList.contains("palette")) e.preventDefault();
        return;
      }
      e.preventDefault();
      open();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, enabled]);
}

/** The URL of "Shorten https://…": an absolute http or https URL, or null. */
export function shortenTarget(text: string): string | null {
  if (!/^https?:\/\/\S+$/i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? text : null;
  } catch {
    return null;
  }
}

/**
 * The slug start that the palette reads for the typed text, or null when it reads nothing:
 * fewer than 2 characters, or text that no slug starts with. Lowercase on a domain that is
 * not case-sensitive, as the slugs are stored.
 */
export function jumpPrefix(text: string, domain: Pick<DomainInfo, "caseSensitive">) {
  if (text.length < JUMP_MIN || !canStartSlug(text)) return null;
  return normalizeSlug(text, domain.caseSensitive);
}

/**
 * The links of a prefix from the answers that the open palette has. An answer with fewer
 * than 8 links has every link of its prefix, so it also answers a longer prefix.
 */
function fromAnswers(answers: Map<string, JumpLink[]>, domainId: number, prefix: string) {
  const exact = answers.get(`${domainId}:${prefix}`);
  if (exact) return exact;
  for (let n = prefix.length - 1; n >= JUMP_MIN; n--) {
    const shorter = answers.get(`${domainId}:${prefix.slice(0, n)}`);
    if (shorter && shorter.length < JUMP_LIMIT) {
      return shorter.filter((l) => l.slug.startsWith(prefix));
    }
  }
  return null;
}

const ROLE_TEXT: Record<DomainRole, string> = {
  owner: "Owner",
  editor: "Editor",
  viewer: "Viewer, read only",
};

type GroupKey = "links" | "make" | "domains" | "screens";

const GROUP_LABELS: Record<GroupKey, string> = {
  links: "Links",
  make: "Make a link",
  domains: "Switch domain",
  screens: "Go to",
};

interface Option {
  /** Stable for the option, also when the list changes. Part of its element ID. */
  key: string;
  group: GroupKey;
  label: string;
  detail?: string;
  /** The slug of a link: shown in the code font. */
  code?: boolean;
  /** Extra words that the typed text can match. */
  words?: string;
  run: () => void;
}

function countText(n: number): string {
  if (n === 0) return "No results";
  return `${n} ${n === 1 ? "result" : "results"}`;
}

/**
 * The command palette (spec section 12): jump to a link, make a link, switch domain, and the
 * screens of the user. A modal `<dialog>` with a name and a visible "Close" button. The
 * element keeps the focus inside, `Escape` closes it, and the browser puts the focus back
 * where it was. The input is a combobox (`aria-activedescendant`) for a listbox with groups,
 * so the focus stays in the input while the arrow keys move the active option.
 *
 * Links come from `GET /links/jump` (Q89): a slug-prefix read, 200 ms after the last key, from
 * 2 characters, with the request before it stopped. The answers stay in memory while the
 * palette is open. "Search links for …" opens the full search of the links list.
 */
export function Palette(props: { open: boolean; onClose: () => void }) {
  const { me, active, setActive, domain, canEditLinks, isOwner, setHandoff, toast } = useApp();
  const { path, route } = useLocation();
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const inputId = useId();
  const listId = useId();
  const [text, setText] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [found, setFound] = useState<JumpLink[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState("");
  const answers = useRef(new Map<string, JumpLink[]>());

  // A layout effect runs in the same task as the key that opened the palette, before the next
  // key event. A plain effect waits for the next frame, and the keys typed right after ⌘K (or
  // Ctrl+K) in that time went to the page and were lost.
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) {
      setText("");
      setActiveKey(null);
      setFound([]);
      setFailed(false);
      setStatus("");
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
      inputRef.current?.focus();
    } else if (!props.open && d.open) {
      d.close();
    }
    // New links can be made while it is closed: forget the answers.
    if (!props.open) answers.current.clear();
  }, [props.open]);

  const q = text.trim();
  const domainId = domain?.id ?? null;
  const prefix = domain ? jumpPrefix(q, domain) : null;

  // The read of links: one request after the pause, and the request before it stopped.
  useEffect(() => {
    if (!props.open || domainId === null || prefix === null) {
      setFound([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    const known = fromAnswers(answers.current, domainId, prefix);
    if (known) {
      setFound(known);
      setLoading(false);
      setFailed(false);
      return;
    }
    // Until the answer comes, the links found so far that still match stay in the list.
    setFound((list) => list.filter((l) => l.slug.startsWith(prefix)));
    setLoading(true);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<{ links: JumpLink[] }>(
          `/domains/${domainId}/links/jump?q=${encodeURIComponent(prefix)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        answers.current.set(`${domainId}:${prefix}`, res.links);
        setFound(res.links);
        setFailed(false);
        setLoading(false);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
        setLoading(false);
      }
    }, JUMP_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [props.open, domainId, prefix]);

  const close = () => {
    const d = ref.current;
    if (d?.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
    props.onClose();
  };

  /**
   * Runs an option. The dialog closes first, so the browser puts the focus back before the
   * next screen moves it to its heading.
   */
  const runOption = (o: Option) => {
    close();
    o.run();
  };

  const go = (href: string) => () => {
    if (path !== href) route(href);
  };

  // The options, in groups.
  const url = shortenTarget(q);
  const needle = q.toLowerCase();
  const matches = (o: Option) =>
    needle === "" || `${o.label} ${o.words ?? ""}`.toLowerCase().includes(needle);

  const linkOptions: Option[] = found
    .filter((l) => prefix !== null && l.slug.startsWith(prefix))
    .map((l) => ({
      key: `link-${l.id}`,
      group: "links",
      label: l.slug,
      code: true,
      detail: l.title ? `${l.title} · ${l.destination}` : l.destination,
      run: go(`/admin/links/${l.id}/stats`),
    }));
  if (q.length >= JUMP_MIN) {
    linkOptions.push({
      key: "search",
      group: "links",
      label: `Search links for “${q}”`,
      detail: "Slug, destination, title, campaign, or note",
      run: () => {
        setHandoff({ kind: "search", value: q });
        go("/admin/links")();
      },
    });
  }

  const makeOptions: Option[] = [];
  if (canEditLinks && domain) {
    if (url) {
      makeOptions.push({
        key: "shorten",
        group: "make",
        label: `Shorten ${url}`,
        detail: `New link on ${domain.hostname}`,
        run: () => {
          setHandoff({ kind: "destination", value: url });
          go("/admin/links/new")();
        },
      });
    } else {
      const option: Option = {
        key: "new",
        group: "make",
        label: "New link",
        detail: `On ${domain.hostname}`,
        words: "make create shorten add",
        run: go("/admin/links/new"),
      };
      if (matches(option)) makeOptions.push(option);
    }
  }

  const switchTo = (value: number | "all", name: string) => () => {
    if (active === value) return;
    setActive(value);
    toast(`Active domain: ${name}.`);
  };
  const allDomains: Option = {
    key: "domain-all",
    group: "domains",
    label: "All domains",
    detail: `Read only${active === "all" ? " · active now" : ""}`,
    words: "domain switch",
    run: switchTo("all", "All domains"),
  };
  const domainOptions: Option[] = [
    ...me.domains.map(
      (d): Option => ({
        key: `domain-${d.id}`,
        group: "domains",
        label: d.hostname,
        detail: `${ROLE_TEXT[d.role]}${active === d.id ? " · active now" : ""}`,
        words: "domain switch",
        run: switchTo(d.id, d.hostname),
      }),
    ),
    allDomains,
  ].filter(matches);

  const screens: [string, string][] = [
    ["Links", "/admin/links"],
    ["UTM templates", "/admin/templates"],
    ["Link-in-bio page", "/admin/bio"],
  ];
  if (isOwner) {
    screens.push(
      ["Domains and API", "/admin/domains"],
      ["Users", "/admin/users"],
      ["Import", "/admin/import"],
      ["Cloudflare", "/admin/cloudflare"],
    );
  }
  screens.push(["Account", "/admin/account"]);
  const screenOptions: Option[] = screens
    .map(
      ([label, href]): Option => ({
        key: `screen-${href.slice("/admin/".length)}`,
        group: "screens",
        label,
        words: "go to screen page",
        run: go(href),
      }),
    )
    .filter(matches);

  const groups: [GroupKey, Option[]][] = url
    ? [
        ["make", makeOptions],
        ["links", linkOptions],
        ["domains", domainOptions],
        ["screens", screenOptions],
      ]
    : [
        ["links", linkOptions],
        ["make", makeOptions],
        ["domains", domainOptions],
        ["screens", screenOptions],
      ];
  const shown = groups.filter(([, list]) => list.length > 0);
  const options = shown.flatMap(([, list]) => list);
  const current = options.find((o) => o.key === activeKey) ?? options[0] ?? null;
  const optionId = (o: Option) => `${listId}-${o.key}`;
  const currentId = current ? optionId(current) : undefined;

  // The active option stays in view in the scrolling list.
  useEffect(() => {
    if (!currentId) return;
    document.getElementById(currentId)?.scrollIntoView?.({ block: "nearest" });
  }, [currentId]);

  // The count, in the live region, after typing stops.
  const count = options.length;
  useEffect(() => {
    if (!props.open || loading) return;
    const timer = setTimeout(() => setStatus(countText(count)), STATUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [props.open, loading, count]);

  const onKeyDown = (e: KeyboardEvent) => {
    const n = options.length;
    const at = current ? options.indexOf(current) : -1;
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (at + 1) % n;
    else if (e.key === "ArrowUp") next = (at - 1 + n) % n;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else if (e.key === "Enter") {
      // The Enter that ends a text composition (IME) only ends it.
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (current) runOption(current);
      return;
    }
    if (next === null || n === 0) return;
    e.preventDefault();
    const target = options[next];
    if (target) setActiveKey(target.key);
  };

  // "All domains" has no link results: a link belongs to one domain.
  const needsDomain = active === "all" && q.length >= JUMP_MIN && canStartSlug(q);

  return (
    <dialog
      ref={ref}
      class="palette"
      aria-labelledby={titleId}
      onClose={() => props.onClose()}
      onCancel={() => props.onClose()}
    >
      <div class="palette-head">
        <h2 id={titleId}>Jump to</h2>
        <button type="button" class="button small" onClick={close}>
          Close
        </button>
      </div>
      <div class="field">
        <label for={inputId}>Slug, URL, domain, or screen</label>
        <input
          ref={inputRef}
          id={inputId}
          class="input"
          type="text"
          role="combobox"
          aria-expanded={count > 0 ? "true" : "false"}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={currentId}
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          enterkeyhint="go"
          autofocus
          value={text}
          onInput={(e) => {
            setText((e.currentTarget as HTMLInputElement).value);
            setActiveKey(null);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <p class="small muted palette-status" role="status">
        {status}
      </p>
      {needsDomain ? <p class="hint">Choose a domain to jump to a link.</p> : null}
      {failed ? (
        <p class="error-text">The links could not be read. Type again to try again.</p>
      ) : null}
      <div id={listId} class="palette-list" role="listbox" aria-label="Results">
        {shown.map(([key, list]) => (
          // biome-ignore lint/a11y/useSemanticElements: an ARIA group of options in a listbox, not form fields.
          <div key={key} role="group" aria-labelledby={`${listId}-${key}-label`}>
            <div id={`${listId}-${key}-label`} class="palette-group" role="presentation">
              {GROUP_LABELS[key]}
            </div>
            {list.map((o) => (
              // biome-ignore lint/a11y/useFocusableInteractive: the combobox input keeps the focus (aria-activedescendant).
              // biome-ignore lint/a11y/useKeyWithClickEvents: the keys of the combobox input choose and run an option.
              <div
                key={o.key}
                id={optionId(o)}
                class="palette-option"
                role="option"
                aria-selected={o === current ? "true" : "false"}
                // The focus stays in the input.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runOption(o)}
              >
                <span class={o.code ? "palette-label code" : "palette-label"}>{o.label}</span>
                {o.detail ? <span class="palette-detail">{o.detail}</span> : null}
              </div>
            ))}
          </div>
        ))}
      </div>
    </dialog>
  );
}
