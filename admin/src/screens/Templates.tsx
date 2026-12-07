import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { checkChannel } from "../../../shared/channels";
import { checkTemplate } from "../../../shared/templates";
import { normalizeSiteHost, SITE_HOST_TEXT } from "../../../shared/tracking";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { ChannelPicker, channelBoxId } from "../components/channel-picker";
import { ConfirmDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { TableWrap } from "../components/table";
import {
  checkDraft,
  describedBy,
  draftFromUtm,
  draftInput,
  emptyDraft,
  FieldError,
  type UtmDraft,
  UtmFields,
  type UtmSuggestions,
  useUtmSuggestions,
  utmInputId,
} from "../components/utm-fields";
import { focusSoon } from "../focus";
import { type DomainInfo, useApp } from "../state";
import {
  type ChannelItem,
  channelUtmText,
  loadSites,
  loadTemplates,
  type SiteItem,
  type TemplateItem,
  type TemplatesAndChannels,
  utmLines,
} from "../templates";

/**
 * UTM templates and channels of the active domain (docs/plan-phase-3.md, Task 6). No mockup:
 * cards in the style of Domains.dc.html. Every member reads them. Editors and the owner
 * change them (Q88). A change here changes no link that exists (Q75).
 */
export function Templates() {
  const { domain, canEditLinks } = useApp();
  if (!domain) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title="UTM templates" />
        <p class="note">
          Choose a domain in the sidebar to see its UTM templates and channels. "All domains" is
          read only.
        </p>
      </section>
    );
  }
  return <DomainTemplates key={domain.id} domain={domain} canEdit={canEditLinks} />;
}

