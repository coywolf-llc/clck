import { useEffect, useState } from "preact/hooks";

/**
 * "Install the app" on the Account screen (docs/spec.md section 12). Chromium browsers send
 * `beforeinstallprompt` when the admin can be installed. The event is kept, so that the
 * "Install CLCK" button can show the browser's install dialog. The browser's own install
 * button stays (no `preventDefault()`). Safari has no such event: the card then gives the
 * steps. Nothing is stored, and the user agent is not read.
 */

/** The `beforeinstallprompt` event of Chromium. It is not in the DOM types. */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let held: InstallPromptEvent | null = null;
let installedNow = false;
let listening = false;
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

/** Starts to listen for the install events. main.tsx calls it one time, before the render. */
export function captureInstallPrompt(target: Window = window): void {
  if (listening) return;
  listening = true;
  target.addEventListener("beforeinstallprompt", (event) => {
    held = event as InstallPromptEvent;
    installedNow = false;
    changed();
  });
  target.addEventListener("appinstalled", () => {
    held = null;
    installedNow = true;
    changed();
  });
}

/** True when this page runs in the installed app, not in a tab of the browser. */
export function inInstalledApp(): boolean {
  const ios = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/**
 * Shows the browser's install dialog. The event works one time, so it is dropped after use.
 * Returns what the person chose, or `unavailable` when the browser sent no event.
 */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const event = held;
  if (!event) return "unavailable";
  held = null;
  changed();
  try {
    await event.prompt();
    return (await event.userChoice).outcome;
  } catch {
    return "dismissed";
  }
}

export interface InstallState {
  /** The page runs in the installed app. */
  standalone: boolean;
  /** The browser sent `beforeinstallprompt`: "Install CLCK" can show its dialog. */
  canPrompt: boolean;
  /** The app was installed during this visit. */
  installed: boolean;
}

function read(): InstallState {
  return { standalone: inInstalledApp(), canPrompt: held !== null, installed: installedNow };
}

/** The install state, read again when an install event comes. */
export function useInstallState(): InstallState {
  const [state, setState] = useState(read);
  useEffect(() => {
    const listener = () => setState(read());
    listeners.add(listener);
    listener();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}

/** For tests: forget the kept event and the listeners' state. */
export function resetInstallState(): void {
  held = null;
  installedNow = false;
  listening = false;
}
