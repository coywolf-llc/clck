import { type DumpLimits, readDump } from "../mysqldump.ts";
import type { DumpInput } from "../types.ts";

/**
 * Finds the YOURLS tables in a dump and their prefix. YOURLS 1.9 has three tables:
 * `<prefix>url`, `<prefix>log`, and `<prefix>options` (the default prefix is `yourls_`).
 * The reader decodes no row here: it only sees the names in `CREATE TABLE` and `INSERT`.
 */

export interface YourlsTables {
  prefix: string;
  url: boolean;
  log: boolean;
  options: boolean;
}

export interface DetectResult {
  /** Every prefix that has a `url` table, in the order of the dump. */
  candidates: YourlsTables[];
  /** The prefix, when exactly one was found. */
  prefix: string | null;
}

/** The table prefix: letters, digits, `_` and `$`, as in a MySQL name. */
export const PREFIX_PATTERN = /^[A-Za-z0-9_$]{0,60}$/;

export function yourlsTableNames(prefix: string): { url: string; log: string; options: string } {
  return { url: `${prefix}url`, log: `${prefix}log`, options: `${prefix}options` };
}

export async function detect(
  input: DumpInput,
  limits?: Partial<DumpLimits>,
): Promise<DetectResult> {
  const names = new Set<string>();
  await readDump(input(), {
    tables: {},
    ...(limits ? { limits } : {}),
    onEvent: (event) => {
      if ((event.type === "create" || event.type === "insert") && names.size < 10_000) {
        names.add(event.table);
      }
    },
  });
  const candidates: YourlsTables[] = [];
  for (const name of names) {
    if (!name.endsWith("url")) continue;
    const prefix = name.slice(0, -3);
    if (!PREFIX_PATTERN.test(prefix)) continue;
    const tables = yourlsTableNames(prefix);
    candidates.push({
      prefix,
      url: true,
      log: names.has(tables.log),
      options: names.has(tables.options),
    });
  }
  // A table that only ends in "url" by chance has no log or options table next to it.
  const full = candidates.filter((c) => c.log || c.options);
  const list = full.length > 0 ? full : candidates;
  return { candidates: list, prefix: list.length === 1 ? (list[0] as YourlsTables).prefix : null };
}
