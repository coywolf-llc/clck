import {
  TARGET_DEVICES,
  TARGETING_RULES_MAX,
  TARGETING_VARIANTS_MAX,
  TARGETING_VARIANTS_MIN,
  TARGETING_WEIGHT_MAX,
  type Targeting,
} from "../../../shared/targeting";
import type { Device } from "../../../shared/user-agent";
import { focusSoon } from "../focus";
import { countryName } from "../reports";
import { codeInputProps, Field } from "./forms";

/**
 * The targeting editor of the link form (docs/plan-phase-4.md, Task 6, Q108): country and
 * device rules, and one A/B split of 2 to 4 variants. shared/targeting.ts checks the value,
 * the same function as on the server, so its messages show at their field.
 *
 * Every rule and variant keeps its ID: clicks store it. A new one gets a random ID that the
 * link does not have, so an ID is never given to another rule later and the reports never
 * add up the clicks of two rules (docs/setup.md, "Targeting and A/B tests").
 */

export interface RuleDraft {
  id: string;
  /** As typed: two-character codes, separated by commas or spaces. */
  countries: string;
  devices: Device[];
  destination: string;
}

export interface VariantDraft {
  id: string;
  /** As typed: a whole number from 1 to 100. */
  weight: string;
  /** Empty: the link's own destination. */
  destination: string;
}

export interface TargetingDraft {
  rules: RuleDraft[];
  split: VariantDraft[];
}

export const EMPTY_TARGETING: TargetingDraft = { rules: [], split: [] };

const DEVICE_NAMES: Record<Device, string> = {
  desktop: "Desktop",
  mobile: "Mobile",
  tablet: "Tablet",
};

/** The draft of a stored targeting value. */
export function draftFromTargeting(t: Targeting | null | undefined): TargetingDraft {
  if (!t) return EMPTY_TARGETING;
  return {
    rules: t.rules.map((r) => ({
      id: r.id,
      countries: r.countries.join(", "),
      devices: [...r.devices],
      destination: r.destination,
    })),
    split: t.split.map((v) => ({
      id: v.id,
      weight: String(v.weight),
      destination: v.destination ?? "",
    })),
  };
}

/** The IDs of a stored targeting value. */
export function targetingIds(t: Targeting | null | undefined): string[] {
  if (!t) return [];
  return [...t.rules.map((r) => r.id), ...t.split.map((v) => v.id)];
}

/** The country codes of a countries field: "de, at" gives ["DE", "AT"]. */
export function countryCodes(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((c) => c.trim().toUpperCase())
    .filter((c) => c !== "");
}

/** A weight as typed, as a number. Anything but 1 to 3 digits is NaN, which the check refuses. */
function weightOf(text: string): number {
  const t = text.trim();
  return /^\d{1,3}$/.test(t) ? Number(t) : Number.NaN;
}

/**
 * The targeting value of a draft, as the API takes it, or null for no rule and no split.
 * `checkTargeting()` checks it. An empty rule destination is left out, so the check says
 * "Type a destination URL."; an empty variant destination is the link's own (null).
 */
export function targetingInput(d: TargetingDraft): unknown {
  if (d.rules.length === 0 && d.split.length === 0) return null;
  return {
    rules: d.rules.map((r) => {
      const destination = r.destination.trim();
      return {
        id: r.id,
        countries: countryCodes(r.countries),
        devices: TARGET_DEVICES.filter((x) => r.devices.includes(x)),
        ...(destination === "" ? {} : { destination }),
      };
    }),
    split: d.split.map((v) => ({
      id: v.id,
      weight: weightOf(v.weight),
      destination: v.destination.trim() === "" ? null : v.destination.trim(),
    })),
  };
}

/**
 * The ID of the form field for a place in the targeting value (`targeting.rules.2.countries.0`
 * is `rule-2-countries`), from `checkTargeting()` or from the `field` of an API error.
 */
export function targetingFieldId(field: string, draft: TargetingDraft): string {
  const m = /^targeting\.(rules|split)\.(\d+)(?:\.([a-z_]+))?/.exec(field);
  if (m) {
    const i = Number(m[2]);
    const part = m[3];
    if (m[1] === "rules" && i < draft.rules.length) {
      if (part === "destination") return `rule-${i}-destination`;
      if (part === "devices") return `rule-${i}-devices`;
      return `rule-${i}-countries`;
    }
    if (m[1] === "split" && i < draft.split.length) {
      return part === "destination" ? `variant-${i}-destination` : `variant-${i}-weight`;
    }
  }
  if (field.startsWith("targeting.split") && draft.split.length > 0) return "variant-0-weight";
  return "targeting-add";
}

/**
 * A message of the check with the place it belongs to: "Rule 2: The destination is not a
 * valid URL." The messages of shared/targeting.ts name the rule or variant already, except
 * the destination checks of shared/link-rules.ts.
 */
