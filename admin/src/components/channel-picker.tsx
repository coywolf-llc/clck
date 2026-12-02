import type { ComponentChildren } from "preact";
import { type ChannelItem, channelUtmText } from "../templates";

/** The ID of the checkbox of a channel. The first one is where an error summary links to. */
export function channelBoxId(idPrefix: string, key: string): string {
  return `${idPrefix}-${key}`;
}

/**
 * A checkbox for each channel, with its name and its `utm_source / utm_medium`. Used by the
 * template form, the new-link form, and "Add channel". `selected` keeps the order of
 * `channels` (their position), whatever the order of the clicks.
 */
export function ChannelPicker(props: {
  idPrefix: string;
  legend: string;
  hint?: ComponentChildren;
  channels: ChannelItem[];
  selected: readonly string[];
  onChange: (keys: string[]) => void;
  error?: string | undefined;
  /** Shown instead of the checkboxes when there are no channels. */
  empty?: ComponentChildren;
}) {
  const { idPrefix: p, channels, selected } = props;
  const hintId = props.hint ? `${p}-hint` : null;
  const errorId = props.error ? `${p}-error` : null;
  const described = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  const toggle = (key: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(key);
    else next.delete(key);
    props.onChange(channels.map((c) => c.key).filter((k) => next.has(k)));
  };
  return (
    <fieldset class="stack-sm" aria-describedby={described}>
      <legend>{props.legend}</legend>
      {props.hint ? (
        <div id={hintId ?? undefined} class="hint">
          {props.hint}
        </div>
      ) : null}
      {props.error ? (
        <p id={errorId ?? undefined} class="error-text">
          <span class="visually-hidden">Error: </span>
          {props.error}
        </p>
      ) : null}
      {channels.length === 0 ? (
        (props.empty ?? null)
      ) : (
        <div class="choice-grid">
          {channels.map((c) => {
            const id = channelBoxId(p, c.key);
            return (
              <label class="choice-card" key={c.key} for={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={selected.includes(c.key)}
                  aria-invalid={props.error ? "true" : "false"}
                  onChange={(e) => toggle(c.key, (e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="choice-card-text">
                  <span class="choice-card-name">{c.name}</span>
                  <span class="small muted">{channelUtmText(c)}</span>
                </span>
              </label>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}
