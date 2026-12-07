import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { checkDestination } from "../../../shared/link-rules";
import { type Stripped, siteFor, stripTracking } from "../../../shared/tracking";
import { apiFetch, errorMessage } from "../api/client";
import { CopyButton, copyWhenReady } from "../components/copy";
import { codeInputProps, Field } from "../components/forms";
import { PageHeading } from "../components/page";
import { focusSoon } from "../focus";
import { type LinkItem, type MadeLinks, makeLinksMessage, shortText } from "../links";
import {
  claimSharedPayload,
  clearSharedPayload,
  readSharedPayload,
  type SharePayload,
  sharedPayloadUsed,
} from "../share-payload";
import { type DomainInfo, useApp } from "../state";
import {
  loadEditorSites,
  loadTemplates,
  type SiteItem,
  type TemplateItem,
  utmLines,
} from "../templates";

/**
 * "Share to CLCK" (docs/spec.md section 12): the share target of the installed app. On Android,
 * a link that an app shares to CLCK opens this screen (admin/src/share-payload.ts).
 *
 * - A link of a site that is not one of the user's sites ("Your sites") loses its tracking
 *   parameters (shared/tracking.ts), becomes a short link at once, and is copied. "At once" only
 *   for a share that the browser itself started (the Worker's mark) or a link that the person
 *   typed here: a link of another page or site to this address gets "Shorten and copy" first.
 * - A link of one of the user's sites gets a choice: remove the tracking parameters, and take
 *   the UTM template of the site. Then "Shorten and copy".
 * - A link of a CLCK domain is a short link already: nothing is made.
 * The domain of a new link: the domain of the site, else the active domain, else the primary
 * domain, of those on which the user can make links. The app never asks the destination for
 * anything (no page title).
 */

interface Plan {
  /** The shared link as it was found. */
  url: string;
  domain: DomainInfo;
  /** The user's site of the link, or null. */
  site: SiteItem | null;
  stripped: Stripped;
  /** The share whose link this is, or null for a link that the person typed here. */
  payloadId: string | null;
}

type View =
  | { kind: "paste" }
  | { kind: "no_link"; text: string }
  | { kind: "invalid"; url: string; message: string }
  | { kind: "short_link"; url: string }
  | { kind: "no_role" }
  | { kind: "loading" }
  | { kind: "load_failed"; message: string; url: string; launch: boolean; id: string | null }
  | { kind: "ask"; plan: Plan }
  | { kind: "making"; plan: Plan }
  | {
      kind: "made";
      plan: Plan;
      link: LinkItem;
      copied: boolean;
      strip: boolean;
      template: string | null;
    }
  | { kind: "make_failed"; plan: Plan; message: string };

const canMake = (d: DomainInfo) => d.role === "owner" || d.role === "editor";

/** The domains on which the user can make links: the active one, the primary, then the rest. */
export function shareDomains(domains: DomainInfo[], active: DomainInfo | null): DomainInfo[] {
  const editable = domains.filter(canMake);
  const rank = (d: DomainInfo) => (d.id === active?.id ? 0 : d.isPrimary ? 1 : 2);
  return editable
    .map((d, i) => ({ d, i }))
    .sort((a, b) => rank(a.d) - rank(b.d) || a.i - b.i)
    .map((x) => x.d);
}

/**
 * The domain and the site of a link: the longest site of the link over all the domains, and
 * for two sites of the same length the first domain in order. Without a site, the first domain.
 */
export function sharePlace(
  hostname: string,
  domains: DomainInfo[],
  sites: SiteItem[],
): { domain: DomainInfo; site: SiteItem | null } | null {
  const order = new Map(domains.map((d, i) => [d.id, i]));
  const rank = (s: SiteItem) => order.get(s.domain_id) ?? domains.length;
  const mine = sites.filter((s) => order.has(s.domain_id)).sort((a, b) => rank(a) - rank(b));
  const site = siteFor(hostname, mine);
  const domain = site ? domains[rank(site)] : domains[0];
  if (!domain) return null;
  return { domain, site };
}

