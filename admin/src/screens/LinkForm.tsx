import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { CHANNELS_PER_REQUEST_MAX } from "../../../shared/channels";
import { channelSlug, channelSlugProblem } from "../../../shared/link-rules";
import { normalizeSlug, SLUG_PROBLEM_TEXT, slugProblem } from "../../../shared/slug";
import { applyTemplate, checkTemplate } from "../../../shared/templates";
import { UTM_FIELDS, type Utm } from "../../../shared/utm";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { ChannelPicker, channelBoxId } from "../components/channel-picker";
import {
  DestinationCheck,
  FlaggedWarning,
  refusalText,
  SafetyRefusal,
} from "../components/destination-check";
import { FormDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { QrCode } from "../components/qr";
import {
  newRules,
  RedirectRules,
  type RulesDraft,
  type RulesOriginal,
  rulesBody,
  rulesErrorProblem,
  rulesFromLink,
} from "../components/redirect-rules";
import { isTargetingError } from "../components/targeting-editor";
import {
  checkDraft,
  draftFromUtm,
  draftInput,
  emptyDraft,
  type UtmDraft,
  UtmFields,
  useUtmSuggestions,
} from "../components/utm-fields";
import {
  checksOn,
  type LinkItem,
  type MadeLinks,
  makeLinksMessage,
  type PasswordLock,
  type PreviewLink,
  previewLinks,
  shortBase,
} from "../links";
import { type DomainInfo, useApp } from "../state";
import {
  loadTemplates,
  type TemplateItem,
  type TemplatesAndChannels,
  utmLines,
} from "../templates";

type SlugState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok" }
  | { state: "bad"; message: string };

/** The three UTM modes of spec section 12. An edit has None and Manual only. */
type UtmMode = "none" | "template" | "manual";

const NO_UTM: Utm = {
  source: null,
  medium: null,
  campaign: null,
  term: null,
  content: null,
  extra: {},
};

const CHANNEL_PREFIX = "channel";

/** The group of a link that is edited: how many other links share its destination. */
interface GroupInfo {
  others: number;
}

/** Which form field a server error code belongs to. */
function fieldFor(
  code: string,
  ctx: { customSlug: boolean; utmMode: UtmMode; firstChannel: string | null },
): string | null {
  if (code.startsWith("slug_")) return ctx.customSlug ? "slug" : null;
  if (code === "invalid_destination") return "destination";
  if (code === "invalid_utm") return ctx.utmMode === "manual" ? "utm-source" : null;
  if (code === "invalid_tag") return "tags";
  if (code === "unknown_template") return "template";
  if (code === "unknown_channel") return ctx.firstChannel;
  // Safe Browsing refused the destination (Q115). A rule or a variant has its own field.
  if (code === "unsafe_destination") return "destination";
  return null;
}

/**
 * New link and edit (Create.dc.html within Phase 4). Three UTM modes: None, From template,
 * and Manual (an edit has None and Manual: a template is applied when a link is made).
 * With a template or manual values, a link can also get one link for each channel (Q73).
 * "Links to create" shows every link that the server makes, from the same rules. "Redirect
 * rules" has the status code, the query string, the expiry, the click limit, the password,
 * the preview page, path passthrough, and targeting (components/redirect-rules.tsx).
 */
export function LinkForm(props: { id?: number }) {
  const { domain, canEditLinks } = useApp();
  const editing = props.id !== undefined;

  if (!domain) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title={editing ? "Edit link" : "New link"} />
        <p>Choose a domain in the sidebar first. "All domains" is read only.</p>
      </section>
    );
  }

  if (!canEditLinks) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title={editing ? "Edit link" : "New link"} />
        <p>
          Your role on {domain.hostname} is Viewer. You can see its links and reports, but not
          change them.
        </p>
        <a class="button" href="/admin/links">
          Back to links
        </a>
      </section>
    );
  }

  return <LinkFormFor key={`${domain.id}:${props.id ?? "new"}`} domain={domain} id={props.id} />;
}