export function targetingMessage(field: string, message: string): string {
  const m = /^targeting\.(rules|split)\.(\d+)/.exec(field);
  if (!m) return message;
  const name = `${m[1] === "rules" ? "Rule" : "Variant"} ${Number(m[2]) + 1}`;
  return message.startsWith(name) ? message : `${name}: ${message}`;
}

/** True when an error key belongs to the targeting editor. */
export function isTargetingError(key: string): boolean {
  return /^(rule-\d|variant-|targeting-|split-)/.test(key);
}

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A new ID of 4 characters, `r` for a rule or `v` for a variant, that the link does not have. */
export function newTargetId(prefix: "r" | "v", taken: ReadonlySet<string>): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(3));
    const id = prefix + [...bytes].map((b) => ID_CHARS[b % ID_CHARS.length]).join("");
    if (!taken.has(id)) return id;
  }
}

/** The IDs of a draft, and the IDs of the stored link, which must not be given again. */
function takenIds(d: TargetingDraft, stored: readonly string[]): Set<string> {
  return new Set([...stored, ...d.rules.map((r) => r.id), ...d.split.map((v) => v.id)]);
}

/** The share of each variant in percent, or null when a weight is not valid. */
function shares(split: VariantDraft[]): (number | null)[] {
  const weights = split.map((v) => weightOf(v.weight));
  const valid = weights.every((w) => Number.isInteger(w) && w >= 1 && w <= TARGETING_WEIGHT_MAX);
  const sum = weights.reduce((a, w) => a + w, 0);
  return weights.map((w) => (valid && sum > 0 ? Math.round((w * 100) / sum) : null));
}

/** "Germany (DE), Austria (AT)" for the codes of a countries field, or null. */
function countryList(text: string): string | null {
  const codes = countryCodes(text);
  if (codes.length === 0) return null;
  return codes
    .map((c) => {
      const name = /^[A-Z0-9]{2}$/.test(c) ? countryName(c) : null;
      return name ? `${name} (${c})` : c;
    })
    .join(", ");
}

