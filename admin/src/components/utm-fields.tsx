import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  normalizeUtm,
  normalizeUtmValue,
  UTM_FIELDS,
  type Utm,
  UtmError,
  type UtmField,
  type UtmInput,
} from "../../../shared/utm";
import { apiFetch } from "../api/client";
import { codeInputProps } from "./forms";

/**
 * The five UTM fields and the custom parameters (spec section 12), for the new-link form
 * and the template form. The text that a person types stays as typed in the fields. What
 * goes to the API is trimmed and lowercase, and a note says so before the save.
 */

export interface ExtraRow {
  key: string;
  value: string;
}

export type UtmDraft = Record<UtmField, string> & { extra: ExtraRow[] };

export function emptyDraft(): UtmDraft {
  return { source: "", medium: "", campaign: "", term: "", content: "", extra: [] };
}

export function draftFromUtm(utm: Utm): UtmDraft {
  return {
    source: utm.source ?? "",
    medium: utm.medium ?? "",
    campaign: utm.campaign ?? "",
    term: utm.term ?? "",
    content: utm.content ?? "",
    extra: Object.entries(utm.extra).map(([key, value]) => ({ key, value })),
  };
}

/** True when no field has a value. */
export function draftIsEmpty(d: UtmDraft): boolean {
  return (
    UTM_FIELDS.every((f) => d[f].trim() === "") &&
    d.extra.every((r) => r.key.trim() === "" && r.value.trim() === "")
  );
}

/**
 * The values for the API: trimmed and lowercase, an empty field as null. A custom parameter
 * row with no name and no value is left out. Call `checkDraft()` first: this function does
 * not check the rules.
 */
export function draftInput(d: UtmDraft): UtmInput & { extra: Record<string, string> } {
  const extra: Record<string, string> = {};
  for (const row of d.extra) {
    const key = row.key.trim().toLowerCase();
    const value = normalizeUtmValue(row.value) ?? "";
    if (key === "" && value === "") continue;
    extra[key] = value;
  }
  return {
    source: normalizeUtmValue(d.source),
    medium: normalizeUtmValue(d.medium),
    campaign: normalizeUtmValue(d.campaign),
    term: normalizeUtmValue(d.term),
    content: normalizeUtmValue(d.content),
    extra,
  };
}

export type DraftCheck = { ok: true; utm: Utm } | { ok: false; id: string; message: string };

/** The ID of the input of a field name of shared/utm.ts (`utm.source`, `utm.extra`). */
export function utmInputId(idPrefix: string, field: string, d: UtmDraft): string {
  const f = field.replace(/^utm\./, "");
  if ((UTM_FIELDS as readonly string[]).includes(f)) return `${idPrefix}-${f}`;
  const row = d.extra.findIndex((r) => r.key.trim() !== "" || r.value.trim() !== "");
  return row >= 0 ? `${idPrefix}-extra-key-${row}` : `${idPrefix}-add-extra`;
}

/**
 * The UTM rules of shared/utm.ts, with the ID of the input that has the problem. A custom
 * parameter needs a name and a value, and each name can be there one time.
 */
export function checkDraft(d: UtmDraft, idPrefix: string): DraftCheck {
  const seen = new Set<string>();
  for (const [i, row] of d.extra.entries()) {
    const key = row.key.trim().toLowerCase();
    const value = row.value.trim();
    if (key === "" && value === "") continue;
    if (key === "") {
      return {
        ok: false,
        id: `${idPrefix}-extra-key-${i}`,
        message: "Type a name for each custom parameter.",
      };
    }
    if (value === "") {
      return {
        ok: false,
        id: `${idPrefix}-extra-value-${i}`,
        message: `The custom parameter ${key} needs a value.`,
      };
    }
    if (seen.has(key)) {
      return {
        ok: false,
        id: `${idPrefix}-extra-key-${i}`,
        message: `The custom parameter ${key} is there two times. Each name can be there one time.`,
      };
    }
    seen.add(key);
  }
  try {
    return { ok: true, utm: normalizeUtm(draftInput(d)) };
  } catch (e) {
    if (e instanceof UtmError) {
      return { ok: false, id: utmInputId(idPrefix, e.field, d), message: e.message };
    }
    throw e;
  }
}

/** "utm_source “Bluesky” will be saved as “bluesky”." for each value with capitals. */
export function lowercaseNotes(d: UtmDraft): string[] {
  const notes: string[] = [];
  for (const f of UTM_FIELDS) {
    const raw = d[f].trim();
    if (raw && raw !== raw.toLowerCase()) {
      notes.push(`utm_${f} “${raw}” will be saved as “${raw.toLowerCase()}”.`);
    }
  }
  for (const row of d.extra) {
    const name = row.key.trim();
    if (name && name !== name.toLowerCase()) {
      notes.push(`The name “${name}” will be saved as “${name.toLowerCase()}”.`);
    }
    const raw = row.value.trim();
    if (raw && raw !== raw.toLowerCase()) {
      notes.push(`${name || "The parameter"} “${raw}” will be saved as “${raw.toLowerCase()}”.`);
    }
  }
  return notes;
}

export type UtmSuggestions = Partial<Record<UtmField, string[]>>;

