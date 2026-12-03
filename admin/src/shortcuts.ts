/**
 * Single-key shortcuts ("/" for the search box of the links list). A shortcut of one
 * character with no modifier key can fire by accident, for example with speech input, so
 * the user can turn these off (WCAG 2.1.4). The choice is kept in this browser only, on the
 * Account screen. On by default.
 */
const STORAGE_KEY = "clck.singleKeyShortcuts";

// The choice of this page load, for a browser that has no storage (private mode).
let memory: boolean | null = null;

export function singleKeyShortcutsOn(): boolean {
  if (memory !== null) return memory;
  try {
    return localStorage.getItem(STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSingleKeyShortcuts(on: boolean): void {
  memory = on;
  try {
    if (on) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, "off");
  } catch {
    // private mode: keep it in memory only
  }
}

/** For tests: forget the choice that is kept in memory. */
export function resetSingleKeyShortcuts(): void {
  memory = null;
}