export function TargetingEditor(props: {
  value: TargetingDraft;
  onChange: (next: TargetingDraft) => void;
  /** Errors by field ID. */
  errors: Record<string, string>;
  /** The IDs of the stored link: a new rule or variant never gets one of them. */
  storedIds: readonly string[];
  /** Says a change of the list in the polite status region of the page. */
  announce: (text: string) => void;
}) {
  const { value, onChange, errors, announce } = props;
  const { rules, split } = value;
  const rulesFull = rules.length >= TARGETING_RULES_MAX;

  const setRule = (i: number, patch: Partial<RuleDraft>) =>
    onChange({ ...value, rules: rules.map((r, k) => (k === i ? { ...r, ...patch } : r)) });
  const setVariant = (i: number, patch: Partial<VariantDraft>) =>
    onChange({ ...value, split: split.map((v, k) => (k === i ? { ...v, ...patch } : v)) });

  const addRule = () => {
    if (rulesFull) return;
    const id = newTargetId("r", takenIds(value, props.storedIds));
    onChange({ ...value, rules: [...rules, { id, countries: "", devices: [], destination: "" }] });
    focusSoon(`rule-${rules.length}-countries`);
  };

  // The rule keeps its button under the focus after a move: the button of the same name in
  // its new place (WCAG 2.4.3). A button at the end of the list stays focusable
  // (aria-disabled), so the focus never falls to the page.
  const moveRule = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= rules.length) return;
    const next = [...rules];
    [next[i], next[j]] = [next[j] as RuleDraft, next[i] as RuleDraft];
    onChange({ ...value, rules: next });
    focusSoon(`rule-${j}-${by < 0 ? "up" : "down"}`);
    announce(`Moved rule ${rules[i]?.id ?? ""} to position ${j + 1} of ${rules.length}.`);
  };

  const removeRule = (i: number) => {
    const next = rules.filter((_, k) => k !== i);
    onChange({ ...value, rules: next });
    focusSoon(next.length === 0 ? "targeting-add" : `rule-${Math.min(i, next.length - 1)}-remove`);
    announce(
      `Removed rule ${i + 1}. ${next.length === 0 ? "No rules left." : `${next.length} ${next.length === 1 ? "rule" : "rules"} left.`}`,
    );
  };

  const addSplit = () => {
    const taken = takenIds(value, props.storedIds);
    const a = newTargetId("v", taken);
    taken.add(a);
    const b = newTargetId("v", taken);
    onChange({
      ...value,
      split: [
        { id: a, weight: "50", destination: "" },
        { id: b, weight: "50", destination: "" },
      ],
    });
    // The first variant is the link's own destination. The second needs one.
    focusSoon("variant-1-destination");
  };

  const addVariant = () => {
    if (split.length >= TARGETING_VARIANTS_MAX) return;
    const id = newTargetId("v", takenIds(value, props.storedIds));
    onChange({ ...value, split: [...split, { id, weight: "50", destination: "" }] });
    focusSoon(`variant-${split.length}-destination`);
  };

  const removeVariant = (i: number) => {
    if (split.length <= TARGETING_VARIANTS_MIN) return;
    const next = split.filter((_, k) => k !== i);
    onChange({ ...value, split: next });
    focusSoon(`variant-${Math.min(i, next.length - 1)}-weight`);
    announce(`Removed variant ${i + 1}. ${next.length} variants left.`);
  };

  const removeSplit = () => {
    onChange({ ...value, split: [] });
    focusSoon("split-add");
    announce("Removed the A/B split.");
  };

  const percent = shares(split);

  return (
    <>
      <section class="stack-sm" aria-labelledby="targeting-title">
        <h3 id="targeting-title">Targeting rules</h3>
        <p class="hint">
          Send visitors to another destination by their country, their device, or both. The first
          rule that matches wins. A rule needs at least one country or one device. With both, both
          must match. Visitors that no rule matches get the A/B split, or the link's destination.
        </p>
        {rules.length > 0 ? (
          <ol class="rule-list">
            {rules.map((rule, i) => (
              <li key={rule.id} class="rule-item">
                <RuleFields
                  index={i}
                  count={rules.length}
                  rule={rule}
                  errors={errors}
                  onChange={(patch) => setRule(i, patch)}
                  onMove={(by) => moveRule(i, by)}
                  onRemove={() => removeRule(i)}
                />
              </li>
            ))}
          </ol>
        ) : null}
        <div>
          <button
            type="button"
            id="targeting-add"
            class="button small"
            aria-disabled={rulesFull ? "true" : undefined}
            aria-describedby={errors["targeting-add"] ? "targeting-add-error" : undefined}
            onClick={addRule}
          >
            Add targeting rule (country, device)
          </button>
        </div>
        {rulesFull ? (
          <p class="hint">A link can have at most {TARGETING_RULES_MAX} targeting rules.</p>
        ) : null}
        {errors["targeting-add"] ? (
          <p id="targeting-add-error" class="error-text">
            <span class="visually-hidden">Error: </span>
            {errors["targeting-add"]}
          </p>
        ) : null}
      </section>

      <section class="stack-sm" aria-labelledby="split-title">
        <h3 id="split-title">A/B split</h3>
        <p class="hint">
          Splits the visitors that no rule matches between {TARGETING_VARIANTS_MIN} to{" "}
          {TARGETING_VARIANTS_MAX} destinations, by weight. With unique visitors on, a visitor keeps
          a variant for one UTC day.
        </p>
        {split.length === 0 ? (
          <div>
            <button type="button" id="split-add" class="button small" onClick={addSplit}>
              Add A/B split
            </button>
          </div>
        ) : (
          <>
            <ol class="rule-list">
              {split.map((variant, i) => (
                <li key={variant.id} class="rule-item">
                  <fieldset class="stack-sm">
                    <legend>
                      Variant {i + 1} <span class="muted small">· ID {variant.id}</span>
                    </legend>
                    <Field
                      id={`variant-${i}-destination`}
                      label="Destination"
                      hint="Leave it empty to use the link's own destination."
                      error={errors[`variant-${i}-destination`]}
                    >
                      {(aria) => (
                        <input
                          {...aria}
                          {...codeInputProps}
                          class="input"
                          type="url"
                          inputmode="url"
                          autocomplete="off"
                          value={variant.destination}
                          onInput={(e) =>
                            setVariant(i, {
                              destination: (e.currentTarget as HTMLInputElement).value,
                            })
                          }
                        />
                      )}
                    </Field>
                    <Field
                      id={`variant-${i}-weight`}
                      label="Weight"
                      hint={`A whole number from 1 to ${TARGETING_WEIGHT_MAX}. ${
                        typeof percent[i] === "number"
                          ? `This variant gets ${percent[i]}% of the split.`
                          : "The share shows when every weight is valid."
                      }`}
                      error={errors[`variant-${i}-weight`]}
                    >
                      {(aria) => (
                        <input
                          {...aria}
                          {...codeInputProps}
                          class="input input-short"
                          type="text"
                          inputmode="numeric"
                          pattern="[0-9]*"
                          maxLength={3}
                          autocomplete="off"
                          value={variant.weight}
                          onInput={(e) =>
                            setVariant(i, { weight: (e.currentTarget as HTMLInputElement).value })
                          }
                        />
                      )}
                    </Field>
                    {split.length > TARGETING_VARIANTS_MIN ? (
                      <div>
                        <button
                          type="button"
                          id={`variant-${i}-remove`}
                          class="button small danger"
                          onClick={() => removeVariant(i)}
                        >
                          Remove<span class="visually-hidden"> variant {i + 1}</span>
                        </button>
                      </div>
                    ) : null}
                  </fieldset>
                </li>
              ))}
            </ol>
            <div class="cluster-sm">
              {split.length < TARGETING_VARIANTS_MAX ? (
                <button type="button" class="button small" onClick={addVariant}>
                  Add variant
                </button>
              ) : null}
              <button type="button" class="button small danger" onClick={removeSplit}>
                Remove the A/B split
              </button>
            </div>
          </>
        )}
      </section>
    </>
  );
}

