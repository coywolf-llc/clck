import { useEffect, useState } from "preact/hooks";
import { BULK_TAGS_MAX, LinkRuleError, normalizeTagList } from "../../../shared/link-rules";
import { apiFetch, errorMessage } from "../api/client";
import { formatNumber } from "../reports";
import { FormDialog } from "./dialog";
import { ErrorSummary, Field, type Problem } from "./forms";

/** The answer of `POST /domains/{id}/links/tags`. */
export interface BulkTagAnswer {
  changed: number[];
  unchanged: number[];
  missing: number[];
}

/** The tags that one change adds and removes. */
export interface BulkTagChange {
  add: string[];
  remove: string[];
}

/** A chosen link of the list, with its tags as the list shows them. */
export interface TaggedLink {
  id: number;
  tags: string[];
}

const ADD_ID = "bulk-tags-add";
/** The first check box of "Remove tags", where a problem with them links to. */
const REMOVE_ID = "bulk-tags-remove-0";

const linksText = (n: number) => `${formatNumber(n)} ${n === 1 ? "link" : "links"}`;

/** The tags of the toast: "promo" or "promo", "spring". */
const tagsText = (tags: string[]) => tags.map((t) => `"${t}"`).join(", ");

/** The tags of a link after a change, in the order of the list: removed first, then added. */
export function retagged(tags: string[], change: BulkTagChange): string[] {
  const kept = tags.filter((t) => !change.remove.includes(t));
  return [...kept, ...change.add.filter((t) => !kept.includes(t))];
}

/**
 * The dialog of "Edit tags" of the bulk bar of the links list: tags to add, by the rule of the
 * link form (commas between them, with the tags of the list as suggestions), and the tags of
 * the chosen links to remove, each with the number of chosen links that have it. One request
 * for the chosen links (`POST /domains/{id}/links/tags`). It changes only the tags: the hold of
 * a link that an app made stays.
 */
export function BulkTagDialog(props: {
  open: boolean;
  domainId: number;
  links: TaggedLink[];
  /** The tags of the rows on screen, for the suggestions of "Add tags". */
  known: string[];
  onDone: (answer: BulkTagAnswer, change: BulkTagChange) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  // One problem at a time: about "Add tags", "Remove tags", or (from the server) the change.
  const [error, setError] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  // A new open starts empty.
  useEffect(() => {
    if (!props.open) return;
    setText("");
    setPicked(new Set());
    setError(null);
  }, [props.open]);

  // The tags of the chosen links, with how many of them have each, the most used first.
  const counts = new Map<string, number>();
  for (const link of props.links) {
    for (const tag of link.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const present = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  const n = props.links.length;

  const changeOf = (): BulkTagChange | null => {
    let add: string[];
    try {
      add = normalizeTagList(text.split(","));
    } catch (e) {
      setError({
        field: ADD_ID,
        message: e instanceof LinkRuleError ? e.message : "Check the tags.",
      });
      return null;
    }
    const remove = present.map(([t]) => t).filter((t) => picked.has(t));
    if (add.length + remove.length === 0) {
      setError({ field: ADD_ID, message: "Type a tag to add, or choose one to remove." });
      return null;
    }
    if (add.length > BULK_TAGS_MAX || remove.length > BULK_TAGS_MAX) {
      setError({
        field: add.length > BULK_TAGS_MAX ? ADD_ID : REMOVE_ID,
        message: `Add at most ${BULK_TAGS_MAX} tags, and remove at most ${BULK_TAGS_MAX}, at a time.`,
      });
      return null;
    }
    const both = add.find((t) => remove.includes(t));
    if (both !== undefined) {
      setError({ field: ADD_ID, message: `"${both}" cannot be added and removed in one change.` });
      return null;
    }
    return { add, remove };
  };

  const submit = async () => {
    if (!props.open || n === 0) return;
    const change = changeOf();
    if (!change) return;
    const body: Record<string, unknown> = { ids: props.links.map((l) => l.id) };
    if (change.add.length > 0) body.add = change.add;
    if (change.remove.length > 0) body.remove = change.remove;
    setBusy(true);
    try {
      const answer = await apiFetch<BulkTagAnswer>(`/domains/${props.domainId}/links/tags`, {
        body,
      });
      props.onDone(answer, change);
    } catch (e) {
      // The problem shows in the dialog, so nothing that was typed or chosen is lost.
      setError({ field: null, message: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormDialog
      open={props.open}
      title={`Edit tags of ${linksText(n)}`}
      submitLabel="Save tags"
      busy={busy}
      onSubmit={submit}
      onClose={props.onClose}
    >
      {/* "There is a problem" takes the focus, so a screen reader hears it (forms.tsx). */}
      <ErrorSummary problems={error ? [error] : []} />
      <Field
        id={ADD_ID}
        label="Add tags"
        hint="Separate tags with commas."
        error={error?.field === ADD_ID ? error.message : undefined}
      >
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            autocomplete="off"
            autofocus
            list="bulk-tags-known"
            value={text}
            onInput={(e) => {
              setText((e.currentTarget as HTMLInputElement).value);
              setError(null);
            }}
          />
        )}
      </Field>
      <datalist id="bulk-tags-known">
        {props.known.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      {present.length > 0 ? (
        <fieldset
          aria-describedby={error?.field === REMOVE_ID ? "bulk-tags-remove-error" : undefined}
        >
          <legend>Remove tags</legend>
          {error?.field === REMOVE_ID ? (
            <p id="bulk-tags-remove-error" class="error-text">
              <span class="visually-hidden">Error: </span>
              {error.message}
            </p>
          ) : null}
          <div class="choices">
            {present.map(([tag, count], i) => (
              <label class="choice" key={tag}>
                <input
                  id={`bulk-tags-remove-${i}`}
                  type="checkbox"
                  checked={picked.has(tag)}
                  onChange={(e) => {
                    const on = (e.currentTarget as HTMLInputElement).checked;
                    setPicked((prev) => {
                      const out = new Set(prev);
                      if (on) out.add(tag);
                      else out.delete(tag);
                      return out;
                    });
                    setError(null);
                  }}
                />
                <span>
                  {tag} <span class="muted">({count === n ? "all" : formatNumber(count)})</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <p class="small muted">Only the selected links change. Channel links keep their own tags.</p>
    </FormDialog>
  );
}

/** The toast after a bulk tag change: "Added "promo" to 12 links. 3 did not change." */
export function bulkTagToast(answer: BulkTagAnswer, change: BulkTagChange): string {
  const c = linksText(answer.changed.length);
  const u = answer.unchanged.length;
  const m = answer.missing.length;
  const { add, remove } = change;
  let text =
    add.length > 0 && remove.length > 0
      ? `Added ${tagsText(add)} and removed ${tagsText(remove)} on ${c}.`
      : add.length > 0
        ? `Added ${tagsText(add)} to ${c}.`
        : `Removed ${tagsText(remove)} from ${c}.`;
  if (u > 0) text += ` ${formatNumber(u)} did not change.`;
  if (m > 0) text += ` ${formatNumber(m)} ${m === 1 ? "was" : "were"} deleted.`;
  return text;
}
