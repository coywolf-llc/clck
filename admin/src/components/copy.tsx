import { useState } from "preact/hooks";

/** Copies text to the clipboard and says so in the button. */
export function CopyButton(props: { text: string; label?: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  const label = props.label ?? "Copy";
  return (
    <button
      type="button"
      class={props.small ? "button small" : "button"}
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
    </button>
  );
}

/** Starts a download of a text file. */
export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
