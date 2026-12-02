import {
  ACTION_TEXT,
  blockerText,
  collisionNote,
  type LinksDryRunReport,
  reasonText,
  SAFETY_NOTE,
} from "../../../../shared/importers/csv/report";
import { TableWrap } from "../../components/table";
import type { LinksDryRunDone } from "../../import/engine";
import type { LinksForm } from "./links-form";
import { Count, cellClass, count, Issue, ListTable, n, SkipOrRename, size } from "./shared";

/**
 * The dry-run result of a CSV file or a Bitly export (docs/plan-phase-5.md, section 3 and
 * Task 6): the counts, "Needs a decision" (reserved and invalid slugs, case collisions with a
 * pick for each group), and the lists of the report: rows that are renamed, kept, or skipped
 * with the line and the reason; click counts that change, with the old and the new number;
 * rows without a count or a date; old addresses that go to another destination; links that
 * would go over 20 tags; the short domains and the date samples of a Bitly file; the columns
 * that are not read; the rows and days of the write budget; and the Safe Browsing estimate.
 * Each list shows its first 200 entries; the CSV report has all of them. Every value is text.
 */
export function LinksDryRunResult(props: {
  dry: LinksDryRunDone;
  current: boolean;
  form: LinksForm;
  caseSensitive: boolean;
  safeBrowsing: boolean;
  /** The install has a write budget (the Free plan values). Else: the Paid plan values. */
  freePlan: boolean;
  disabled: boolean;
  onChange: (patch: Partial<LinksForm>) => void;
}) {
  const { dry, form } = props;
  const r: LinksDryRunReport = dry.report;
  const c = r.counts;
  const kind = dry.kind;
  const key = kind === "bitly" ? "Back-half" : "Slug";
  const keyWord = kind === "bitly" ? "back-half" : "slug";
  const keyWords = kind === "bitly" ? "back-halves" : "slugs";
  const reasons = (reason: string) => r.rows.items.filter((x) => x.reason === reason).length;
  const reserved = reasons("reserved");
  const invalid = reasons("invalid_slug");
  const unpicked = dry.collisions.filter(
    (g) => !g.keywords.includes(form.keep[g.slug] ?? "\u0000"),
  ).length;

  return (
    <>
      <section
        class="card stack"
        aria-labelledby="dry-title"
        aria-busy={props.disabled ? "true" : "false"}
      >
        <div class="page-header">
          <h2 id="dry-title">Dry run result</h2>
          <span class="muted small">
            {dry.fileName} · {size(dry.fileSize)} · nothing written yet
            {props.current ? "" : " · the settings changed since"}
          </span>
        </div>
        <dl class="stat-cards">
          <Count label="Rows in the file" value={c.rows} />
          <Count label="Links to import" value={c.send} />
          <Count label="New links" value={c.create + c.rename} />
          <Count label="Skipped or kept" value={c.skip + c.keep} />
        </dl>
        <ul class="import-counts">
          <li>{count(c.create, "new link", "new links")}</li>
          <li>
            {count(c.rename, `new link with a new ${keyWord}`, `new links with a new ${keyWord}`)}
          </li>
          <li>
            {count(c.match, "link that is already imported", "links that are already imported")}
          </li>
          <li>
            {count(
              c.keep,
              `${keyWord} that is another CLCK link`,
              `${keyWords} that are other CLCK links`,
            )}{" "}
            (kept as they are)
          </li>
          <li>{count(c.skip, "link skipped", "links skipped")}</li>
          {kind === "bitly" ? (
            <li>
              {count(c.tombstones, "link deleted at Bitly", "links deleted at Bitly")}, made as
              deleted links (the slug stays taken)
            </li>
          ) : null}
          <li>{count(c.tags, "new tag", "new tags")}</li>
        </ul>
        {r.blockers.length > 0 ? (
          <div class="note danger stack-sm" role="alert">
            <p>
              <strong>The import cannot start yet:</strong>
            </p>
            <ul>
              {r.blockers.map((b) => (
                <li key={b}>{blockerText(b, kind)}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section class="card stack" aria-labelledby="issues-title">
        <h2 id="issues-title">Needs a decision</h2>
        {reserved + invalid + dry.collisions.length + c.tagsOverLimit + c.otherAddresses === 0 ? (
          <p class="muted">Nothing to decide.</p>
        ) : null}
        <ul class="import-issues">
          {reserved > 0 ? (
            <Issue
              level="Conflict"
              title={count(
                reserved,
                `${keyWord} is a reserved path`,
                `${keyWords} are reserved paths`,
              )}
              detail="For example admin, api, or login. CLCK never uses them as slugs."
            >
              <SkipOrRename
                id="import-reserved"
                label={`Action for the reserved ${keyWords}`}
                value={form.reserved}
                disabled={props.disabled}
                onChange={(reserved) => props.onChange({ reserved })}
              />
            </Issue>
          ) : null}
          {invalid > 0 ? (
            <Issue
              level="Conflict"
              title={`${count(invalid, `${keyWord} has`, `${keyWords} have`)} characters that CLCK does not allow`}
              detail={reasonText("invalid_slug", kind)}
            >
              <SkipOrRename
                id="import-invalid"
                label={`Action for the ${keyWords} with characters that CLCK does not allow`}
                value={form.invalid}
                disabled={props.disabled}
                onChange={(invalid) => props.onChange({ invalid })}
              />
            </Issue>
          ) : null}
          {dry.collisions.length > 0 ? (
            <Issue
              level="Conflict"
              title={`${count(dry.collisions.length, `${keyWord} collides`, `${keyWords} collide`)} in lowercase`}
              detail={props.caseSensitive ? "" : collisionNote(kind)}
            >
              <SkipOrRename
                id="import-collisions"
                label={`Action for the other ${keyWords} of each group`}
                value={form.collisionOthers}
                disabled={props.disabled}
                onChange={(collisionOthers) => props.onChange({ collisionOthers })}
              />
            </Issue>
          ) : null}
          {c.tagsOverLimit > 0 ? (
            <Issue
              level="Check"
              title={count(
                c.tagsOverLimit,
                "link would have more than 20 tags",
                "links would have more than 20 tags",
              )}
              detail="Such a link keeps its tags and gets none of the file."
            />
          ) : null}
          {c.otherAddresses > 0 ? (
            <Issue
              level="Check"
              title={count(
                c.otherAddresses,
                "old address will go to another destination",
                "old addresses will go to another destination",
              )}
              detail="CLCK compares slugs without case on this domain, so the old address of a skipped or renamed one goes to the link that keeps the slug. The list is below."
            />
          ) : null}
        </ul>
        {dry.collisions.length > 0 ? (
          <CollisionPicks
            dry={dry}
            form={form}
            unpicked={unpicked}
            keyName={key}
            disabled={props.disabled}
            onChange={props.onChange}
          />
        ) : null}
      </section>

      <section class="card stack" aria-labelledby="lists-title">
        <h2 id="lists-title">What the import does</h2>
        <p class="muted small">
          Each list shows its first 200 entries. Download the dry-run report for every row.
        </p>
        <ListTable
          title={`Rows that are renamed, kept, or skipped`}
          total={r.rows.total}
          columns={["Line", key, ...(kind === "bitly" ? ["Part"] : []), "What happens", "Reason"]}
          rows={r.rows.items.map((x) => [
            x.line,
            x.key,
            ...(kind === "bitly" ? [x.part === "custom" ? "Custom link" : "Link"] : []),
            x.slug && x.action === "rename"
              ? `${ACTION_TEXT[x.action]}: ${x.slug}`
              : ACTION_TEXT[x.action],
            reasonText(x.reason, kind),
          ])}
        />
        <ListTable
          title="Click counts that change"
          total={r.offsets.total}
          columns={["Line", "Slug", "Clicks now", "After the import"]}
          rows={r.offsets.items.map((x) => [x.line, x.slug, x.old, x.new])}
        />
        <ListTable
          title="Rows without a click count"
          total={r.noClicks.total}
          columns={["Line", key, "In the file"]}
          rows={r.noClicks.items.map((x) => [x.line, x.key, x.text])}
        >
          <p class="muted small">
            The cell is empty or not a whole number. A new link starts at 0, and a link that is
            already imported keeps its number.
          </p>
        </ListTable>
        {kind === "bitly" ? (
          <ListTable
            title="Rows whose click count is not imported"
            total={r.clicksNotImported?.total ?? 0}
            columns={["Line", "Custom back-half", "Clicks in the file"]}
            rows={(r.clicksNotImported?.items ?? []).map((x) => [x.line, x.key, x.text])}
          >
            <p class="muted small">
              The row has a custom back-half, and neither of its two links is imported. So no link
              gets the click count of the row.
            </p>
          </ListTable>
        ) : null}
        <ListTable
          title="Rows without a date"
          total={r.noDate.total}
          columns={["Line", key, "In the file"]}
          rows={r.noDate.items.map((x) => [x.line, x.key, x.text])}
        >
          <p class="muted small">
            The cell is empty, cannot be read, or is later than tomorrow. A new link gets the date
            of the start of the import, and a link that is already imported keeps its date.
          </p>
        </ListTable>
        <ListTable
          title="Old addresses that will go to another destination"
          total={r.otherAddresses.total}
          columns={["Line", `Old ${keyWord}`, "New slug", "Went to", "Will go to"]}
          rows={r.otherAddresses.items.map((x) => [x.line, x.key, x.slug, x.from, x.to])}
        />
        <ListTable
          title="Links that would have more than 20 tags"
          total={r.tagsOverLimit.total}
          columns={["Line", "Slug", "Tags with the file"]}
          rows={r.tagsOverLimit.items.map((x) => [x.line, x.slug, x.tags])}
        />
        {r.counts.rows > 0 &&
        r.rows.total +
          r.offsets.total +
          r.noClicks.total +
          r.noDate.total +
          (r.clicksNotImported?.total ?? 0) +
          r.otherAddresses.total +
          r.tagsOverLimit.total ===
          0 ? (
          <p>Every row of the file is imported as it is.</p>
        ) : null}
      </section>

      {r.bitly || r.dates.samples.length > 0 || r.columns.ignored.length > 0 ? (
        <section class="card stack" aria-labelledby="file-title">
          <h2 id="file-title">The file</h2>
          {r.bitly ? (
            <>
              <TableWrap label="Short domains of the file">
                <table>
                  <caption>Short domains of the file</caption>
                  <thead>
                    <tr>
                      <th scope="col">Short domain</th>
                      <th scope="col">Rows</th>
                      <th scope="col">Imported</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.bitly.hosts.items.map((h) => (
                      <tr key={h.host}>
                        <th scope="row" class={cellClass(h.host)}>
                          {h.host}
                        </th>
                        <td>{n(h.rows)}</td>
                        <td>{h.host === r.bitly?.host ? "Yes" : "No"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
              <p class="muted small">
                {count(r.bitly.otherHost, "link is", "links are")} on another short domain, and{" "}
                {count(r.bitly.badLinks, "cell is", "cells are")} not a short link with one
                back-half. {count(r.bitly.customRows, "row has", "rows have")} a custom back-half:
                both addresses become links, and the click count goes on the custom one.
              </p>
            </>
          ) : null}
          {r.dates.samples.length > 0 ? (
            <>
              <p class="muted small">
                {r.dates.order === null
                  ? "Check that the dates are right. A wrong time zone moves every date."
                  : r.dates.decidedBy === "file"
                    ? `The file shows the order of the days: ${r.dates.order === "dmy" ? "day first" : "month first"}.`
                    : `No date of the file shows the order of the days, so the setting decides: ${r.dates.order === "dmy" ? "day first" : "month first"}. Check the samples.`}
                {kind === "bitly" ? " A day of Bitly has no time: it is read as 12:00 UTC." : ""}
                {c.datesAtClockChange > 0
                  ? ` ${count(c.datesAtClockChange, "time is", "times are")} in the hour that the clock skips or repeats in this time zone.`
                  : ""}
              </p>
              <TableWrap label="Date samples">
                <table>
                  <caption>Date samples</caption>
                  <thead>
                    <tr>
                      <th scope="col">Line</th>
                      <th scope="col">In the file</th>
                      <th scope="col">UTC</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.dates.samples.map((s) => (
                      <tr key={s.line}>
                        <td>{n(s.line)}</td>
                        <td class={cellClass(s.text)}>{s.text}</td>
                        <td>
                          {s.utc ? s.utc.replace("T", " ").replace(/\.000Z$/, "") : "Not a date"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            </>
          ) : null}
          {r.columns.ignored.length > 0 ? (
            <p>
              <strong>Columns that are not read:</strong> {r.columns.ignored.join(", ")}.
            </p>
          ) : null}
        </section>
      ) : null}

      <section class="card stack" aria-labelledby="writes-title">
        <h2 id="writes-title">Rows and days</h2>
        {props.freePlan ? (
          <p>
            About {count(r.writes.rows, "row", "rows")} to write. With the Free plan values, before
            the domain has clicks, that is about{" "}
            {count(Math.max(1, r.writes.daysOnFreePlan), "day", "days")} of the write budget (
            {n(r.writes.rowsPerDay)} rows a day). A run that reaches the limit of a day pauses, and
            you select Resume the next day.
          </p>
        ) : (
          <p>
            About {count(r.writes.rows, "row", "rows")} to write. The write budget is off (the
            Workers Paid plan values), so the import has no daily limit.
          </p>
        )}
        {props.safeBrowsing && r.safety.links > 0 ? (
          <p>
            {SAFETY_NOTE} For the {count(r.safety.links, "new link", "new links")} of this file,
            that takes about{" "}
            {props.freePlan
              ? `${count(r.safety.days, "day", "days")} with the Free plan values.`
              : `${count(r.safety.days, "checks run", "checks runs")} with the Paid plan values (one run a day).`}
          </p>
        ) : null}
      </section>
    </>
  );
}

/**
 * The key that keeps each slug of a case collision group. No default: the import cannot start
 * until each group has a pick (Q137). "Keep the first one of each group" picks them all at
 * once, as an action of the owner.
 */
function CollisionPicks(props: {
  dry: LinksDryRunDone;
  form: LinksForm;
  unpicked: number;
  keyName: string;
  disabled: boolean;
  onChange: (patch: Partial<LinksForm>) => void;
}) {
  const groups = props.dry.collisions;
  return (
    <div class="stack-sm">
      <h3 id="import-keep-title">The {props.keyName.toLowerCase()} that keeps each slug</h3>
      <p class="muted small" id="import-keep-hint">
        {props.unpicked === 0
          ? "Every group has a pick."
          : `${count(props.unpicked, "group has", "groups have")} no pick yet. The import cannot start until each group has one.`}
      </p>
      <div>
        <button
          type="button"
          class="button"
          disabled={props.disabled}
          onClick={() =>
            props.onChange({
              keep: Object.fromEntries(groups.map((g) => [g.slug, g.keywords[0] as string])),
            })
          }
        >
          Keep the first one of each group
        </button>
      </div>
      <TableWrap label={`The ${props.keyName.toLowerCase()} that keeps each slug`}>
        <table>
          <thead>
            <tr>
              <th scope="col">Slug</th>
              <th scope="col">Keeps the slug</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g, i) => {
              const id = `import-keep-${i}`;
              const value = props.form.keep[g.slug] ?? "";
              const missing = !g.keywords.includes(value);
              return (
                <tr key={g.slug}>
                  <td class={cellClass(g.slug)}>
                    <label for={id}>{g.slug}</label>
                  </td>
                  <td>
                    <select
                      id={id}
                      class="select"
                      value={missing ? "" : value}
                      disabled={props.disabled}
                      aria-invalid={missing ? "true" : "false"}
                      aria-describedby="import-keep-hint"
                      onChange={(e) =>
                        props.onChange({
                          keep: {
                            ...props.form.keep,
                            [g.slug]: (e.currentTarget as HTMLSelectElement).value,
                          },
                        })
                      }
                    >
                      <option value="">Choose one</option>
                      {g.keywords.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
    </div>
  );
}
