import { type BioPage, checkBioPage } from "../../shared/bio";
import { dayOf } from "../../shared/day";
import { BioPageSchema } from "../../shared/schemas";
import { readConfig } from "../config";
import {
  BIO_DELETE_ROWS,
  type BioActor,
  bioAdminRead,
  bioDeleteStatements,
  bioLinkIds,
  bioPublicRead,
  bioPublished,
  bioSaveRows,
  bioSaveStatements,
  bioStoredUrls,
} from "../db/bio";
import { findDomainById } from "../db/domains";
import type { DomainRow } from "../db/types";
import { type ApiRows, addApiRows, apiBudgetGate } from "../db/write-usage";
import type { AppEnv } from "../env";
import { budgetReached } from "../links/create-many";
import { parseInput, ServiceError, UnsafeDestinationError } from "../links/service";
import { checkTargetLists, requestSafety, type SafetyTarget } from "../safety/service";
import { type PublicBio, publicBioOf } from "./page";

/**
 * Read and save the link-in-bio page of a domain (docs/plan-phase-4.md, section 3,
 * "Link-in-bio page", Q122, Q124). The routes check the role: every member reads, an editor
 * saves and deletes, and the owner sets the root of the domain (src/routes/admin-api/manage.ts).
 */

/** The public page of a domain at `now`, or null when the domain has no published page. */
export async function publicBio(
  db: D1Database,
  domainId: number,
  now: number,
): Promise<PublicBio | null> {
  return publicBioOf(await bioPublicRead(db, domainId, now));
}

/** Why a short-link item is not on the public page now, or null when it is. */
export type BioItemReason = "missing" | "deleted" | "expired" | "limit_reached" | "flagged";

/** An item for the editor: as it is stored, with its link as it is now. */
export interface BioItemView {
  label: string;
  link_id: number | null;
  url: string | null;
  /** For a short-link item: the link now. Null for a URL item. */
  link: {
    slug: string | null;
    short_url: string | null;
    /** Null when the item is on the public page. */
    reason: BioItemReason | null;
  } | null;
}

/** The page for the editor. */
export interface BioView {
  title: string;
  intro: string | null;
  published: boolean;
  updated_at: string;
  items: BioItemView[];
}

/** The answer of the admin routes: the page (null when there is none) and the root of the domain. */
export interface BioAnswer {
  page: BioView | null;
  /** True when the root of the domain is the page (`root_mode = 'bio'`). */
  is_root: boolean;
}

function itemReason(
  row: {
    slug: string | null;
    deleted_at: number | null;
    expires_at: number | null;
    max_clicks: number | null;
    counted_clicks: number | null;
    safety_status: string | null;
  },
  now: number,
): BioItemReason | null {
  if (row.slug === null) return "missing";
  if (row.deleted_at !== null) return "deleted";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  if (row.max_clicks !== null && (row.counted_clicks ?? 0) >= row.max_clicks) {
    return "limit_reached";
  }
  if (row.safety_status === "flagged") return "flagged";
  return null;
}

/** The page of a domain for the editor. `base` is `https://<hostname>` of the domain. */
export async function getBio(
  db: D1Database,
  domain: Pick<DomainRow, "id" | "root_mode">,
  base: string,
  now: number,
): Promise<BioAnswer> {
  const rows = await bioAdminRead(db, domain.id);
  const first = rows[0];
  const isRoot = domain.root_mode === "bio";
  if (!first) return { page: null, is_root: isRoot };
  const items = rows.flatMap((r): BioItemView[] => {
    if (r.label === null) return [];
    if (r.link_id === null) {
      return [{ label: r.label, link_id: null, url: r.url, link: null }];
    }
    return [
      {
        label: r.label,
        link_id: r.link_id,
        url: null,
        link: {
          slug: r.slug,
          short_url: r.slug === null ? null : `${base}/${r.slug}`,
          reason: itemReason(r, now),
        },
      },
    ];
  });
  return {
    page: {
      title: first.title,
      intro: first.intro,
      published: first.published === 1,
      updated_at: new Date(first.updated_at).toISOString(),
      items,
    },
    is_root: isRoot,
  };
}

/** The largest body of a save: 50 items with long URLs fit with room to spare. */
export const BIO_BODY_MAX = 256 * 1024;

/**
 * Checks a body of a save: a strict schema first (a field that the route does not know is
 * `400 unknown_field`, also inside an item), then the rules of shared/bio.ts (`400
 * invalid_bio` with the field of the problem, for example `items.3.url`).
 */
export function parseBio(body: unknown): BioPage {
  parseInput(BioPageSchema, body);
  const checked = checkBioPage(body);
  if (!checked.ok) {
    throw new ServiceError(400, checked.code, checked.message, checked.field || undefined);
  }
  return checked.page;
}

const unknownLink = (index: number) =>
  new ServiceError(
    400,
    "unknown_link",
    `Item ${index + 1}: the short link is not a link of this domain, or it is deleted. Choose another link.`,
    `items.${index}.link_id`,
  );

const rootFirst = () =>
  new ServiceError(
    409,
    "bio_is_root",
    "Change the root of the domain first. The page is the root of the domain.",
  );

/** The first item whose short link is not a link of the domain that is not deleted, or -1. */
async function firstUnknownLink(db: D1Database, domainId: number, page: BioPage): Promise<number> {
  const ids = page.items.flatMap((i) => (i.link_id === null ? [] : [i.link_id]));
  const found = await bioLinkIds(db, domainId, ids);
  return page.items.findIndex((i) => i.link_id !== null && !found.has(i.link_id));
}