export function Share() {
  const { me, domain: active, toast } = useApp();
  const { route } = useLocation();
  const [view, setView] = useState<View>({ kind: "loading" });
  const started = useRef(false);
  /** True while a link is made: a second "Shorten and copy" before the screen changes waits. */
  const busy = useRef(false);

  const make = async (
    plan: Plan,
    strip: boolean,
    templateId: number | null,
    templateName: string | null,
  ) => {
    if (busy.current) return;
    busy.current = true;
    if (plan.payloadId) claimSharedPayload(plan.payloadId);
    setView({ kind: "making", plan });
    const body: Record<string, unknown> = { destination: strip ? plan.stripped.url : plan.url };
    if (templateId !== null) body.template = templateId;
    const made = apiFetch<MadeLinks>(`/domains/${plan.domain.id}/links`, { body });
    // The copy starts now: in the click of "Shorten and copy", Safari allows it.
    const copied = copyWhenReady(made.then((r) => r.link.short_url));
    try {
      const res = await made;
      const ok = await copied;
      setView({ kind: "made", plan, link: res.link, copied: ok, strip, template: templateName });
      toast(
        ok ? `Copied ${res.link.short_url}` : `Made ${res.link.short_url}. Select Copy to copy it.`,
      );
    } catch (error) {
      await copied;
      setView({ kind: "make_failed", plan, message: makeLinksMessage(error, errorMessage) });
    } finally {
      busy.current = false;
    }
  };

  const start = async (url: string, launch: boolean, id: string | null) => {
    const stripped = stripTracking(url);
    try {
      // The link as it is made by default: without its tracking parameters, which can make a
      // link too long that is not too long without them.
      checkDestination(stripped.url);
    } catch (error) {
      setView({ kind: "invalid", url, message: (error as Error).message });
      return;
    }
    const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    if (me.domains.some((d) => d.hostname === hostname)) {
      setView({ kind: "short_link", url });
      return;
    }
    const domains = shareDomains(me.domains, active);
    if (domains.length === 0) {
      setView({ kind: "no_role" });
      return;
    }
    setView({ kind: "loading" });
    let sites: SiteItem[];
    try {
      sites = await loadEditorSites();
    } catch (error) {
      setView({ kind: "load_failed", message: errorMessage(error), url, launch, id });
      return;
    }
    const place = sharePlace(hostname, domains, sites);
    if (!place) {
      setView({ kind: "no_role" });
      return;
    }
    const plan: Plan = { url, ...place, stripped, payloadId: id };
    // At once: a link of another site, from a share that the browser started or that the person
    // typed here, that this page did not make before.
    if (!place.site && launch && !(id && sharedPayloadUsed(id))) {
      await make(plan, true, null, null);
      return;
    }
    setView({ kind: "ask", plan });
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const payload: SharePayload | null = readSharedPayload();
    if (!payload) {
      setView({ kind: "paste" });
      return;
    }
    if (!payload.url) {
      clearSharedPayload();
      setView({ kind: "no_link", text: payload.text });
      return;
    }
    void start(payload.url, payload.launch, payload.id);
  }, []);

  const again = () => {
    clearSharedPayload();
    setView({ kind: "paste" });
    focusSoon("share-url");
  };

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Share to CLCK" />
      <ShareBody
        view={view}
        onPaste={(url) => void start(url, true, null)}
        onMake={make}
        onRetryLoad={(v) => void start(v.url, v.launch, v.id)}
        onAnother={again}
        onDone={() => {
          clearSharedPayload();
          route("/admin/links");
        }}
      />
    </section>
  );
}

