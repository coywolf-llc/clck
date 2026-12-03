import { useState } from "preact/hooks";

/**
 * Copies text to the clipboard and says so in the button. `ghost` is the quiet style of a
 * table row. `suffix` is read by a screen reader after the label, so that the buttons of a
 * list have different names ("Copy /spring").
 */
export function CopyButton(props: {
  text: string;
  label?: string;
  small?: boolean;
  ghost?: boolean;
  suffix?: string;
}) {
  const [copied, setCopied] = useState(false);
  const label = props.label ?? "Copy";
  const cls = `button${props.small ? " small" : ""}${props.ghost ? " ghost" : ""}`;
  return (
    <button
      type="button"
      class={cls}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(props.text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          setCopied(false);
        }
      }}
    >
      <span aria-live="polite">{copied ? "Copied" : label}</span>
      {props.suffix ? <span class="visually-hidden"> {props.suffix}</span> : null}
    </button>
  );
}

/**
 * Copies a text that is not known yet, for example the short URL of a link that is being
 * made ("Shorten and copy", Q90). Safari allows a clipboard write only in the click, not
 * after a request, so the write starts in the click with a `ClipboardItem` whose text
 * comes later. Where that does not work, it copies the text when it is there. Returns
 * whether the text is on the clipboard. Never throws.
 */
export async function copyWhenReady(text: Promise<string>): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard) return false;
  if (typeof globalThis.ClipboardItem === "function" && typeof clipboard.write === "function") {
    try {
      const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
      blob.catch(() => {});
      await clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return true;
    } catch {
      // Try once more below, now that the text may be there.
    }
  }
  try {
    await clipboard.writeText(await text);
    return true;
  } catch {
    return false;
  }
}

/** Starts a download of a text file. `type` is its media type, plain text by default. */
export function downloadText(filename: string, text: string, type = "text/plain"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