/**
 * The Safe Browsing check of the URL items, before the save (docs/plan-phase-4.md, "Safe
 * Browsing": "A bio item with a URL is checked when the page is saved"). Without a key, no
 * request is made and nothing is read. A match refuses the save (`422 unsafe_destination` with
 * the field of the item). A bio item has no stored result and the checks run does not check it
 * later, so a check that fails also refuses the save (`503`, lead's choice for the most secure
 * option): a URL that nobody checked never goes on the page.
 *
 * Only the URLs that the page does not have now are checked (Task 15, lead's choice): new and
 * changed URLs. A URL that the page keeps, also at another place, was checked by the save that
 * stored it. Each URL costs up to 30 SHA-256 hashes, and a save of 50 URL items took about
 * 5 ms of CPU time (up to 10 ms with long hosts and paths) on a laptop, as the first work of a
 * new process: too much for the 10 ms of a request on the Free plan when it is done on every
 * save.
 */
async function checkUrls(env: AppEnv, domainId: number, page: BioPage): Promise<void> {
  const safety = requestSafety(env);
  if (safety.key === null) return;
  const all: SafetyTarget[] = page.items.flatMap((item, i) =>
    item.url === null ? [] : [{ url: item.url, field: `items.${i}.url` }],
  );
  if (all.length === 0) return;
  const stored = await bioStoredUrls(env.DB, domainId);
  const targets = all.filter((t) => !stored.has(t.url));
  if (targets.length === 0) return;
  const outcome = await checkTargetLists(
    safety,
    targets.map((t) => [t]),
  );
  if (outcome.kind === "off") return;
  if (outcome.kind === "failed") {
    throw new ServiceError(
      503,
      "safety_unavailable",
      "Google Safe Browsing did not answer, so the URLs were not checked. Nothing was saved. Try again in a minute.",
      undefined,
      { "Retry-After": "60" },
    );
  }
  const hit = outcome.hits.find((h) => h !== null);
  if (hit) throw new UnsafeDestinationError(hit.threat, hit.field);
}

/** The count of the gate of the write budget (Q79), with the full `D1_WRITE_BUDGET`. */
function budgetCount(domainId: number, rows: number): ApiRows {
  return { rows, copies: [], domainId };
}

/**
 * Saves the page of a domain and all of its items in one batch (Q122): the gate of the write
 * budget and its usage row first, then the statements of `bioSaveStatements()` (the audit row
 * before the page). A save of 50 items counts 204 rows and writes fewer.
 *
 * Refused before anything is written: an item whose short link is not a link of this domain
 * that is not deleted (`400 unknown_link`), an unpublished page while the page is the root of
 * the domain (`409`), a new or changed URL item that Safe Browsing lists (`422`), and a save
 * that does not fit in today's write budget (`429`).
 */
export async function saveBio(
  env: AppEnv,
  domain: Pick<DomainRow, "id" | "hostname" | "root_mode">,
  page: BioPage,
  actor: Omit<BioActor, "hostname">,
): Promise<void> {
  const db = env.DB;
  if (!page.published && domain.root_mode === "bio") throw rootFirst();
  const unknown = await firstUnknownLink(db, domain.id, page);
  if (unknown !== -1) throw unknownLink(unknown);
  await checkUrls(env, domain.id, page);
  const day = dayOf(actor.now);
  const count = budgetCount(domain.id, bioSaveRows(page.items.length));
  try {
    await db.batch([
      apiBudgetGate(db, day, { kind: "full", budget: readConfig(env).d1WriteBudget }, count),
      addApiRows(db, day, count),
      ...bioSaveStatements(db, domain.id, page, { ...actor, hostname: domain.hostname }, day),
    ]);
  } catch (e) {
    if (!(e instanceof Error && /constraint failed/i.test(e.message))) throw e;
    // A gate failed: the root changed, a link was deleted or moved at the same moment, or the
    // budget. Read again to say which. Nothing was written.
    const now = await findDomainById(db, domain.id);
    if (!page.published && now?.root_mode === "bio") throw rootFirst();
    const gone = await firstUnknownLink(db, domain.id, page);
    if (gone !== -1) throw unknownLink(gone);
    throw budgetReached(actor.now);
  }
}

/**
 * Deletes the page of a domain and its items. `404` when the domain has no page, and `409`
 * while the page is the root of the domain. The audit row comes first in the batch, after the
 * gate of the write budget.
 */
export async function deleteBio(
  env: AppEnv,
  domain: Pick<DomainRow, "id" | "hostname" | "root_mode">,
  actor: Omit<BioActor, "hostname">,
): Promise<void> {
  const db = env.DB;
  if (domain.root_mode === "bio") throw rootFirst();
  if ((await bioPublished(db, domain.id)) === null) {
    throw new ServiceError(404, "not_found", "This domain has no link-in-bio page.");
  }
  const day = dayOf(actor.now);
  const count = budgetCount(domain.id, BIO_DELETE_ROWS);
  try {
    await db.batch([
      apiBudgetGate(db, day, { kind: "full", budget: readConfig(env).d1WriteBudget }, count),
      addApiRows(db, day, count),
      ...bioDeleteStatements(db, domain.id, { ...actor, hostname: domain.hostname }, day),
    ]);
  } catch (e) {
    if (!(e instanceof Error && /constraint failed/i.test(e.message))) throw e;
    if ((await findDomainById(db, domain.id))?.root_mode === "bio") throw rootFirst();
    throw budgetReached(actor.now);
  }
}