function LinkFormFor(props: { domain: DomainInfo; id?: number | undefined }) {
  const { me, toast, handoff, setHandoff } = useApp();
  const { domain } = props;
  const { route } = useLocation();
  const editing = props.id !== undefined;
  const [loaded, setLoaded] = useState(!editing);
  const [destination, setDestination] = useState("");
  const [slugMode, setSlugMode] = useState<"random" | "custom">("random");
  const [slug, setSlug] = useState("");
  const [slugState, setSlugState] = useState<SlugState>({ state: "idle" });
  const [title, setTitle] = useState("");
  const [utmMode, setUtmMode] = useState<UtmMode>("none");
  const [templateId, setTemplateId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [draft, setDraft] = useState<UtmDraft>(emptyDraft);
  const [rules, setRules] = useState<RulesDraft>(() => newRules(domain.defaultStatus));
  // The rules of the stored link (an edit): a rule that did not change is not sent.
  const [original, setOriginal] = useState<RulesOriginal | null>(null);
  const [lock, setLock] = useState<PasswordLock | null>(null);
  const [tags, setTags] = useState("");
  const [note, setNote] = useState("");
  const [group, setGroup] = useState<GroupInfo | null>(null);
  const [data, setData] = useState<TemplatesAndChannels | null>(null);
  const [dataFailed, setDataFailed] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  // The link as it is saved, for its stored checks (health and Safe Browsing).
  const [saved, setSaved] = useState<LinkItem | null>(null);
  // Goes up when the server says that the link changed: the form reads the link again.
  const [stale, setStale] = useState(0);
  // A save that Safe Browsing refused (422): the threat type, or "" without one.
  const [refused, setRefused] = useState<string | null>(null);
  const checkTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suggestions = useUtmSuggestions(domain.id, utmMode === "manual");

  // Edit: load the link, and the size of its group.
  useEffect(() => {
    if (!editing) return;
    apiFetch<{
      link: LinkItem;
      group: { id: number; links: LinkItem[] } | null;
      password_lock?: PasswordLock | null;
    }>(`/domains/${domain.id}/links/${props.id}`)
      .then(({ link, group: g, password_lock }) => {
        setSaved(link);
        setDestination(link.destination);
        setSlug(link.slug);
        setTitle(link.title ?? "");
        const stored = rulesFromLink(link);
        setRules(stored.draft);
        setOriginal(stored.original);
        setLock(password_lock ?? null);
        setTags(link.tags.join(", "));
        setNote(link.note ?? "");
        const hasUtm =
          UTM_FIELDS.some((f) => link.utm[f]) || Object.keys(link.utm.extra).length > 0;
        setUtmMode(hasUtm ? "manual" : "none");
        setDraft(draftFromUtm(link.utm));
        setGroup(g ? { others: g.links.filter((l) => l.id !== link.id).length } : null);
        setLoaded(true);
      })
      .catch((error) => setProblems([{ field: null, message: errorMessage(error) }]));
  }, [editing, domain.id, props.id, stale]);

  // "Shorten https://…" in the command palette: the destination comes in memory, never in
  // the address bar.
  useEffect(() => {
    if (editing || handoff?.kind !== "destination") return;
    setDestination(handoff.value);
    setHandoff(null);
  }, [editing, handoff]);

  // New link: the templates and channels of the domain.
  const loadData = async () => {
    try {
      setData(await loadTemplates(domain.id));
      setDataFailed(false);
    } catch {
      setDataFailed(true);
    }
  };
  useEffect(() => {
    if (!editing) void loadData();
  }, [editing, domain.id]);

  // Slug: "Available", or the reason it is not.
  useEffect(() => {
    clearTimeout(checkTimer.current);
    if (editing || slugMode !== "custom") {
      setSlugState({ state: "idle" });
      return;
    }
    const value = slug.trim();
    if (!value) {
      setSlugState({ state: "idle" });
      return;
    }
    const local = slugProblem(value);
    if (local) {
      setSlugState({ state: "bad", message: SLUG_PROBLEM_TEXT[local] });
      return;
    }
    setSlugState({ state: "checking" });
    // The answer for an older slug must not replace the state of the slug typed now.
    const check = new AbortController();
    checkTimer.current = setTimeout(async () => {
      try {
        const r = await apiFetch<{ available: boolean; message?: string }>(
          `/domains/${domain.id}/slug-check?slug=${encodeURIComponent(value)}`,
          { signal: check.signal },
        );
        if (check.signal.aborted) return;
        setSlugState(
          r.available ? { state: "ok" } : { state: "bad", message: r.message ?? "Not available." },
        );
      } catch {
        if (!check.signal.aborted) setSlugState({ state: "idle" });
      }
    }, 300);
    return () => {
      check.abort();
      clearTimeout(checkTimer.current);
    };
  }, [slug, slugMode, domain.id, editing]);

  const templates = data?.templates ?? [];
  const channels = data?.channels ?? [];
  const template = templates.find((t) => String(t.id) === templateId) ?? null;
  const channelsShown = !editing && (utmMode === "template" || utmMode === "manual");
  const chosen = channelsShown ? channels.filter((c) => selected.includes(c.key)) : [];
  const firstChannel = channels[0] ? channelBoxId(CHANNEL_PREFIX, channels[0].key) : null;
  const customSlug = !editing && slugMode === "custom";

  // Cheap to make, so it is made on each render: it always matches the form.
  const preview: PreviewLink[] = previewLinks({
    destination,
    slug: editing || customSlug ? slug : null,
    caseSensitive: domain.caseSensitive,
    queryMode: rules.queryMode,
    template: utmMode === "template" ? (template?.utm ?? null) : null,
    utm: utmMode === "manual" ? draftInput(draft) : null,
    channels: chosen,
  });

  const chooseTemplate = (value: string) => {
    setTemplateId(value);
    const t = templates.find((x) => String(x.id) === value);
    // The channels of the template are selected (Q75). They can be changed here.
    setSelected(t ? t.channels : []);
  };

  const changeRules = (patch: Partial<RulesDraft>) => {
    setRules((r) => ({ ...r, ...patch }));
    // A rule that moved or was removed takes the place of another: its old errors go.
    if (patch.targeting) {
      setErrors((e) =>
        Object.fromEntries(Object.entries(e).filter(([key]) => !isTargetingError(key))),
      );
    }
  };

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
    if (!destination.trim())
      list.push({ field: "destination", message: "Type the destination URL." });
    if (customSlug && !slug.trim()) {
      list.push({ field: "slug", message: "Type a slug, or choose Random." });
    } else if (customSlug && slugState.state === "bad") {
      list.push({ field: "slug", message: slugState.message });
    } else if (customSlug) {
      // The slug of a channel link must follow the slug rules too (Q74).
      const main = normalizeSlug(slug.trim(), domain.caseSensitive);
      for (const c of chosen) {
        const problem = channelSlugProblem(
          normalizeSlug(channelSlug(main, c.suffix), domain.caseSensitive),
          c.key,
        );
        if (problem) {
          list.push({ field: "slug", message: problem.message });
          break;
        }
      }
    }
    if (utmMode === "template" && !template) {
      list.push({
        // The list is there only when the domain has templates.
        field: templates.length > 0 ? "template" : null,
        message: "Choose a template, or choose None or Manual.",
      });
    }
    let utm: Utm = NO_UTM;
    if (utmMode === "manual") {
      const r = checkDraft(draft, "utm");
      if (r.ok) utm = r.utm;
      else list.push({ field: r.id, message: r.message });
    }
    if (chosen.length > CHANNELS_PER_REQUEST_MAX) {
      list.push({
        field: firstChannel,
        message: `Choose at most ${CHANNELS_PER_REQUEST_MAX} channels for one link.`,
      });
    }
    const checkedRules = rulesBody(rules, original, Date.now());
    list.push(...checkedRules.problems);
    if (list.length > 0) {
      fail(list);
      return;
    }
    setErrors({});
    const body: Record<string, unknown> = {
      destination: destination.trim(),
      title: title.trim() || null,
      tags: tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      note: note.trim() || null,
      ...checkedRules.body,
    };
    // A template is applied by the server when the link is made (Q75). Manual values are
    // lowercase now. "None" clears every value.
    if (!editing && utmMode === "template" && template) body.template = template.id;
    else body.utm = utm;
    if (chosen.length > 0) body.channels = chosen.map((c) => c.key);
    if (customSlug) body.slug = slug.trim();
    setBusy(true);
    setProblems([]);
    setRefused(null);
    try {
      if (editing) {
        const res = await apiFetch<{ link: LinkItem }>(`/domains/${domain.id}/links/${props.id}`, {
          method: "PATCH",
          body,
        });
        toast(`Saved ${res.link.short_url}`);
      } else {
        const res = await apiFetch<MadeLinks>(`/domains/${domain.id}/links`, { body });
        const more = (res.links?.length ?? 1) - 1;
        toast(
          more === 0
            ? `Made ${res.link.short_url}`
            : `Made ${res.link.short_url} and ${more} channel ${more === 1 ? "link" : "links"}.`,
        );
      }
      route("/admin/links");
    } catch (error) {
      // Safe Browsing refused a destination (422): the message at its field, and a note with
      // Google's links in the Destination card.
      const unsafe = error instanceof ApiError && error.code === "unsafe_destination";
      if (unsafe) setRefused(error.threat ?? "");
      // A rule error names its place (`targeting.rules.2.countries`): it shows at its field.
      const rule = error instanceof ApiError ? rulesErrorProblem(error, rules) : null;
      if (rule) {
        fail([unsafe ? { ...rule, message: refusalText(rule.message) } : rule]);
        return;
      }
      const message = unsafe
        ? refusalText((error as ApiError).message)
        : makeLinksMessage(error, errorMessage);
      const field =
        error instanceof ApiError
          ? fieldFor(error.code, { customSlug, utmMode, firstChannel })
          : null;
      fail([{ field, message }]);
    } finally {
      setBusy(false);
    }
  };

  // "Save as template": the manual values and the chosen channels become a template.
  const [templateName, setTemplateName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const openSave = () => {
    const r = checkDraft(draft, "utm");
    if (!r.ok) {
      fail([{ field: r.id, message: r.message }]);
      return;
    }
    setErrors({});
    setProblems([]);
    setTemplateName("");
    setSaveError(null);
    setSaveOpen(true);
  };
  const saveTemplate = async () => {
    const r = checkDraft(draft, "utm");
    if (!r.ok) return;
    const check = checkTemplate({
      name: templateName,
      utm: r.utm,
      channels: chosen.map((c) => c.key),
    });
    if (!check.ok) {
      setSaveError(check.message);
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch<{ template: TemplateItem }>(
        `/domains/${domain.id}/utm-templates`,
        {
          body: {
            name: check.template.name,
            utm: check.template.utm,
            channels: check.template.channels,
          },
        },
      );
      setSaveOpen(false);
      toast(`Saved the template ${res.template.name}.`);
      if (!editing) await loadData();
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title="Edit link" />
        <ErrorSummary problems={problems} />
        {problems.length === 0 ? <p class="muted">Loading…</p> : null}
      </section>
    );
  }

  const base = shortBase(me, domain.hostname);
  const count = preview.length;
  // The QR preview (Q91): only for a custom slug that the slug check says is available.
  const qrSlug =
    customSlug && slugState.state === "ok"
      ? normalizeSlug(slug.trim(), domain.caseSensitive)
      : null;
  const modes: [UtmMode, string][] = editing
    ? [
        ["none", "None"],
        ["manual", "Manual"],
      ]
    : [
        ["none", "None"],
        ["template", "From template"],
        ["manual", "Manual"],
      ];
  const groupHint =
    group && group.others > 0
      ? `This link shares its destination with ${group.others} other ${group.others === 1 ? "link" : "links"}. A change here changes ${group.others === 1 ? "both" : "all of them"}.`
      : undefined;

  return (
    <section class="stack" aria-labelledby="page-title">
      <div class="page-header">
        <div class="stack-sm">
          <PageHeading
            title={editing ? `Edit /${slug}` : "New link"}
            docTitle={editing ? "Edit link" : "New link"}
          />
          <span class="muted small">{domain.hostname}</span>
        </div>
        <a class="button" href="/admin/links">
          Cancel
        </a>
      </div>
      <ErrorSummary problems={problems} />
      <form class="link-form" onSubmit={submit} noValidate>
        <div class="link-form-main stack">
          <div class="card stack">
            <h2>Destination</h2>
            <Field id="destination" label="Long URL" hint={groupHint} error={errors.destination}>
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  value={destination}
                  onInput={(e) => setDestination((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
            {refused !== null ? <SafetyRefusal threat={refused || null} /> : null}
            {editing && saved ? (
              <FlaggedWarning safety={saved.safety} keySet={me.safeBrowsing === true} />
            ) : null}
            <DestinationCheck
              link={editing ? saved : null}
              domainId={domain.id}
              on={checksOn(me)}
              canQueue={editing}
              changed={editing && saved !== null && destination.trim() !== saved.destination}
              onStale={() => setStale((n) => n + 1)}
            />
            <Field id="title" label="Title (optional)">
              {(aria) => (
                <input
                  {...aria}
                  class="input"
                  type="text"
                  maxLength={200}
                  dir="auto"
                  value={title}
                  onInput={(e) => setTitle((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
          </div>

          <div class="card stack">
            <h2>Short link</h2>
            {editing ? (
              <p>
                <strong>{`${base}/${slug}`}</strong>
                <br />
                <span class="muted small">
                  The slug cannot change. Delete the link and make a new one instead.
                </span>
              </p>
            ) : (
              <>
                <fieldset>
                  <legend>Slug</legend>
                  <div class="choices">
                    <label class="choice">
                      <input
                        type="radio"
                        name="slug-mode"
                        checked={slugMode === "random"}
                        onChange={() => setSlugMode("random")}
                      />
                      Random
                    </label>
                    <label class="choice">
                      <input
                        type="radio"
                        name="slug-mode"
                        checked={slugMode === "custom"}
                        onChange={() => setSlugMode("custom")}
                      />
                      Custom
                    </label>
                  </div>
                </fieldset>
                {slugMode === "custom" ? (
                  <div class="field">
                    <label for="slug">Custom slug</label>
                    <span id="slug-hint" class="hint">
                      Letters, digits, hyphens, underscores, and dots.
                      {domain.caseSensitive
                        ? " Slugs on this domain are case-sensitive."
                        : " Made lowercase on this domain."}
                    </span>
                    <div class="input-group">
                      <span class="prefix" aria-hidden="true">
                        {domain.hostname}/
                      </span>
                      <input
                        id="slug"
                        {...codeInputProps}
                        class="input"
                        type="text"
                        maxLength={100}
                        autocomplete="off"
                        aria-describedby={`slug-hint slug-status${errors.slug ? " slug-error" : ""}`}
                        aria-invalid={errors.slug || slugState.state === "bad" ? "true" : "false"}
                        value={slug}
                        onInput={(e) => setSlug((e.currentTarget as HTMLInputElement).value)}
                      />
                    </div>
                    <p id="slug-status" aria-live="polite" class="small">
                      {slugState.state === "ok" ? <span class="status-ok">Available</span> : null}
                      {slugState.state === "checking" ? <span class="muted">Checking…</span> : null}
                      {slugState.state === "bad" ? (
                        <span class="status-bad">{slugState.message}</span>
                      ) : null}
                    </p>
                    {errors.slug ? (
                      <p id="slug-error" class="error-text">
                        <span class="visually-hidden">Error: </span>
                        {errors.slug}
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <p class="muted small">A random slug of 6 characters is made when you save.</p>
                )}
              </>
            )}
          </div>

          <div class="card stack">
            <h2>UTM parameters</h2>
            <fieldset>
              <legend class="visually-hidden">UTM mode</legend>
              <div class="choices">
                {modes.map(([mode, label]) => (
                  <label class="choice" key={mode}>
                    <input
                      type="radio"
                      name="utm-mode"
                      checked={utmMode === mode}
                      onChange={() => setUtmMode(mode)}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            {utmMode === "template" ? (
              <TemplateChoice
                templates={templates}
                failed={dataFailed}
                loading={data === null && !dataFailed}
                value={templateId}
                onChange={chooseTemplate}
                template={template}
                slug={
                  customSlug && slug.trim() && !slugProblem(slug.trim())
                    ? normalizeSlug(slug.trim(), domain.caseSensitive)
                    : null
                }
                error={errors.template}
              />
            ) : null}
            {utmMode === "manual" ? (
              <>
                <UtmFields
                  idPrefix="utm"
                  draft={draft}
                  onChange={setDraft}
                  suggestions={suggestions}
                  errors={errors}
                  hint="Fields suggest values you used before on this domain. Values are made lowercase."
                />
                <div>
                  <button type="button" class="button small" onClick={openSave}>
                    Save as template
                  </button>
                </div>
              </>
            ) : null}
            {channelsShown ? (
              <ChannelPicker
                idPrefix={CHANNEL_PREFIX}
                legend="Also make one link for each channel"
                hint="Optional. A channel link gets the channel's utm_source and utm_medium, and the slug of this link with the channel's ending."
                channels={channels}
                selected={selected}
                onChange={setSelected}
                error={firstChannel ? errors[firstChannel] : undefined}
                empty={
                  <p class="muted small">
                    This domain has no channels yet. Add them in{" "}
                    <a href="/admin/templates">UTM templates</a>.
                  </p>
                }
              />
            ) : null}
          </div>

          <RedirectRules
            draft={rules}
            onChange={changeRules}
            original={original}
            errors={errors}
            freePlan={me.freePlanValues !== false}
            announce={toast}
            lock={
              editing && original?.hasPassword && props.id !== undefined
                ? { domainId: domain.id, linkId: props.id, lock, onUnlocked: setLock }
                : null
            }
          />

          <div class="card stack">
            <h2>Organize</h2>
            <Field id="tags" label="Tags" hint="Separate tags with commas." error={errors.tags}>
              {(aria) => (
                <input
                  {...aria}
                  class="input"
                  type="text"
                  autocomplete="off"
                  value={tags}
                  onInput={(e) => setTags((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
            <Field id="note" label="Note (private)">
              {(aria) => (
                <textarea
                  {...aria}
                  class="textarea"
                  maxLength={1000}
                  dir="auto"
                  value={note}
                  onInput={(e) => setNote((e.currentTarget as HTMLTextAreaElement).value)}
                />
              )}
            </Field>
          </div>

          {editing && preview[0]?.final ? (
            <div class="card stack-sm">
              <h2>Final URL</h2>
              <p class="small muted">
                Where the short link sends visitors (without their own query string):
              </p>
              <p class="secret">{preview[0].final}</p>
            </div>
          ) : null}
        </div>

        {editing ? null : (
          <LinksToCreate
            hostname={domain.hostname}
            links={preview}
            qr={qrSlug === null ? null : { url: `${base}/${qrSlug}`, slug: qrSlug }}
          />
        )}

        <div class="link-form-actions cluster">
          <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
            {editing ? "Save link" : count === 1 ? "Create link" : `Create ${count} links`}
          </button>
          <a class="button" href="/admin/links">
            Cancel
          </a>
        </div>
      </form>

      <FormDialog
        open={saveOpen}
        title="Save as template"
        submitLabel="Save template"
        busy={saving}
        onSubmit={saveTemplate}
        onClose={() => setSaveOpen(false)}
      >
        <p>
          The template gets the UTM values of this form
          {chosen.length > 0 ? " and the channels that you chose" : ""}. Edit it later in{" "}
          <a href="/admin/templates">UTM templates</a>.
        </p>
        <Field id="save-template-name" label="Template name" error={saveError}>
          {(aria) => (
            <input
              {...aria}
              class="input"
              type="text"
              maxLength={80}
              autocomplete="off"
              autofocus
              value={templateName}
              onInput={(e) => {
                setTemplateName((e.currentTarget as HTMLInputElement).value);
                setSaveError(null);
              }}
            />
          )}
        </Field>
      </FormDialog>
    </section>
  );
}

/** "From template": the template list and the values that the new link gets. */
function TemplateChoice(props: {
  templates: TemplateItem[];
  loading: boolean;
  failed: boolean;
  value: string;
  onChange: (value: string) => void;
  template: TemplateItem | null;
  /** The slug of the link when it is known, for `{slug}`. */
  slug: string | null;
  error: string | undefined;
}) {
  if (props.loading) return <p class="muted">Loading the templates…</p>;
  if (props.failed) {
    return (
      <p class="error-text" role="alert">
        The templates did not load. Reload the page, or choose Manual.
      </p>
    );
  }
  if (props.templates.length === 0) {
    return (
      <p class="note">
        This domain has no templates yet. Add one in <a href="/admin/templates">UTM templates</a>,
        or choose Manual and select Save as template.
      </p>
    );
  }
  let lines: string[] = [];
  if (props.template) {
    try {
      lines = utmLines(applyTemplate(props.template.utm, null, props.slug ?? "{slug}"));
    } catch {
      lines = utmLines(props.template.utm);
    }
  }
  return (
    <div class="stack-sm">
      <Field id="template" label="Template" error={props.error}>
        {(aria) => (
          <select
            {...aria}
            class="select"
            value={props.value}
            onChange={(e) => props.onChange((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="">Choose a template</option>
            {props.templates.map((t) => (
              <option key={t.id} value={String(t.id)}>
                {t.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {props.template ? (
        <div class="stack-sm" aria-live="polite">
          <p class="label">The link gets these values</p>
          {lines.length > 0 ? (
            <ul class="plain-list">
              {lines.map((l) => (
                <li key={l}>
                  <code>{l}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted small">This template has no UTM values.</p>
          )}
          {props.slug === null && lines.some((l) => l.includes("{slug}")) ? (
            <p class="hint">
              <code>{"{slug}"}</code> becomes the slug of the link when you save.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The side column of a new link (Create.dc.html): "Links to create", with the short and the
 * final URL of every new link, and the QR code of the main link as a preview.
 */
function LinksToCreate(props: {
  hostname: string;
  links: PreviewLink[];
  /** The main link when its custom slug is available, or null. */
  qr: { url: string; slug: string } | null;
}) {
  const random = props.links[0]?.random ?? false;
  return (
    <aside class="link-form-side stack" aria-label="Preview">
      <section class="card stack-sm" aria-labelledby="preview-title">
        <h2 id="preview-title">Links to create</h2>
        <ul class="preview-list">
          {props.links.map((l) => (
            <li key={l.channel ?? ""} class="preview-item">
              <span class="slug">
                {props.hostname}/{l.slug}
              </span>
              <span class="small muted">{l.name ?? "Main link"}</span>
              {l.final ? (
                <code class="final-url">{l.final}</code>
              ) : (
                <span class="small muted">Type the destination to see where it goes.</span>
              )}
              {
                // The slug field shows the problems of the main link. A channel slug that
                // is too long shows only here, and on the save.
                l.problem && l.channel !== null ? <span class="error-text">{l.problem}</span> : null
              }
            </li>
          ))}
        </ul>
        {random ? (
          <p class="hint">
            <code>{"{slug}"}</code> stands for the random slug. It is made when you save.
          </p>
        ) : null}
      </section>
      <section class="card stack-sm" aria-labelledby="qr-title">
        <h2 id="qr-title">QR code</h2>
        {props.qr ? (
          // A preview: the downloads work after the save, so nobody prints a code for a
          // slug that is not saved yet (Q91).
          <QrCode mode="link" url={props.qr.url} slug={props.qr.slug} saved={false} />
        ) : (
          <p class="muted small">
            The QR code of the link shows here when you type a custom slug that is available. After
            the save, every link has its QR code in Links and in its report.
          </p>
        )}
      </section>
    </aside>
  );
}