/** The fields and buttons of one rule. */
function RuleFields(props: {
  index: number;
  count: number;
  rule: RuleDraft;
  errors: Record<string, string>;
  onChange: (patch: Partial<RuleDraft>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { index: i, rule, errors } = props;
  const n = i + 1;
  const countriesId = `rule-${i}-countries`;
  const devicesId = `rule-${i}-devices`;
  const names = countryList(rule.countries);
  const countriesError = errors[countriesId];
  const devicesError = errors[devicesId];
  const first = i === 0;
  const last = i === props.count - 1;
  return (
    <fieldset class="stack-sm">
      <legend>
        Rule {n} <span class="muted small">· ID {rule.id}</span>
      </legend>
      <div class="field">
        <label for={countriesId}>Countries</label>
        <span id={`${countriesId}-hint`} class="hint">
          Two-letter codes, separated by commas, for example DE, AT. Leave it empty for every
          country.
        </span>
        <input
          id={countriesId}
          {...codeInputProps}
          class="input"
          type="text"
          autocomplete="off"
          aria-describedby={[
            `${countriesId}-hint`,
            names ? `${countriesId}-names` : null,
            countriesError ? `${countriesId}-error` : null,
          ]
            .filter(Boolean)
            .join(" ")}
          aria-invalid={countriesError ? "true" : "false"}
          value={rule.countries}
          onInput={(e) =>
            props.onChange({ countries: (e.currentTarget as HTMLInputElement).value })
          }
        />
        {names ? (
          <p id={`${countriesId}-names`} class="hint">
            {names}
          </p>
        ) : null}
        {countriesError ? (
          <p id={`${countriesId}-error`} class="error-text">
            <span class="visually-hidden">Error: </span>
            {countriesError}
          </p>
        ) : null}
      </div>
      <fieldset aria-describedby={devicesError ? `${devicesId}-error` : undefined}>
        <legend class="label">Devices</legend>
        <div class="choices">
          {TARGET_DEVICES.map((d) => (
            <label class="choice" key={d}>
              <input
                type="checkbox"
                id={d === TARGET_DEVICES[0] ? devicesId : `${devicesId}-${d}`}
                checked={rule.devices.includes(d)}
                onChange={(e) => {
                  const on = (e.currentTarget as HTMLInputElement).checked;
                  props.onChange({
                    devices: TARGET_DEVICES.filter((x) =>
                      x === d ? on : rule.devices.includes(x),
                    ),
                  });
                }}
              />
              {DEVICE_NAMES[d]}
            </label>
          ))}
        </div>
        {devicesError ? (
          <p id={`${devicesId}-error`} class="error-text">
            <span class="visually-hidden">Error: </span>
            {devicesError}
          </p>
        ) : null}
      </fieldset>
      <Field
        id={`rule-${i}-destination`}
        label="Destination"
        hint="This destination belongs to the rule: a new destination of a group or an EmDash permalink change does not change it, and the daily link health check does not check it."
        error={errors[`rule-${i}-destination`]}
      >
        {(aria) => (
          <input
            {...aria}
            {...codeInputProps}
            class="input"
            type="url"
            inputmode="url"
            autocomplete="off"
            value={rule.destination}
            onInput={(e) =>
              props.onChange({ destination: (e.currentTarget as HTMLInputElement).value })
            }
          />
        )}
      </Field>
      <div class="cluster-sm">
        <button
          type="button"
          id={`rule-${i}-up`}
          class="button small"
          aria-disabled={first ? "true" : undefined}
          onClick={() => {
            if (!first) props.onMove(-1);
          }}
        >
          Move up<span class="visually-hidden"> rule {n}</span>
        </button>
        <button
          type="button"
          id={`rule-${i}-down`}
          class="button small"
          aria-disabled={last ? "true" : undefined}
          onClick={() => {
            if (!last) props.onMove(1);
          }}
        >
          Move down<span class="visually-hidden"> rule {n}</span>
        </button>
        <button
          type="button"
          id={`rule-${i}-remove`}
          class="button small danger"
          onClick={props.onRemove}
        >
          Remove<span class="visually-hidden"> rule {n}</span>
        </button>
      </div>
    </fieldset>
  );
}
