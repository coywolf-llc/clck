import type { BitlyDetectResult } from "../../../../shared/importers/bitly/index";
import { BITLY_CLICKS_NOTE } from "../../../../shared/importers/csv/report";
import type { LinksForm } from "./links-form";
import { ClickCountsField, count } from "./shared";

/**
 * The settings of a Bitly import (docs/plan-phase-5.md, section 3, Q135 to Q137): the short
 * domain of the links, the order of the days, the links that are deleted at Bitly, and the
 * click counts. The choices of the slug plan are in the dry-run result ("Needs a decision").
 */
export function BitlySettingsFields(props: {
  detected: BitlyDetectResult | null;
  form: LinksForm;
  defaultClicks: LinksForm["clicks"];
  hostname: string;
  hostError: string | null;
  disabled: boolean;
  onChange: (patch: Partial<LinksForm>) => void;
}) {
  const { detected, form } = props;
  const hosts = detected?.hosts ?? [];
  const hostHint = `Only the links on this domain are imported. A bit.ly link cannot move to CLCK: that domain is Bitly's. The links of your own domain go on to work after you point the domain to CLCK. This CLCK domain is ${props.hostname}.`;
  return (
    <>
      <fieldset aria-describedby={`import-host-hint${props.hostError ? " import-host-error" : ""}`}>
        <legend>Short domain of the links</legend>
        <p id="import-host-hint" class="hint">
          {hostHint}
        </p>
        {props.hostError ? (
          <p id="import-host-error" class="error-text">
            <span class="visually-hidden">Error: </span>
            {props.hostError}
          </p>
        ) : null}
        {hosts.length === 0 ? (
          <p class="muted small">Choose the file first. The short domains of the file show here.</p>
        ) : (
          <div class="stack-sm">
            {hosts.map((h, i) => (
              <label class="choice" key={h.host}>
                <input
                  id={`import-host-${i}`}
                  type="radio"
                  name="import-host"
                  value={h.host}
                  checked={form.host === h.host}
                  disabled={props.disabled}
                  onChange={() => props.onChange({ host: h.host })}
                />
                {h.host} ({count(h.rows, "row", "rows")})
              </label>
            ))}
          </div>
        )}
      </fieldset>

      {detected?.dates ? (
        <p class="note">
          {detected.dates === "dmy"
            ? "The dates of this file have the day first (28/11/2026), so every date is read that way."
            : "The dates of this file have the month first (11/28/2026), so every date is read that way."}
        </p>
      ) : (
        <fieldset aria-describedby="import-dates-hint">
          <legend>Dates such as 3/4/2026</legend>
          <p id="import-dates-hint" class="hint">
            No date of the file shows the order. Check the samples of the dry run.
          </p>
          <div class="choices">
            {(
              [
                ["mdy", "Month first: March 4, 2026"],
                ["dmy", "Day first: 3 April 2026"],
              ] as const
            ).map(([value, label]) => (
              <label class="choice" key={value}>
                <input
                  id={`import-dates-${value}`}
                  type="radio"
                  name="import-dates"
                  value={value}
                  checked={form.dates === value}
                  disabled={props.disabled}
                  onChange={() => props.onChange({ dates: value })}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <fieldset>
        <legend>Links that are deleted at Bitly</legend>
        <div class="stack-sm">
          <div>
            <label class="choice">
              <input
                id="import-deleted-tombstone"
                type="radio"
                name="import-deleted"
                value="tombstone"
                checked={form.deleted === "tombstone"}
                disabled={props.disabled}
                aria-describedby="import-deleted-tombstone-hint"
                onChange={() => props.onChange({ deleted: "tombstone" })}
              />
              Keep the slug taken (default)
            </label>
            <p id="import-deleted-tombstone-hint" class="hint choice-hint">
              Each link is made as a deleted link: it never redirects, and no new link can take its
              slug, so an old address never points somewhere new.
            </p>
          </div>
          <label class="choice">
            <input
              id="import-deleted-skip"
              type="radio"
              name="import-deleted"
              value="skip"
              checked={form.deleted === "skip"}
              disabled={props.disabled}
              onChange={() => props.onChange({ deleted: "skip" })}
            />
            Skip them
          </label>
        </div>
      </fieldset>

      <ClickCountsField
        value={form.clicks ?? props.defaultClicks ?? "keep"}
        hasClicks={detected ? detected.clicks === "import" : null}
        disabled={props.disabled}
        onChange={(clicks) => props.onChange({ clicks })}
      />
      <p class="muted small">{BITLY_CLICKS_NOTE}</p>
    </>
  );
}