function ShareBody(props: {
  view: View;
  onPaste: (url: string) => void;
  onMake: (plan: Plan, strip: boolean, templateId: number | null, name: string | null) => void;
  onRetryLoad: (view: Extract<View, { kind: "load_failed" }>) => void;
  onAnother: () => void;
  onDone: () => void;
}) {
  const { view } = props;
  switch (view.kind) {
    case "paste":
      return <PasteForm onSubmit={props.onPaste} />;
    case "loading":
      return <p class="muted">Loading…</p>;
    case "no_link":
      return (
        <div class="card stack-sm">
          <p class="error-text" role="alert">
            No link was found in what you shared.
          </p>
          {view.text ? (
            <p class="muted">
              You shared: <span class="final-url">{view.text}</span>
            </p>
          ) : null}
          <AnotherButton onClick={props.onAnother} />
        </div>
      );
    case "invalid":
      return (
        <div class="card stack-sm">
          <p class="error-text" role="alert">
            {view.message}
          </p>
          <p class="final-url">{view.url}</p>
          <AnotherButton onClick={props.onAnother} />
        </div>
      );
    case "short_link":
      return (
        <div class="card stack-sm">
          <p role="status">This is a short link of CLCK already. Nothing was made.</p>
          <p class="final-url">{view.url}</p>
          <div class="cluster">
            <CopyButton text={view.url} label="Copy link" />
            <AnotherButton onClick={props.onAnother} />
          </div>
        </div>
      );
    case "no_role":
      return (
        <p class="note">
          Your role does not allow you to make links. Ask the owner for the Editor role on a domain.
        </p>
      );
    case "load_failed":
      return (
        <div class="card stack-sm">
          <p class="error-text" role="alert">
            {view.message}
          </p>
          <div>
            <button type="button" class="button primary" onClick={() => props.onRetryLoad(view)}>
              Try again
            </button>
          </div>
        </div>
      );
    case "ask":
      return <AskCard key={view.plan.url} plan={view.plan} onMake={props.onMake} />;
    case "making":
      return <p class="muted">Making the short link…</p>;
    case "make_failed":
      return (
        <div class="stack">
          <p class="error-text" role="alert">
            {view.message}
          </p>
          <AskCard plan={view.plan} onMake={props.onMake} />
        </div>
      );
    case "made":
      return <MadeCard view={view} onAnother={props.onAnother} onDone={props.onDone} />;
  }
}

function AnotherButton(props: { onClick: () => void }) {
  return (
    <div>
      <button type="button" class="button" onClick={props.onClick}>
        Shorten another link
      </button>
    </div>
  );
}

/** A link typed or pasted here: on a computer, and on an iPhone, which has no share target. */
function PasteForm(props: { onSubmit: (url: string) => void }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      class="card stack-sm"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const value = url.trim();
        if (!value) {
          setError("Paste a link.");
          focusSoon("share-url");
          return;
        }
        setError(null);
        props.onSubmit(value);
      }}
    >
      <p>
        On Android, share a link from any app and choose CLCK. CLCK removes its tracking parameters,
        makes a short link, and copies it. A link of one of your sites gets the UTM template of the
        site, if you want it. Set up your sites on the UTM templates screen.
      </p>
      <Field id="share-url" label="Link" error={error}>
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
      <div>
        <button type="submit" class="button primary">
          Clean and shorten
        </button>
      </div>
    </form>
  );
}

/** The names that a link loses, or that it has none. */
function RemovedNote(props: { stripped: Stripped }) {
  const names = props.stripped.removed;
  if (names.length === 0) return <p class="muted">This link has no tracking parameters.</p>;
  return (
    <p class="muted">
      Tracking parameters: <code>{names.join(", ")}</code>
    </p>
  );
}

/**
 * The choice before a link is made: for a link of one of the user's sites (remove the tracking
 * parameters, and the UTM template of the site), and for a share that a page opened.
 */