function DomainTemplates(props: { domain: DomainInfo; canEdit: boolean }) {
  const { domain, canEdit } = props;
  const [data, setData] = useState<(TemplatesAndChannels & { sites: SiteItem[] }) | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const suggestions = useUtmSuggestions(domain.id, canEdit);

  const load = useCallback(async () => {
    try {
      const [templates, sites] = await Promise.all([
        loadTemplates(domain.id),
        loadSites(domain.id),
      ]);
      setData({ ...templates, sites });
      setFailed(null);
    } catch (error) {
      setFailed(errorMessage(error));
    }
  }, [domain.id]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section class="stack" aria-labelledby="page-title">
      <div class="page-header">
        <div class="stack-sm">
          <PageHeading title="UTM templates" />
          <span class="muted small">
            {domain.hostname}
            {domain.role === "viewer" ? " · viewer, read only" : ""}
          </span>
        </div>
      </div>
      <p>
        A template fills in the UTM values of a new link. A channel makes one more link for a place
        where you share it, for example Bluesky, with its own <code>utm_source</code> and{" "}
        <code>utm_medium</code>. A change here changes no link that exists.
      </p>
      {canEdit ? null : (
        <p class="note">
          Your role on {domain.hostname} is Viewer. You can see its templates and channels, but not
          change them.
        </p>
      )}
      {failed ? (
        <p class="error-text" role="alert">
          {failed}
        </p>
      ) : null}
      {data ? (
        <>
          <ChannelsCard
            domain={domain}
            channels={data.channels}
            canEdit={canEdit}
            suggestions={suggestions}
            reload={load}
          />
          <TemplatesCard
            domain={domain}
            templates={data.templates}
            channels={data.channels}
            canEdit={canEdit}
            suggestions={suggestions}
            reload={load}
          />
          <SitesCard
            domain={domain}
            sites={data.sites}
            templates={data.templates}
            canEdit={canEdit}
            reload={load}
          />
        </>
      ) : failed ? null : (
        <p class="muted">Loading…</p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Channels                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const CHANNEL_FIELD_IDS: Record<string, string> = {
  key: "channel-key",
  name: "channel-name",
  source: "channel-source",
  medium: "channel-medium",
  suffix: "channel-suffix",
};

/** The form field of a channel error code of the server (src/links/templates.ts). */
function channelFieldFor(code: string): string | null {
  if (code === "invalid_channel_key" || code === "channel_key_taken") return "channel-key";
  if (code === "field_not_changeable") return "channel-key";
  if (code === "invalid_channel_name") return "channel-name";
  if (code === "invalid_channel_source") return "channel-source";
  if (code === "invalid_channel_medium") return "channel-medium";
  if (code === "invalid_channel_suffix" || code === "channel_suffix_taken") return "channel-suffix";
  return null;
}

/** A key made from a channel name: "Print / QR" gives "print-qr". */
export function keyFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 30)
    .replace(/-+$/, "");
}

function ChannelsCard(props: {
  domain: DomainInfo;
  channels: ChannelItem[];
  canEdit: boolean;
  suggestions: UtmSuggestions;
  reload: () => Promise<void>;
}) {
  const { toast } = useApp();
  const { domain, channels, canEdit } = props;
  const [editing, setEditing] = useState<ChannelItem | null>(null);
  const [toDelete, setToDelete] = useState<ChannelItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const addSuggested = async () => {
    setBusy(true);
    setFailed(null);
    try {
      const r = await apiFetch<{ added: string[] }>(`/domains/${domain.id}/channels/suggested`, {
        body: {},
      });
      await props.reload();
      toast(
        r.added.length === 1
          ? "Added 1 suggested channel."
          : `Added ${r.added.length} suggested channels.`,
      );
    } catch (error) {
      setFailed(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const c = toDelete;
    setToDelete(null);
    if (!c) return;
    try {
      await apiFetch(`/domains/${domain.id}/channels/${encodeURIComponent(c.key)}`, {
        method: "DELETE",
      });
      if (editing?.key === c.key) setEditing(null);
      await props.reload();
      toast(`Deleted the channel ${c.name}.`);
      focusSoon("channel-list", "channels-title");
    } catch (error) {
      toast(errorMessage(error), "error");
    }
  };

  return (
    <section class="card stack" aria-labelledby="channels-title">
      <h2 id="channels-title" tabIndex={-1}>
        Channels
      </h2>
      <p class="muted">
        A channel link gets the channel's <code>utm_source</code> and <code>utm_medium</code>, and
        the slug of its main link with the slug ending, for example <code>spring-sale-bs</code>.
      </p>
      {channels.length > 0 ? (
        <TableWrap label="Channel list" id="channel-list">
          <table class="settings-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key</th>
                <th scope="col">utm_source / utm_medium</th>
                <th scope="col">Slug ending</th>
                {canEdit ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {channels.map((c) => (
                <tr key={c.key}>
                  <td>
                    <strong>{c.name}</strong>
                  </td>
                  <td>
                    <code>{c.key}</code>
                  </td>
                  <td>
                    <code>{channelUtmText(c)}</code>
                  </td>
                  <td>
                    <code>-{c.suffix}</code>
                  </td>
                  {canEdit ? (
                    <td>
                      <div class="cluster">
                        <button
                          id={`channel-edit-${c.key}`}
                          type="button"
                          class="button small"
                          aria-pressed={editing?.key === c.key ? "true" : "false"}
                          onClick={() => {
                            setEditing(c);
                            focusSoon("channel-name");
                          }}
                        >
                          Edit<span class="visually-hidden"> {c.name}</span>
                        </button>
                        <button
                          type="button"
                          class="button small danger"
                          onClick={() => setToDelete(c)}
                        >
                          Delete<span class="visually-hidden"> {c.name}</span>
                        </button>
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <p class="muted">This domain has no channels yet.</p>
      )}
      {canEdit && channels.length === 0 ? (
        <div class="stack-sm">
          <p>
            Add six suggested channels at once: Bluesky, Mastodon, Newsletter, LinkedIn, Threads,
            and Print / QR. You can change or delete each one later.
          </p>
          <div>
            <button
              type="button"
              class="button"
              onClick={addSuggested}
              aria-disabled={busy ? "true" : undefined}
            >
              Add suggested channels
            </button>
          </div>
        </div>
      ) : null}
      {failed ? (
        <p class="error-text" role="alert">
          {failed}
        </p>
      ) : null}
      {canEdit ? (
        <ChannelForm
          key={editing?.key ?? "new"}
          domain={domain}
          editing={editing}
          suggestions={props.suggestions}
          onSaved={async (saved, added) => {
            const key = editing?.key ?? null;
            setEditing(null);
            await props.reload();
            toast(added ? `Added the channel ${saved.name}.` : `Saved the channel ${saved.name}.`);
            if (key) focusSoon(`channel-edit-${key}`);
          }}
          onCancel={() => {
            const key = editing?.key ?? null;
            setEditing(null);
            if (key) focusSoon(`channel-edit-${key}`);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete the channel ${toDelete?.name ?? ""}?`}
        confirmLabel="Delete channel"
        danger
        onConfirm={remove}
        onClose={() => setToDelete(null)}
      >
        <p>
          Links that exist stay as they are, also its channel links. Templates stop listing this
          channel.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function ChannelForm(props: {
  domain: DomainInfo;
  editing: ChannelItem | null;
  suggestions: UtmSuggestions;
  onSaved: (channel: ChannelItem, added: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const e = props.editing;
  const [name, setName] = useState(e?.name ?? "");
  const [key, setKey] = useState(e?.key ?? "");
  const keyTyped = useRef(e !== null);
  const [source, setSource] = useState(e?.source ?? "");
  const [medium, setMedium] = useState(e?.medium ?? "");
  const [suffix, setSuffix] = useState(e?.suffix ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  const fail = (field: string | null, message: string) => {
    setErrors(field ? { [field]: message } : {});
    setProblems([{ field, message }]);
  };

  const submit = async (ev: Event) => {
    ev.preventDefault();
    if (busy) return;
    setErrors({});
    setProblems([]);
    const check = checkChannel({
      key: e ? e.key : key.trim(),
      name,
      source,
      medium: medium.trim() === "" ? null : medium,
      suffix: suffix.trim(),
    });
    if (!check.ok) {
      fail(CHANNEL_FIELD_IDS[check.field] ?? null, check.message);
      return;
    }
    const c = check.channel;
    // Source and medium are lowercase now (shared/channels.ts). The key never changes.
    const fields = { name: c.name, source: c.source, medium: c.medium, suffix: c.suffix };
    setBusy(true);
    try {
      const res = e
        ? await apiFetch<{ channel: ChannelItem }>(
            `/domains/${props.domain.id}/channels/${encodeURIComponent(e.key)}`,
            { method: "PATCH", body: fields },
          )
        : await apiFetch<{ channel: ChannelItem }>(`/domains/${props.domain.id}/channels`, {
            body: { key: c.key, ...fields },
          });
      if (!e) {
        setName("");
        setKey("");
        keyTyped.current = false;
        setSource("");
        setMedium("");
        setSuffix("");
      }
      await props.onSaved(res.channel, !e);
    } catch (error) {
      fail(error instanceof ApiError ? channelFieldFor(error.code) : null, errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const titleId = "channel-form-title";
  const lowerNote = (label: string, value: string) => {
    const v = value.trim();
    return v && v !== v.toLowerCase()
      ? `${label} “${v}” will be saved as “${v.toLowerCase()}”.`
      : null;
  };
  const notes = [lowerNote("utm_source", source), lowerNote("utm_medium", medium)].filter(Boolean);

  return (
    <form class="stack" onSubmit={submit} noValidate aria-labelledby={titleId}>
      <h3 id={titleId}>{e ? `Edit the channel ${e.name}` : "Add a channel"}</h3>
      <ErrorSummary problems={problems} />
      {e ? <p class="hint">Links that exist do not change.</p> : null}
      <div class="grid-2 fields-end">
        <div class="field">
          <label for="channel-name">Name</label>
          <span id="channel-name-hint" class="hint">
            What the admin shows, for example Bluesky.
          </span>
          <input
            id="channel-name"
            class="input"
            type="text"
            maxLength={80}
            autocomplete="off"
            aria-describedby={describedBy("channel-name", errors, "channel-name-hint")}
            aria-invalid={errors["channel-name"] ? "true" : "false"}
            value={name}
            onInput={(ev) => {
              const v = (ev.currentTarget as HTMLInputElement).value;
              setName(v);
              // A new channel's key follows its name until the key is typed.
              if (!keyTyped.current) setKey(keyFromName(v));
            }}
          />
          <FieldError id="channel-name" error={errors["channel-name"]} />
        </div>
        <div class="field">
          <label for="channel-key">Key</label>
          <span id="channel-key-hint" class="hint">
            {e
              ? "The key cannot change. EmDash uses it in the external keys of channel links."
              : "Lowercase letters, digits, and hyphens. It never changes: EmDash uses it in the external keys of channel links."}
          </span>
          <input
            id="channel-key"
            {...codeInputProps}
            class="input"
            type="text"
            maxLength={30}
            autocomplete="off"
            readOnly={e !== null}
            aria-describedby={describedBy("channel-key", errors, "channel-key-hint")}
            aria-invalid={errors["channel-key"] ? "true" : "false"}
            value={key}
            onInput={(ev) => {
              keyTyped.current = true;
              setKey((ev.currentTarget as HTMLInputElement).value);
            }}
          />
          <FieldError id="channel-key" error={errors["channel-key"]} />
        </div>
        <div class="field">
          <label for="channel-source">utm_source</label>
          <span id="channel-source-hint" class="hint">
            Required. Made lowercase.
          </span>
          <input
            id="channel-source"
            {...codeInputProps}
            class="input"
            type="text"
            list="channel-source-list"
            maxLength={200}
            autocomplete="off"
            aria-describedby={describedBy("channel-source", errors, "channel-source-hint")}
            aria-invalid={errors["channel-source"] ? "true" : "false"}
            value={source}
            onInput={(ev) => setSource((ev.currentTarget as HTMLInputElement).value)}
          />
          <datalist id="channel-source-list">
            {(props.suggestions.source ?? []).map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
          <FieldError id="channel-source" error={errors["channel-source"]} />
        </div>
        <div class="field">
          <label for="channel-medium">utm_medium (optional)</label>
          <span id="channel-medium-hint" class="hint">
            Without it, a channel link keeps the utm_medium of its main link.
          </span>
          <input
            id="channel-medium"
            {...codeInputProps}
            class="input"
            type="text"
            list="channel-medium-list"
            maxLength={200}
            autocomplete="off"
            aria-describedby={describedBy("channel-medium", errors, "channel-medium-hint")}
            aria-invalid={errors["channel-medium"] ? "true" : "false"}
            value={medium}
            onInput={(ev) => setMedium((ev.currentTarget as HTMLInputElement).value)}
          />
          <datalist id="channel-medium-list">
            {(props.suggestions.medium ?? []).map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
          <FieldError id="channel-medium" error={errors["channel-medium"]} />
        </div>
        <div class="field">
          <label for="channel-suffix">Slug ending</label>
          <span id="channel-suffix-hint" class="hint">
            1 to 10 lowercase letters and digits. With <code>bs</code>, the channel link of{" "}
            <code>spring-sale</code> is <code>spring-sale-bs</code>.
          </span>
          <input
            id="channel-suffix"
            {...codeInputProps}
            class="input"
            type="text"
            maxLength={10}
            autocomplete="off"
            aria-describedby={describedBy("channel-suffix", errors, "channel-suffix-hint")}
            aria-invalid={errors["channel-suffix"] ? "true" : "false"}
            value={suffix}
            onInput={(ev) => setSuffix((ev.currentTarget as HTMLInputElement).value)}
          />
          <FieldError id="channel-suffix" error={errors["channel-suffix"]} />
        </div>
      </div>
      <div aria-live="polite">
        {notes.length > 0 ? (
          <ul class="note small note-list">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
      </div>
      <div class="cluster">
        <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
          {e ? "Save channel" : "Add channel"}
        </button>
        {e ? (
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Templates                                                                                    */
/* ------------------------------------------------------------------------------------------ */

function TemplatesCard(props: {
  domain: DomainInfo;
  templates: TemplateItem[];
  channels: ChannelItem[];
  canEdit: boolean;
  suggestions: UtmSuggestions;
  reload: () => Promise<void>;
}) {
  const { toast } = useApp();
  const { domain, templates, channels, canEdit } = props;
  const [editing, setEditing] = useState<TemplateItem | null>(null);
  const [toDelete, setToDelete] = useState<TemplateItem | null>(null);
  const names = new Map(channels.map((c) => [c.key, c.name]));

  const remove = async () => {
    const t = toDelete;
    setToDelete(null);
    if (!t) return;
    try {
      await apiFetch(`/domains/${domain.id}/utm-templates/${t.id}`, { method: "DELETE" });
      if (editing?.id === t.id) setEditing(null);
      await props.reload();
      toast(`Deleted the template ${t.name}.`);
      focusSoon("template-list", "templates-title");
    } catch (error) {
      toast(errorMessage(error), "error");
    }
  };

  return (
    <section class="card stack" aria-labelledby="templates-title">
      <h2 id="templates-title" tabIndex={-1}>
        Templates
      </h2>
      <p class="muted">
        Choose a template in the new-link form. Its values are copied into the new link, and its
        channels are selected there.
      </p>
      {templates.length > 0 ? (
        <TableWrap label="Template list" id="template-list">
          <table class="settings-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">UTM values</th>
                <th scope="col">Channels</th>
                {canEdit ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {templates.map((t) => {
                const lines = utmLines(t.utm);
                return (
                  <tr key={t.id}>
                    <td>
                      <strong>{t.name}</strong>
                    </td>
                    <td>
                      {lines.length > 0 ? (
                        <ul class="plain-list">
                          {lines.map((l) => (
                            <li key={l}>
                              <code>{l}</code>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span class="muted">None</span>
                      )}
                    </td>
                    <td>
                      {t.channels.length > 0 ? (
                        t.channels.map((k) => names.get(k) ?? k).join(", ")
                      ) : (
                        <span class="muted">None</span>
                      )}
                    </td>
                    {canEdit ? (
                      <td>
                        <div class="cluster">
                          <button
                            id={`template-edit-${t.id}`}
                            type="button"
                            class="button small"
                            aria-pressed={editing?.id === t.id ? "true" : "false"}
                            onClick={() => {
                              setEditing(t);
                              focusSoon("template-name");
                            }}
                          >
                            Edit<span class="visually-hidden"> {t.name}</span>
                          </button>
                          <button
                            type="button"
                            class="button small danger"
                            onClick={() => setToDelete(t)}
                          >
                            Delete<span class="visually-hidden"> {t.name}</span>
                          </button>
                        </div>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <p class="muted">This domain has no templates yet.</p>
      )}
      {canEdit ? (
        <TemplateForm
          key={editing?.id ?? "new"}
          domain={domain}
          editing={editing}
          channels={channels}
          suggestions={props.suggestions}
          onSaved={async (saved, added) => {
            const id = editing?.id ?? null;
            setEditing(null);
            await props.reload();
            toast(
              added ? `Added the template ${saved.name}.` : `Saved the template ${saved.name}.`,
            );
            if (id !== null) focusSoon(`template-edit-${id}`);
          }}
          onCancel={() => {
            const id = editing?.id ?? null;
            setEditing(null);
            if (id !== null) focusSoon(`template-edit-${id}`);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete the template ${toDelete?.name ?? ""}?`}
        confirmLabel="Delete template"
        danger
        onConfirm={remove}
        onClose={() => setToDelete(null)}
      >
        <p>Links that were made with it stay as they are.</p>
      </ConfirmDialog>
    </section>
  );
}

/** The form field of a template error code of the server (src/links/templates.ts). */
function templateFieldFor(code: string, draft: UtmDraft, channels: ChannelItem[]): string | null {
  if (code === "invalid_template_name" || code === "template_name_taken") return "template-name";
  if (code === "invalid_utm") return utmInputId("template-utm", "utm.source", draft);
  if (code === "invalid_template_channels" && channels[0]) {
    return channelBoxId("template-channel", channels[0].key);
  }
  return null;
}

function TemplateForm(props: {
  domain: DomainInfo;
  editing: TemplateItem | null;
  channels: ChannelItem[];
  suggestions: UtmSuggestions;
  onSaved: (template: TemplateItem, added: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const e = props.editing;
  const [name, setName] = useState(e?.name ?? "");
  const [draft, setDraft] = useState<UtmDraft>(() => (e ? draftFromUtm(e.utm) : emptyDraft()));
  const [selected, setSelected] = useState<string[]>(e?.channels ?? []);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const channelError =
    props.channels[0] && errors[channelBoxId("template-channel", props.channels[0].key)];

  const fail = (field: string | null, message: string) => {
    setErrors(field ? { [field]: message } : {});
    setProblems([{ field, message }]);
  };

  const submit = async (ev: Event) => {
    ev.preventDefault();
    if (busy) return;
    setErrors({});
    setProblems([]);
    const rows = checkDraft(draft, "template-utm");
    if (!rows.ok) {
      fail(rows.id, rows.message);
      return;
    }
    const check = checkTemplate({ name, utm: draftInput(draft), channels: selected });
    if (!check.ok) {
      const field =
        check.field === "name"
          ? "template-name"
          : check.field === "channels"
            ? (templateFieldFor("invalid_template_channels", draft, props.channels) ?? null)
            : utmInputId("template-utm", check.field, draft);
      fail(field, check.message);
      return;
    }
    const t = check.template;
    // The values are lowercase now. `utm` sends every field, so a change replaces them all.
    const body = { name: t.name, utm: t.utm, channels: t.channels };
    setBusy(true);
    try {
      const res = e
        ? await apiFetch<{ template: TemplateItem }>(
            `/domains/${props.domain.id}/utm-templates/${e.id}`,
            { method: "PATCH", body },
          )
        : await apiFetch<{ template: TemplateItem }>(`/domains/${props.domain.id}/utm-templates`, {
            body,
          });
      if (!e) {
        setName("");
        setDraft(emptyDraft());
        setSelected([]);
      }
      await props.onSaved(res.template, !e);
    } catch (error) {
      fail(
        error instanceof ApiError ? templateFieldFor(error.code, draft, props.channels) : null,
        errorMessage(error),
      );
    } finally {
      setBusy(false);
    }
  };

  const titleId = "template-form-title";
  return (
    <form class="stack" onSubmit={submit} noValidate aria-labelledby={titleId}>
      <h3 id={titleId}>{e ? `Edit the template ${e.name}` : "Add a template"}</h3>
      <ErrorSummary problems={problems} />
      {e ? <p class="hint">Links that were made with this template do not change.</p> : null}
      <div class="field">
        <label for="template-name">Name</label>
        <span id="template-name-hint" class="hint">
          For example: Article launch. Each template of the domain has its own name.
        </span>
        <input
          id="template-name"
          class="input"
          type="text"
          maxLength={80}
          autocomplete="off"
          aria-describedby={describedBy("template-name", errors, "template-name-hint")}
          aria-invalid={errors["template-name"] ? "true" : "false"}
          value={name}
          onInput={(ev) => setName((ev.currentTarget as HTMLInputElement).value)}
        />
        <FieldError id="template-name" error={errors["template-name"]} />
      </div>
      <UtmFields
        idPrefix="template-utm"
        draft={draft}
        onChange={setDraft}
        suggestions={props.suggestions}
        errors={errors}
        hint={
          <>
            Type <code>{"{slug}"}</code> to use the slug of the link. For example, utm_campaign{" "}
            <code>{"{slug}"}</code> gives the link <code>spring-sale</code> the campaign{" "}
            <code>spring-sale</code>. Values are made lowercase.
          </>
        }
      />
      <ChannelPicker
        idPrefix="template-channel"
        legend="Channels"
        hint="The new-link form selects these channels when you choose this template."
        channels={props.channels}
        selected={selected}
        onChange={setSelected}
        error={channelError || undefined}
        empty={<p class="muted small">This domain has no channels yet. Add them above.</p>}
      />
      <div class="cluster">
        <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
          {e ? "Save template" : "Add template"}
        </button>
        {e ? (
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Your sites (Share to CLCK)                                                                   */
/* ------------------------------------------------------------------------------------------ */

/** The form field of a site error code of the server (src/links/sites.ts). */
function siteFieldFor(code: string): string | null {
  if (code === "invalid_site_host" || code === "site_taken" || code === "site_is_clck_domain") {
    return "site-host";
  }
  if (code === "unknown_template") return "site-template";
  return null;
}

/**
 * "Your sites" (docs/spec.md section 12, "Share to CLCK"): the sites of the user on this
 * domain. A link of such a site that is shared to the installed app gets the choice to remove
 * its tracking parameters and to take the site's UTM template. A link of any other site loses
 * its tracking parameters at once. A site covers its subdomains.
 */
function SitesCard(props: {
  domain: DomainInfo;
  sites: SiteItem[];
  templates: TemplateItem[];
  canEdit: boolean;
  reload: () => Promise<void>;
}) {
  const { toast } = useApp();
  const { domain, sites, templates, canEdit } = props;
  const [editing, setEditing] = useState<SiteItem | null>(null);
  const [toDelete, setToDelete] = useState<SiteItem | null>(null);

  const remove = async () => {
    const site = toDelete;
    setToDelete(null);
    if (!site) return;
    try {
      await apiFetch(`/domains/${domain.id}/sites/${encodeURIComponent(site.host)}`, {
        method: "DELETE",
      });
      if (editing?.host === site.host) setEditing(null);
      await props.reload();
      toast(`Deleted the site ${site.host}.`);
      focusSoon("site-list", "sites-title");
    } catch (error) {
      toast(errorMessage(error), "error");
    }
  };

  return (
    <section class="card stack" aria-labelledby="sites-title">
      <h2 id="sites-title" tabIndex={-1}>
        Your sites
      </h2>
      <p class="muted">
        For "Share to CLCK" in the installed app on Android. When you share a link of one of your
        sites, CLCK asks if it removes the tracking parameters, and adds the UTM values of the
        site's template. A link of any other site loses its tracking parameters at once. A site
        covers its subdomains: <code>example.com</code> covers <code>www.example.com</code>.
      </p>
      {sites.length > 0 ? (
        <TableWrap label="Site list" id="site-list">
          <table class="settings-table">
            <thead>
              <tr>
                <th scope="col">Site</th>
                <th scope="col">UTM template</th>
                {canEdit ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {sites.map((site) => (
                <tr key={site.host}>
                  <td>
                    <strong>{site.host}</strong>
                  </td>
                  <td>
                    {site.template_name ?? <span class="muted">None: remove tracking only</span>}
                  </td>
                  {canEdit ? (
                    <td>
                      <div class="cluster">
                        <button
                          id={`site-edit-${site.host}`}
                          type="button"
                          class="button small"
                          aria-pressed={editing?.host === site.host ? "true" : "false"}
                          onClick={() => {
                            setEditing(site);
                            focusSoon("site-template");
                          }}
                        >
                          Edit<span class="visually-hidden"> {site.host}</span>
                        </button>
                        <button
                          type="button"
                          class="button small danger"
                          onClick={() => setToDelete(site)}
                        >
                          Delete<span class="visually-hidden"> {site.host}</span>
                        </button>
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <p class="muted">This domain has no sites yet.</p>
      )}
      {canEdit ? (
        <SiteForm
          key={editing?.host ?? "new"}
          domain={domain}
          editing={editing}
          templates={templates}
          onSaved={async (saved, added) => {
            const host = editing?.host ?? null;
            setEditing(null);
            await props.reload();
            toast(added ? `Added the site ${saved.host}.` : `Saved the site ${saved.host}.`);
            if (host) focusSoon(`site-edit-${host}`);
          }}
          onCancel={() => {
            const host = editing?.host ?? null;
            setEditing(null);
            if (host) focusSoon(`site-edit-${host}`);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={toDelete !== null}
        title={`Delete the site ${toDelete?.host ?? ""}?`}
        confirmLabel="Delete site"
        danger
        onConfirm={remove}
        onClose={() => setToDelete(null)}
      >
        <p>
          Links that exist stay as they are. A shared link of this site then loses its tracking
          parameters at once, as for any other site.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function SiteForm(props: {
  domain: DomainInfo;
  editing: SiteItem | null;
  templates: TemplateItem[];
  onSaved: (site: SiteItem, added: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const e = props.editing;
  const [host, setHost] = useState(e?.host ?? "");
  const [templateId, setTemplateId] = useState(e?.template_id ? String(e.template_id) : "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  const fail = (field: string | null, message: string) => {
    setErrors(field ? { [field]: message } : {});
    setProblems([{ field, message }]);
  };

  const submit = async (ev: Event) => {
    ev.preventDefault();
    if (busy) return;
    setErrors({});
    setProblems([]);
    const template_id = templateId ? Number(templateId) : null;
    let normalized: string | null = e?.host ?? null;
    if (!e) {
      normalized = normalizeSiteHost(host);
      if (normalized === null) {
        fail("site-host", SITE_HOST_TEXT);
        return;
      }
    }
    setBusy(true);
    try {
      const res = e
        ? await apiFetch<{ site: SiteItem }>(
            `/domains/${props.domain.id}/sites/${encodeURIComponent(e.host)}`,
            { method: "PATCH", body: { template_id } },
          )
        : await apiFetch<{ site: SiteItem }>(`/domains/${props.domain.id}/sites`, {
            body: { host: normalized, template_id },
          });
      if (!e) {
        setHost("");
        setTemplateId("");
      }
      await props.onSaved(res.site, !e);
    } catch (error) {
      fail(error instanceof ApiError ? siteFieldFor(error.code) : null, errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const titleId = "site-form-title";
  return (
    <form class="stack" onSubmit={submit} noValidate aria-labelledby={titleId}>
      <h3 id={titleId}>{e ? `Edit the site ${e.host}` : "Add a site"}</h3>
      <ErrorSummary problems={problems} />
      {e ? null : (
        <div class="field">
          <label for="site-host">Site</label>
          <span id="site-host-hint" class="hint">
            For example: example.com. It covers its subdomains too. To change a site, delete it and
            add the new one.
          </span>
          <input
            id="site-host"
            {...codeInputProps}
            class="input"
            type="text"
            inputmode="url"
            maxLength={300}
            autocomplete="off"
            aria-describedby={describedBy("site-host", errors, "site-host-hint")}
            aria-invalid={errors["site-host"] ? "true" : "false"}
            value={host}
            onInput={(ev) => setHost((ev.currentTarget as HTMLInputElement).value)}
          />
          <FieldError id="site-host" error={errors["site-host"]} />
        </div>
      )}
      <div class="field">
        <label for="site-template">UTM template for shared links</label>
        <span id="site-template-hint" class="hint">
          "None" removes the tracking parameters only. Add templates above.
        </span>
        <select
          id="site-template"
          class="select"
          aria-describedby={describedBy("site-template", errors, "site-template-hint")}
          aria-invalid={errors["site-template"] ? "true" : "false"}
          value={templateId}
          onChange={(ev) => setTemplateId((ev.currentTarget as HTMLSelectElement).value)}
        >
          <option value="">None: remove tracking only</option>
          {props.templates.map((t) => (
            <option key={t.id} value={String(t.id)}>
              {t.name}
            </option>
          ))}
        </select>
        <FieldError id="site-template" error={errors["site-template"]} />
      </div>
      <div class="cluster">
        <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
          {e ? "Save site" : "Add site"}
        </button>
        {e ? (
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
