import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { buildDestination } from "../../../shared/build-url";
import { SLUG_PROBLEM_TEXT, slugProblem } from "../../../shared/slug";
import { normalizeUtmValue, UTM_FIELDS, type UtmField } from "../../../shared/utm";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { type LinkItem, shortBase } from "../links";
import { useApp } from "../state";

interface ExtraRow {
  key: string;
  value: string;
}

type SlugState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok" }
  | { state: "bad"; message: string };

/** Which form field a server error code belongs to. */
function fieldFor(code: string): string | null {
  if (code.startsWith("slug_")) return "slug";
  if (code === "invalid_destination") return "destination";
  if (code === "invalid_utm") return "utm-source";
  if (code === "invalid_tag") return "tags";
  return null;
}

/** New link and edit (Create.dc.html, Phase 1 parts). */
export function LinkForm(props: { id?: number }) {
  const { me, domain, canEditLinks, toast } = useApp();
  const { route } = useLocation();
  const editing = props.id !== undefined;
  const [loaded, setLoaded] = useState(!editing);
  const [destination, setDestination] = useState("");
  const [slugMode, setSlugMode] = useState<"random" | "custom">("random");
  const [slug, setSlug] = useState("");
  const [slugState, setSlugState] = useState<SlugState>({ state: "idle" });
  const [title, setTitle] = useState("");
  const [utmMode, setUtmMode] = useState<"none" | "manual">("none");
  const [utm, setUtm] = useState<Record<UtmField, string>>({
    source: "",
    medium: "",
    campaign: "",
    term: "",
    content: "",
  });
  const [extra, setExtra] = useState<ExtraRow[]>([]);
  const [status, setStatus] = useState<number>(domain?.defaultStatus ?? 301);
  const [queryMode, setQueryMode] = useState<"pass" | "drop">("pass");
  const [tags, setTags] = useState("");
  const [note, setNote] = useState("");
  const [suggestions, setSuggestions] = useState<Partial<Record<UtmField, string[]>>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const checkTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Edit: load the link.
  useEffect(() => {
    if (!editing || !domain) return;
    apiFetch<{ link: LinkItem }>(`/domains/${domain.id}/links/${props.id}`)
      .then(({ link }) => {
        setDestination(link.destination);
        setSlug(link.slug);
        setTitle(link.title ?? "");
        setStatus(link.status_code);
        setQueryMode(link.query_mode);
        setTags(link.tags.join(", "));
        setNote(link.note ?? "");
        const hasUtm =
          UTM_FIELDS.some((f) => link.utm[f]) || Object.keys(link.utm.extra).length > 0;
        setUtmMode(hasUtm ? "manual" : "none");
        setUtm({
          source: link.utm.source ?? "",
          medium: link.utm.medium ?? "",
          campaign: link.utm.campaign ?? "",
          term: link.utm.term ?? "",
          content: link.utm.content ?? "",
        });
        setExtra(Object.entries(link.utm.extra).map(([key, value]) => ({ key, value })));
        setLoaded(true);
      })
      .catch((error) => setProblems([{ field: null, message: errorMessage(error) }]));
  }, [editing, domain?.id, props.id]);

  // Suggestions: values used before on this domain.
  useEffect(() => {
    if (utmMode !== "manual" || !domain) return;
    for (const field of UTM_FIELDS) {
      apiFetch<{ values: string[] }>(`/domains/${domain.id}/utm-values?field=${field}`)
        .then((r) => setSuggestions((s) => ({ ...s, [field]: r.values })))
        .catch(() => {});
    }
  }, [utmMode, domain?.id]);

  // Slug: "Available", or the reason it is not.
  useEffect(() => {
    clearTimeout(checkTimer.current);
    if (editing || slugMode !== "custom" || !domain) {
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
  }, [slug, slugMode, domain?.id, editing]);

  const normalizedUtm = useMemo(() => {
    const extraObj: Record<string, string> = {};
    for (const row of extra) {
      const k = row.key.trim().toLowerCase();
      const v = normalizeUtmValue(row.value);
      if (k && v) extraObj[k] = v;
    }
    return {
      source: normalizeUtmValue(utm.source),
      medium: normalizeUtmValue(utm.medium),
      campaign: normalizeUtmValue(utm.campaign),
      term: normalizeUtmValue(utm.term),
      content: normalizeUtmValue(utm.content),
      extra: extraObj,
    };
  }, [utm, extra]);

  const lowercaseNotes = useMemo(() => {
    if (utmMode !== "manual") return [];
    const notes: string[] = [];
    for (const f of UTM_FIELDS) {
      const raw = utm[f].trim();
      if (raw && raw !== raw.toLowerCase())
        notes.push(`utm_${f} “${raw}” will be saved as “${raw.toLowerCase()}”.`);
    }
    for (const row of extra) {
      const raw = row.value.trim();
      if (raw && raw !== raw.toLowerCase())
        notes.push(
          `${row.key || "The parameter"} “${raw}” will be saved as “${raw.toLowerCase()}”.`,
        );
    }
    return notes;
  }, [utm, extra, utmMode]);

  const preview = useMemo(() => {
    try {
      const noUtm = {
        source: null,
        medium: null,
        campaign: null,
        term: null,
        content: null,
        extra: {},
      };
      return buildDestination(
        new URL(destination.trim()).href,
        queryMode,
        utmMode === "manual" ? normalizedUtm : noUtm,
        "",
      );
    } catch {
      return null;
    }
  }, [destination, queryMode, utmMode, normalizedUtm]);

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

  const base = shortBase(me, domain.hostname);

  const submit = async (e: Event) => {
    e.preventDefault();
    const found: Record<string, string> = {};
    if (!destination.trim()) found.destination = "Type the destination URL.";
    if (!editing && slugMode === "custom" && !slug.trim())
      found.slug = "Type a slug, or choose Random.";
    if (!editing && slugMode === "custom" && slugState.state === "bad")
      found.slug = slugState.message;
    setErrors(found);
    if (Object.keys(found).length > 0) {
      setProblems(Object.entries(found).map(([field, message]) => ({ field, message })));
      return;
    }
    const body: Record<string, unknown> = {
      destination: destination.trim(),
      title: title.trim() || null,
      tags: tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      utm:
        utmMode === "manual"
          ? normalizedUtm
          : { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
      status_code: status,
      query_mode: queryMode,
      note: note.trim() || null,
    };
    if (!editing && slugMode === "custom") body.slug = slug.trim();
    setBusy(true);
    setProblems([]);
    try {
      const res = editing
        ? await apiFetch<{ link: LinkItem }>(`/domains/${domain.id}/links/${props.id}`, {
            method: "PATCH",
            body,
          })
        : await apiFetch<{ link: LinkItem }>(`/domains/${domain.id}/links`, { body });
      toast(editing ? `Saved ${res.link.short_url}` : `Made ${res.link.short_url}`);
      route("/admin/links");
    } catch (error) {
      const field = error instanceof ApiError ? fieldFor(error.code) : null;
      if (field) setErrors({ [field]: errorMessage(error) });
      setProblems([{ field, message: errorMessage(error) }]);
    } finally {
      setBusy(false);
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
      <form class="stack" onSubmit={submit} noValidate>
        <div class="card stack">
          <h2>Destination</h2>
          <Field id="destination" label="Long URL" error={errors.destination}>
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
              <label class="choice">
                <input
                  type="radio"
                  name="utm-mode"
                  checked={utmMode === "none"}
                  onChange={() => setUtmMode("none")}
                />
                None
              </label>
              <label class="choice">
                <input
                  type="radio"
                  name="utm-mode"
                  checked={utmMode === "manual"}
                  onChange={() => setUtmMode("manual")}
                />
                Manual
              </label>
            </div>
          </fieldset>
          {utmMode === "manual" ? (
            <>
              <p class="hint">
                Fields suggest values you used before on this domain. Values are made lowercase.
              </p>
              <div class="grid-2">
                {UTM_FIELDS.map((f) => (
                  <div class="field" key={f}>
                    <label for={`utm-${f}`}>utm_{f}</label>
                    <input
                      id={`utm-${f}`}
                      {...codeInputProps}
                      class="input"
                      type="text"
                      list={`utm-${f}-list`}
                      autocomplete="off"
                      maxLength={200}
                      aria-invalid={errors[`utm-${f}`] ? "true" : "false"}
                      value={utm[f]}
                      onInput={(e) =>
                        setUtm({ ...utm, [f]: (e.currentTarget as HTMLInputElement).value })
                      }
                    />
                    <datalist id={`utm-${f}-list`}>
                      {(suggestions[f] ?? []).map((v) => (
                        <option key={v} value={v} />
                      ))}
                    </datalist>
                  </div>
                ))}
              </div>
              <fieldset class="stack-sm">
                <legend>Custom parameters</legend>
                {extra.map((row, i) => (
                  <div class="cluster" key={i}>
                    <label class="visually-hidden" for={`extra-key-${i}`}>
                      Parameter name {i + 1}
                    </label>
                    <input
                      id={`extra-key-${i}`}
                      {...codeInputProps}
                      class="input grow-1"
                      type="text"
                      placeholder="name"
                      value={row.key}
                      onInput={(e) =>
                        setExtra(
                          extra.map((r, j) =>
                            j === i
                              ? { ...r, key: (e.currentTarget as HTMLInputElement).value }
                              : r,
                          ),
                        )
                      }
                    />
                    <label class="visually-hidden" for={`extra-value-${i}`}>
                      Parameter value {i + 1}
                    </label>
                    <input
                      id={`extra-value-${i}`}
                      {...codeInputProps}
                      class="input grow-1"
                      type="text"
                      placeholder="value"
                      value={row.value}
                      onInput={(e) =>
                        setExtra(
                          extra.map((r, j) =>
                            j === i
                              ? { ...r, value: (e.currentTarget as HTMLInputElement).value }
                              : r,
                          ),
                        )
                      }
                    />
                    <button
                      type="button"
                      class="button small"
                      onClick={() => setExtra(extra.filter((_, j) => j !== i))}
                    >
                      Remove<span class="visually-hidden"> parameter {i + 1}</span>
                    </button>
                  </div>
                ))}
                <div>
                  <button
                    type="button"
                    class="button small"
                    onClick={() => setExtra([...extra, { key: "", value: "" }])}
                  >
                    Add a custom parameter
                  </button>
                </div>
              </fieldset>
              <div aria-live="polite">
                {lowercaseNotes.length > 0 ? (
                  <ul class="note small">
                    {lowercaseNotes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </>
          ) : null}
        </div>

        <div class="card stack">
          <h2>Redirect rules</h2>
          <fieldset>
            <legend>Status code</legend>
            <div class="choices">
              {(status === 307 || status === 308 ? [301, 302, status] : [301, 302]).map((code) => (
                <label class="choice" key={code}>
                  <input
                    type="radio"
                    name="status"
                    checked={status === code}
                    onChange={() => setStatus(code)}
                  />
                  {code === 301 ? "301 Permanent" : code === 302 ? "302 Temporary" : String(code)}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Query string</legend>
            <div class="choices">
              <label class="choice">
                <input
                  type="radio"
                  name="query"
                  checked={queryMode === "pass"}
                  onChange={() => setQueryMode("pass")}
                />
                Pass through, link UTMs win
              </label>
              <label class="choice">
                <input
                  type="radio"
                  name="query"
                  checked={queryMode === "drop"}
                  onChange={() => setQueryMode("drop")}
                />
                Drop
              </label>
            </div>
          </fieldset>
        </div>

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

        {preview ? (
          <div class="card stack-sm">
            <h2>Final URL</h2>
            <p class="small muted">
              Where the short link sends visitors (without their own query string):
            </p>
            <p class="secret">{preview}</p>
          </div>
        ) : null}

        <div class="cluster">
          <button type="submit" class="button primary" disabled={busy}>
            {editing ? "Save link" : "Create link"}
          </button>
          <a class="button" href="/admin/links">
            Cancel
          </a>
        </div>
      </form>
    </section>
  );
}
