import type { Me } from "./state";

/** A link as the admin API returns it. */
export interface LinkItem {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  title: string | null;
  status_code: 301 | 302 | 307 | 308;
  query_mode: "pass" | "drop";
  utm: {
    source: string | null;
    medium: string | null;
    campaign: string | null;
    term: string | null;
    content: string | null;
    extra: Record<string, string>;
  };
  tags: string[];
  note: string | null;
  source: string;
  external_key: string | null;
  created_at: string;
  updated_at: string;
  /** Only in the "All domains" list. */
  domain?: string;
  /** Only in a list with `stats=1`: the click numbers of the link, without bots. */
  stats?: LinkStats | null;
}

/** The click numbers of a link in the links list (`stats=1`). */
export interface LinkStats {
  /** All-time clicks without bots, with imported clicks and the YOURLS counter. */
  all_time: number;
  /** Clicks of each of the last 14 UTC days, oldest first, today last. */
  last_14_days: number[];
}

/** The base of short links on a domain, as visitors use it. */
export function shortBase(me: Me, hostname: string): string {
  if (me.localMode) {
    return `${location.protocol}//${hostname}${location.port ? `:${location.port}` : ""}`;
  }
  return `https://${hostname}`;
}

export const SOURCE_LABELS: Record<string, string> = {
  admin: "Admin",
  api: "API",
  emdash: "EmDash",
  "yourls-import": "YOURLS import",
  "csv-import": "CSV import",
};
