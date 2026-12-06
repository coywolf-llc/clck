import { useEffect, useState } from "preact/hooks";

/**
 * True while a `<dialog>` of the page is open (every dialog of the admin is modal, and
 * `showModal()` sets the `open` attribute). The page behind a modal dialog is inert, so a
 * message waits until the dialog closes.
 */
export function useModalOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const read = () => setOpen(document.querySelector("dialog[open]") !== null);
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => observer.disconnect();
  }, []);
  return open;
}