/** The values used before on the domain, for each UTM field (the Phase 1 route). */
export function useUtmSuggestions(domainId: number | null, enabled: boolean): UtmSuggestions {
  const [suggestions, setSuggestions] = useState<UtmSuggestions>({});
  useEffect(() => {
    if (!enabled || domainId === null) return;
    let live = true;
    for (const field of UTM_FIELDS) {
      apiFetch<{ values: string[] }>(`/domains/${domainId}/utm-values?field=${field}`)
        .then((r) => {
          if (live) setSuggestions((s) => ({ ...s, [field]: r.values }));
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [domainId, enabled]);
  return suggestions;
}

/** The error below a field. Its ID is `<input id>-error`. */
export function FieldError(props: { id: string; error: string | undefined }) {
  if (!props.error) return null;
  return (
    <p id={`${props.id}-error`} class="error-text">
      <span class="visually-hidden">Error: </span>
      {props.error}
    </p>
  );
}

/** The `aria-describedby` of an input: the hints, and the error while it shows. */
export function describedBy(
  id: string,
  errors: Record<string, string>,
  ...hints: (string | null | undefined)[]
): string | undefined {
  const ids = [...hints, errors[id] ? `${id}-error` : null].filter(Boolean);
  return ids.length > 0 ? ids.join(" ") : undefined;
}

/**
 * utm_source, utm_medium, utm_campaign, utm_term, utm_content, and custom parameters. The
 * input IDs are `<idPrefix>-source` … and `<idPrefix>-extra-key-<n>`, so an error summary
 * can link to them. `errors` is keyed by input ID.
 */
export function UtmFields(props: {
  idPrefix: string;
  draft: UtmDraft;
  onChange: (draft: UtmDraft) => void;
  suggestions: UtmSuggestions;
  errors: Record<string, string>;
  /** Text above the fields. Each field names it in its description. */
  hint?: ComponentChildren;
}) {
  const { idPrefix: p, draft, onChange, errors } = props;
  const hintId = props.hint ? `${p}-hint` : null;
  const notes = lowercaseNotes(draft);
  const setRow = (i: number, patch: Partial<ExtraRow>) =>
    onChange({ ...draft, extra: draft.extra.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <div class="stack">
      {props.hint ? (
        <div id={hintId ?? undefined} class="hint">
          {props.hint}
        </div>
      ) : null}
      <div class="grid-2">
        {UTM_FIELDS.map((f) => {
          const id = `${p}-${f}`;
          return (
            <div class="field" key={f}>
              <label for={id}>utm_{f}</label>
              <input
                id={id}
                {...codeInputProps}
                class="input"
                type="text"
                list={`${id}-list`}
                autocomplete="off"
                maxLength={200}
                aria-describedby={describedBy(id, errors, hintId)}
                aria-invalid={errors[id] ? "true" : "false"}
                value={draft[f]}
                onInput={(e) =>
                  onChange({ ...draft, [f]: (e.currentTarget as HTMLInputElement).value })
                }
              />
              <datalist id={`${id}-list`}>
                {(props.suggestions[f] ?? []).map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
              <FieldError id={id} error={errors[id]} />
            </div>
          );
        })}
      </div>
      <fieldset class="stack-sm">
        <legend>Custom parameters</legend>
        {draft.extra.map((row, i) => {
          const keyId = `${p}-extra-key-${i}`;
          const valueId = `${p}-extra-value-${i}`;
          return (
            <div class="stack-sm" key={i}>
              <div class="cluster">
                <label class="visually-hidden" for={keyId}>
                  Parameter name {i + 1}
                </label>
                <input
                  id={keyId}
                  {...codeInputProps}
                  class="input grow-1"
                  type="text"
                  placeholder="name"
                  maxLength={50}
                  autocomplete="off"
                  aria-describedby={describedBy(keyId, errors, hintId)}
                  aria-invalid={errors[keyId] ? "true" : "false"}
                  value={row.key}
                  onInput={(e) => setRow(i, { key: (e.currentTarget as HTMLInputElement).value })}
                />
                <label class="visually-hidden" for={valueId}>
                  Parameter value {i + 1}
                </label>
                <input
                  id={valueId}
                  {...codeInputProps}
                  class="input grow-1"
                  type="text"
                  placeholder="value"
                  maxLength={200}
                  autocomplete="off"
                  aria-describedby={describedBy(valueId, errors, hintId)}
                  aria-invalid={errors[valueId] ? "true" : "false"}
                  value={row.value}
                  onInput={(e) => setRow(i, { value: (e.currentTarget as HTMLInputElement).value })}
                />
                <button
                  type="button"
                  class="button small"
                  onClick={() =>
                    onChange({ ...draft, extra: draft.extra.filter((_, j) => j !== i) })
                  }
                >
                  Remove<span class="visually-hidden"> parameter {i + 1}</span>
                </button>
              </div>
              <FieldError id={keyId} error={errors[keyId]} />
              <FieldError id={valueId} error={errors[valueId]} />
            </div>
          );
        })}
        <div>
          <button
            id={`${p}-add-extra`}
            type="button"
            class="button small"
            aria-describedby={describedBy(`${p}-add-extra`, errors)}
            onClick={() => onChange({ ...draft, extra: [...draft.extra, { key: "", value: "" }] })}
          >
            Add a custom parameter
          </button>
          <FieldError id={`${p}-add-extra`} error={errors[`${p}-add-extra`]} />
        </div>
      </fieldset>
      <div aria-live="polite">
        {notes.length > 0 ? (
          <ul class="note small note-list">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
