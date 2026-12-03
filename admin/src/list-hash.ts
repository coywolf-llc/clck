/**
 * The search and the filters of the links list in the fragment of the address
 * (`/admin/links#q=spring&tag=promo`), so that Back from a link, and a reload, show the same
 * list. A fragment stays in the browser: it is never sent to the server, and never in a
 * `Referer`. Values that are not known are ignored.
 */

export interface ListHash {
  q: string;
  tag: string;
  source: string;
  sort: "newest" | "clicks";
  channels: "fold" | "only" | "all";
  state: "" | "active" | "expired" | "limit_reached";
  dest: "" | "broken" | "flagged";
}

export const LIST_HASH_DEFAULTS: ListHash = {
  q: "",
  tag: "",
  source: "",
  sort: "newest",
  channels: "fold",
  state: "",
  dest: "",
};

const CHOICES = {
  sort: ["newest", "clicks"],
  channels: ["fold", "only", "all"],
  state: ["", "active", "expired", "limit_reached"],
  dest: ["", "broken", "flagged"],
} as const;

/** The longest text value that the fragment may set (a search or a tag). */
const TEXT_MAX = 200;

/** The list settings of a fragment ("#q=…&tag=…"). A fragment that is not one gives the defaults. */
export function readListHash(hash: string, sources: readonly string[]): ListHash {
  const out = { ...LIST_HASH_DEFAULTS };
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!text.includes("=")) return out;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(text);
  } catch {
    return out;
  }
  const value = (key: string) => params.get(key)?.slice(0, TEXT_MAX) ?? "";
  out.q = value("q");
  out.tag = value("tag");
  const source = value("source");
  if (sources.includes(source)) out.source = source;
  for (const key of ["sort", "channels", "state", "dest"] as const) {
    const v = value(key);
    if ((CHOICES[key] as readonly string[]).includes(v)) (out as Record<string, string>)[key] = v;
  }
  return out;
}

/** The fragment of list settings, "" when every one is at its default. */
export function listHash(settings: ListHash): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(LIST_HASH_DEFAULTS) as (keyof ListHash)[]) {
    const v = settings[key].trim();
    if (v !== LIST_HASH_DEFAULTS[key]) params.set(key, v);
  }
  const text = params.toString();
  return text ? `#${text}` : "";
}