function AskCard(props: {
  plan: Plan;
  onMake: (plan: Plan, strip: boolean, templateId: number | null, name: string | null) => void;
}) {
  const { plan } = props;
  const { site } = plan;
  const hasTracking = plan.stripped.removed.length > 0;
  const [strip, setStrip] = useState(true);
  const [templateId, setTemplateId] = useState(site?.template_id ? String(site.template_id) : "");
  const [templates, setTemplates] = useState<TemplateItem[] | null>(null);

  useEffect(() => {
    if (!site) return;
    let live = true;
    loadTemplates(plan.domain.id)
      .then((r) => {
        if (live) setTemplates(r.templates);
      })
      .catch(() => {
        if (live) setTemplates([]);
      });
    return () => {
      live = false;
    };
  }, [site, plan.domain.id]);

  const chosen = templates?.find((t) => String(t.id) === templateId) ?? null;

  return (
    <form
      class="card stack"
      aria-labelledby="share-ask-title"
      onSubmit={(e) => {
        e.preventDefault();
        const id = templateId ? Number(templateId) : null;
        props.onMake(plan, hasTracking && strip, id, chosen?.name ?? site?.template_name ?? null);
      }}
    >
      <h2 id="share-ask-title">
        {site ? `A link of your site ${site.host}` : "Make a short link of this link?"}
      </h2>
      <p class="final-url">{plan.url}</p>
      <RemovedNote stripped={plan.stripped} />
      {hasTracking ? (
        <label class="choice">
          <input
            type="checkbox"
            checked={strip}
            onChange={(e) => setStrip((e.currentTarget as HTMLInputElement).checked)}
          />
          Remove the tracking parameters
        </label>
      ) : null}
      {site ? (
        <Field
          id="share-template"
          label="UTM template"
          hint="Its UTM values go on the short link. Your site's template comes first."
        >
          {(aria) => (
            <select
              {...aria}
              class="select"
              value={templateId}
              onChange={(e) => setTemplateId((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">None</option>
              {(templates ?? siteTemplateOnly(site)).map((t) => (
                <option key={t.id} value={String(t.id)}>
                  {t.name}
                  {t.id === site.template_id ? " (your site's template)" : ""}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {chosen && utmLines(chosen.utm).length > 0 ? (
        <p class="muted">
          Adds <code>{utmLines(chosen.utm).join(", ")}</code>
        </p>
      ) : null}
      <p class="muted">The short link is made on {plan.domain.hostname}.</p>
      <div>
        <button type="submit" class="button primary">
          Shorten and copy
        </button>
      </div>
    </form>
  );
}

/** Until the templates are read: the site's own template, so the select shows it at once. */
function siteTemplateOnly(site: SiteItem): Pick<TemplateItem, "id" | "name">[] {
  return site.template_id && site.template_name
    ? [{ id: site.template_id, name: site.template_name }]
    : [];
}

function canShare(): boolean {
  return typeof globalThis.navigator?.share === "function";
}

/** The short link that was made, with "Copy" and, where the browser has it, "Share". */
function MadeCard(props: {
  view: Extract<View, { kind: "made" }>;
  onAnother: () => void;
  onDone: () => void;
}) {
  const { link, plan, strip, template } = props.view;
  const [copied, setCopied] = useState(props.view.copied);

  // The browser may refuse a copy without a tap (a share opens the app without one). Try again
  // one time when the page gets the focus, and else the person selects "Copy".
  useEffect(() => {
    if (copied) return;
    focusSoon("share-copy");
    let done = false;
    const retry = () => {
      if (done || document.visibilityState !== "visible") return;
      done = true;
      void copyWhenReady(Promise.resolve(link.short_url)).then((ok) => {
        if (ok) setCopied(true);
      });
    };
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [copied, link.short_url]);

  return (
    <section class="card stack" aria-labelledby="share-made-title">
      <h2 id="share-made-title">Short link made</h2>
      <p>
        {copied
          ? `Copied ${shortText(link.short_url)} to the clipboard.`
          : `Made ${shortText(link.short_url)}. Select Copy to copy it.`}
      </p>
      <div class="field">
        <label for="share-short">Short link</label>
        <input
          id="share-short"
          class="input share-short-url"
          type="text"
          readOnly
          value={link.short_url}
          {...codeInputProps}
        />
      </div>
      <div class="cluster">
        <CopyButtonWithId text={link.short_url} onCopied={() => setCopied(true)} />
        {canShare() ? (
          <button
            type="button"
            class="button"
            onClick={() => {
              navigator.share({ url: link.short_url }).catch(() => {});
            }}
          >
            Share
          </button>
        ) : null}
      </div>
      <dl class="stack-sm">
        <div>
          <dt class="muted">Goes to</dt>
          <dd class="final-url">{link.destination}</dd>
        </div>
        <div>
          <dt class="muted">Tracking parameters</dt>
          <dd>
            {plan.stripped.removed.length === 0
              ? "None"
              : `${strip ? "Removed" : "Kept"}: ${plan.stripped.removed.join(", ")}`}
          </dd>
        </div>
        {template ? (
          <div>
            <dt class="muted">UTM template</dt>
            <dd>{template}</dd>
          </div>
        ) : null}
      </dl>
      <div class="cluster">
        <a class="button" href={`/admin/links/${link.id}/stats`}>
          Link analytics
        </a>
        <button type="button" class="button" onClick={props.onAnother}>
          Shorten another link
        </button>
        <button type="button" class="button primary" onClick={props.onDone}>
          Done
        </button>
      </div>
    </section>
  );
}

/** "Copy" with a fixed ID, so the screen can move the focus to it. */
function CopyButtonWithId(props: { text: string; onCopied: () => void }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      id="share-copy"
      type="button"
      class="button primary"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(props.text);
          setState("copied");
          props.onCopied();
        } catch {
          setState("failed");
        }
      }}
    >
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy did not work" : "Copy"}
      </span>
    </button>
  );
}
