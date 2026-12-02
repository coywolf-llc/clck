import type { CsvDetectResult } from "../../../../shared/importers/csv/index";
import { codeInputProps, Field } from "../../components/forms";
import type { LinksForm } from "./links-form";
import { ClickCountsField } from "./shared";

/**
 * The settings of a generic CSV import (docs/plan-phase-5.md, section 3, Q133): the columns of
 * the file, the time zone of a date without one, the click counts, and "Add tags to links that
 * exist". The choices of the slug plan are in the dry-run result ("Needs a decision").
 */
export function CsvSettingsFields(props: {
  detected: CsvDetectResult | null;
  form: LinksForm;
  defaultClicks: LinksForm["clicks"];
  zones: string[];
  timeZoneError: string | null;
  disabled: boolean;
  onChange: (patch: Partial<LinksForm>) => void;
}) {
  const { detected, form } = props;
  return (
    <>
      {detected ? (
        <div class="note stack-sm">
          <p>
            <strong>Columns that are read:</strong> {detected.read.join(", ")}.
          </p>
          {detected.ignored.length > 0 ? (
            <p>
              <strong>Columns that are not read:</strong> {detected.ignored.join(", ")}. Their cells
              are never read, and they never leave this browser.
            </p>
          ) : null}
        </div>
      ) : (
        <p class="muted small">
          The first row of the file names the columns: slug and destination, and title, tags,
          created_at, clicks, and note if you have them, in any order.
        </p>
      )}
      {detected === null || detected.hasDates ? (
        <Field
          id="import-time-zone"
          label="Time zone of the dates"
          hint="A created_at value with no time zone, such as 2026-11-28 10:00, is read in this time zone. A value with Z or an offset keeps its own."
          error={props.timeZoneError}
        >
          {(aria) => (
            <input
              {...aria}
              {...codeInputProps}
              class="input"
              list="import-zones"
              value={form.timeZone}
              disabled={props.disabled}
              onInput={(e) =>
                props.onChange({ timeZone: (e.currentTarget as HTMLInputElement).value })
              }
            />
          )}
        </Field>
      ) : null}
      <datalist id="import-zones">
        {props.zones.map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
      <ClickCountsField
        value={form.clicks ?? props.defaultClicks ?? "keep"}
        hasClicks={detected ? detected.clicks === "import" : null}
        disabled={props.disabled}
        onChange={(clicks) => props.onChange({ clicks })}
      />
      {detected === null || detected.hasTags ? (
        <div>
          <label class="choice">
            <input
              id="import-add-tags"
              type="checkbox"
              checked={form.addTags}
              disabled={props.disabled}
              aria-describedby="import-add-tags-hint"
              onChange={(e) =>
                props.onChange({ addTags: (e.currentTarget as HTMLInputElement).checked })
              }
            />
            Add tags to links that exist
          </label>
          <p id="import-add-tags-hint" class="hint choice-hint">
            Off: only the links that this import makes get the tags of the file. On: a link that an
            earlier CSV import made also gets the tags that it does not have yet, up to 20 tags. No
            tag is removed.
          </p>
        </div>
      ) : null}
    </>
  );
}
