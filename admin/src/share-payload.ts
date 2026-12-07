import { sharedUrl } from "../../shared/tracking";

/**
 * What an app shared with the installed app ("Share to CLCK", docs/spec.md section 12). Android
 * opens the manifest's share target with a form `POST` of `title`, `text`, and `url` to
 * `/admin/share`, and the Worker puts the fields in `<meta name="clck-share">` of the shell
 * (src/routes/admin-shell.ts). A `GET` of `/admin/share?url=…` (a link or a bookmarklet) works
 * too, but never as a launch: the screen then asks first.
 * `takeSharedPayload()` runs before the first render (main.tsx): it finds the link in what was
 * shared, keeps it in the memory of the page and in `sessionStorage` of the tab, and takes the
 * query out of the address (and, after the `POST`, the form out of the history entry, so a
 * reload sends nothing again). So:
 * - the shared link is not in the history, and a reload never makes a second link;
 * - the sign-in page sends the person back to `/admin/share`, which `safeNext()` allows (a
 *   share query has characters that it refuses), and the link waits there.
 * Nothing leaves the browser. A payload older than 10 minutes is never used, and sign-out
 * clears it (api/client.ts), so another person who signs in on the browser later never gets it.
 */

export const SHARE_PATH = "/admin/share";
const STORAGE_KEY = "clck.share";
/** How long a shared link waits, for example for a sign-in. */
export const SHARE_MAX_AGE_MS = 10 * 60_000;
/** How much of a shared text the screen shows when it has no link. */
const SHOWN_TEXT_MAX = 300;
/** What was shared, from the Worker (src/routes/admin-shell.ts). */
const SHARE_META = 'meta[name="clck-share"]';
/** The mark of a share that the browser itself started (src/routes/admin-shell.ts). */
const LAUNCH_META = 'meta[name="clck-share-launch"]';

export interface SharePayload {
  /** A random ID: the screen makes at most one link for it. */
  id: string;
  /** The link that was found in what was shared, or null. */
  url: string | null;
  /** The shared text, cut, for the message when no link was found. */
  text: string;
  /**
   * True when the Worker marked the page: the browser itself sent the share form (a share from
   * another app). Only then is a link made with no tap. A page, a link of another app, and a
   * `GET` never get the mark.
   */
  launch: boolean;
  /** When the share arrived (ms). */
  at: number;
}

let memory: SharePayload | null = null;
/** The payloads whose link the screen made, or started to make, on this page. */
const used = new Set<string>();

function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isPayload(value: unknown): value is SharePayload {
  const p = value as SharePayload | null;
  return (
    typeof p === "object" &&
    p !== null &&
    typeof p.id === "string" &&
    (p.url === null || typeof p.url === "string") &&
    typeof p.text === "string" &&
    typeof p.launch === "boolean" &&
    typeof p.at === "number"
  );
}

type Fields = { title: string | null; text: string | null; url: string | null };

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The fields of the share form in the shell, or null. */
function formFields(): Fields | null {
  const content = document.querySelector<HTMLMetaElement>(SHARE_META)?.content;
  if (!content) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return null;
    const f = parsed as Record<string, unknown>;
    return { title: text(f.title), text: text(f.text), url: text(f.url) };
  } catch {
    return null;
  }
}

/** The fields of a `GET` with a query, or null. Never a launch. */
function queryFields(): Fields | null {
  const query = new URLSearchParams(location.search);
  if (!["title", "text", "url"].some((k) => query.has(k))) return null;
  return { title: query.get("title"), text: query.get("text"), url: query.get("url") };
}

/**
 * Takes a share out of the page, before the first render. Does nothing on any other page, or
 * without a share form in the shell and without `title`, `text`, or `url` in the query.
 */
export function takeSharedPayload(now = Date.now()): void {
  if (globalThis.location?.pathname !== SHARE_PATH) return;
  const form = formFields();
  const fields = form ?? queryFields();
  if (!fields) return;
  const shown = [fields.title, fields.text, fields.url]
    .filter((t): t is string => typeof t === "string" && t.trim() !== "")
    .join(" ")
    .slice(0, SHOWN_TEXT_MAX);
  memory = {
    id: randomId(),
    url: sharedUrl(fields),
    text: shown,
    // Only a share form from the Worker can be a launch.
    launch: form !== null && document.querySelector(LAUNCH_META) !== null,
    at: now,
  };
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(memory));
  } catch {
    // Private mode or full: the payload stays in the memory of the page.
  }
  history.replaceState(history.state, "", SHARE_PATH);
}

/** The share that waits, or null. A share older than 10 minutes is dropped. */
export function readSharedPayload(now = Date.now()): SharePayload | null {
  if (!memory) {
    try {
      const raw = storage()?.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (isPayload(parsed)) memory = parsed;
    } catch {
      memory = null;
    }
  }
  if (memory && (now - memory.at > SHARE_MAX_AGE_MS || memory.at > now + 60_000)) {
    clearSharedPayload();
  }
  return memory;
}

/**
 * Claims a share for its one link, just before the request that makes it. False when the page
 * made it, or started to, already. The share leaves the storage of the tab, so another load of
 * the page never makes the link again. It stays in the memory of the page, for the screen.
 */
export function claimSharedPayload(id: string): boolean {
  if (used.has(id)) return false;
  used.add(id);
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // nothing kept
  }
  return true;
}

/** True when the page made the link of this share, or started to. */
export function sharedPayloadUsed(id: string): boolean {
  return used.has(id);
}

/** Forgets the share: sign-out, and "Done". */
export function clearSharedPayload(): void {
  memory = null;
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // nothing kept
  }
}
