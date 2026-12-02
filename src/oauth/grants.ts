import { dayOf } from "../../shared/day";
import { matchRedirectUri } from "../../shared/oauth";
import type { OAuthClientListRow } from "../db/oauth-clients";
import {
  type AppAudit,
  type ClientChange,
  clientAuditStatement,
  deleteClientStatement,
  disableClientStatements,
  updateClientStatement,
} from "../db/oauth-clients";
import {
  clientGrantRedirects,
  domainsWithClientGrants,
  endGrantSetStatements,
  endUserGrantsStatements,
  firstDomainWithRedirects,
  GRANT_DELETE_STEP,
  type GrantSet,
  REDIRECT_STEP_URIS,
  type UserGrantReads,
} from "../db/oauth-grants";
import type { OAuthClientRow } from "../db/types";
import { budgetReached } from "../links/create-many";
import { ServiceError } from "../links/service";

/*
 * The steps that end many grants of an app (docs/plan-phase-6.md, "Deletes of many grants"):
 * the removal of an app, and the removal of a redirect URI (a change of a registered app, or
 * "Read again" of a document app). No request ends a number of grants that nobody counted:
 * each request ends at most `GRANT_DELETE_STEP` grants of one domain, counts 8 rows for each in
 * `write_usage.api_rows` behind the budget gate, and writes one `oauth_grants_ended` row. While
 * grants are left, the answer is `202` and the same request goes on. When the rows do not fit
 * in the budget, the whole batch is rolled back: `429`, and nothing changes.
 *
 * Each step leaves a safe state: the app is disabled first, so no token of it works and no new
 * grant can be approved between the steps, and rows are deleted after.
 */

/** The answer of one request of a step: the work is done, or grants are left. */
export type StepResult<T> = { done: true; value: T } | { done: false; left: number };

/**
 * A batch failed at a constraint that is not the budget gate (Phase 6 review, O4): a foreign
 * key or a unique index, because a row changed between the caller's read and its batch. D1
 * rolled the batch back, so nothing was written. A caller that can read why catches it and
 * gives the reason (`202` while grants are left); else this `409` is the answer.
 */
export class StepRace extends ServiceError {
  constructor() {
    super(
      409,
      "changed",
      "Something changed at the same time, and nothing was written. Run the step again.",
    );
  }
}

/**
 * The constraint that the budget gate fails at: the CHECK of `write_usage.clicks_stopped`
 * (`apiBudgetGate()` tries to write `2`). No other statement of a step writes that column.
 */
const GATE_FAILED = /CHECK constraint failed: clicks_stopped/i;

/**
 * Runs a batch whose first statement may be the budget gate. Only the gate's own constraint is
 * `429 budget_reached`. Any other constraint is a `StepRace`: never the budget text, and never
 * a `Retry-After` of tomorrow.
 */
export async function runGated(
  db: D1Database,
  statements: D1PreparedStatement[],
  now: number,
): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (e) {
    if (e instanceof Error && GATE_FAILED.test(e.message)) throw budgetReached(now);
    if (e instanceof Error && /constraint failed/i.test(e.message)) throw new StepRace();
    throw e;
  }
}

/** The statements of one step on one domain, with the budget gate first. */
function stepStatements(
  db: D1Database,
  domain: { domain_id: number; hostname: string },
  set: GrantSet,
  n: number,
  app: { id: number; name: string },
  d1WriteBudget: number,
  audit: AppAudit,
  /** Statements to put right after the gate: the audit rows and the disable of the app. */
  first: D1PreparedStatement[],
): D1PreparedStatement[] {
  const [gate, ...step] = endGrantSetStatements(
    db,
    domain.domain_id,
    set,
    n,
    { day: dayOf(audit.now), d1WriteBudget },
    { ...audit, target: `${app.name} on ${domain.hostname}` },
  );
  return [gate as D1PreparedStatement, ...first, ...step];
}

/**
 * One request of the removal of an app, after the owner typed its name (checked by the caller):
 * `oauth_app_removed` first (each request is a confirmed removal), the app disabled, at most
 * `GRANT_DELETE_STEP` grants of the first domain that has some, and the app row when no grant is
 * left on any domain. Done when the app row is gone.
 */
export async function removeAppStep(
  db: D1Database,
  app: OAuthClientRow,
  d1WriteBudget: number,
  audit: AppAudit,
): Promise<StepResult<null>> {
  const domains = await domainsWithClientGrants(db, app.id);
  const total = domains.reduce((sum, d) => sum + d.n, 0);
  const domain = domains[0];
  const first = [
    clientAuditStatement(db, app.id, "oauth_app_removed", audit),
    ...disableClientStatements(db, app.id, audit),
  ];
  const n = domain ? Math.min(domain.n, GRANT_DELETE_STEP) : 0;
  const statements = domain
    ? stepStatements(
        db,
        domain,
        { kind: "client", clientId: app.id },
        n,
        app,
        d1WriteBudget,
        audit,
        first,
      )
    : first;
  const results = await runGated(db, [...statements, deleteClientStatement(db, app.id)], audit.now);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 1) return { done: true, value: null };
  return { done: false, left: Math.max(0, total - n) };
}

/**
 * The grants of an app that a change of its redirect URIs ends, on the first domain that has
 * some: the grants whose redirect URI one of `removed` matches (the loopback rule of
 * `matchRedirectUri()`) and none of `kept` does. Two D1 calls, whatever the number of domains
 * (Phase 6 review, C5): the redirect URIs that the app's grants have, and the grants of the
 * first domain with one of the URIs that go. At most `REDIRECT_STEP_URIS` URIs in one step; a
 * loopback app can have more (one for each port), and the next step takes the next ones.
 */
async function grantsOfRemovedUris(
  db: D1Database,
  app: OAuthClientRow,
  removed: readonly string[],
  kept: readonly string[],
): Promise<{ domain_id: number; hostname: string; ids: number[]; left: number } | null> {
  if (removed.length === 0) return null;
  const gone = (await clientGrantRedirects(db, app.id)).filter(
    (uri) => matchRedirectUri(uri, removed) !== null && matchRedirectUri(uri, kept) === null,
  );
  const found = await firstDomainWithRedirects(db, app.id, gone.slice(0, REDIRECT_STEP_URIS));
  if (!found) return null;
  // With more URIs than one step names, grants are left that this step did not count.
  const more = gone.length > REDIRECT_STEP_URIS ? 1 : 0;
  return {
    domain_id: found.domain_id,
    hostname: found.hostname,
    ids: found.ids,
    left: Math.max(found.total - found.ids.length, more),
  };
}

/** A change of an app that the owner asked for, with the state it must end in. */
export interface AppChange extends ClientChange {
  /** With `redirect_uris`: whether the app is off when the change is done. */
  disabled?: boolean;
}

/**
 * One request of a change of an app (`PATCH`, or "Read again" of a document app). When the new
 * `redirect_uris` leave out a URI that grants were approved with (matched with the loopback rule
 * of `matchRedirectUri()`, and not matched by a URI that stays), those grants end first, in
 * steps: the app is disabled (with `oauth_app_disabled` when it was on), and at most
 * `GRANT_DELETE_STEP` of them end on one domain in each request. The stored URIs stay as they
 * were until no such grant is left, so each request finds the same grants again. Then the change
 * is written in one batch with its audit rows, and the app is on or off as `change.disabled`
 * says.
 */
export async function changeAppStep(
  db: D1Database,
  app: OAuthClientRow,
  change: AppChange,
  d1WriteBudget: number,
  audit: AppAudit,
): Promise<StepResult<OAuthClientListRow | null>> {
  const oldUris = JSON.parse(app.redirect_uris) as string[];
  const newUris =
    change.redirect_uris === undefined ? oldUris : (JSON.parse(change.redirect_uris) as string[]);
  const removed = oldUris.filter((u) => !newUris.includes(u));
  const domain = await grantsOfRemovedUris(db, app, removed, newUris);
  if (domain) {
    const ids = domain.ids.slice(0, GRANT_DELETE_STEP);
    const left = domain.left;
    await runGated(
      db,
      stepStatements(
        db,
        domain,
        { kind: "ids", ids },
        ids.length,
        app,
        d1WriteBudget,
        audit,
        disableClientStatements(db, app.id, audit),
      ),
      audit.now,
    );
    return { done: false, left };
  }
  // No grant of a removed URI is left: the change itself.
  const { disabled, ...fields } = change;
  const update: ClientChange = { ...fields };
  if (disabled !== undefined) {
    update.disabled_at = disabled ? (app.disabled_at ?? audit.now) : null;
  }
  const statements: D1PreparedStatement[] = [];
  const changed =
    (fields.name !== undefined && fields.name !== app.name) ||
    (fields.redirect_uris !== undefined && fields.redirect_uris !== app.redirect_uris) ||
    (fields.members !== undefined && fields.members !== app.members) ||
    (fields.secret_hash !== undefined && fields.secret_hash !== app.secret_hash) ||
    (fields.document_hash !== undefined && fields.document_hash !== app.document_hash);
  if (changed) statements.push(clientAuditStatement(db, app.id, "oauth_app_changed", audit));
  // The state of now, which the steps may have changed: read it in the statements.
  if (disabled === true) statements.push(...disableClientStatements(db, app.id, audit).slice(0, 1));
  if (disabled === false) {
    statements.push(
      db
        .prepare(
          `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
           SELECT ?2, 'oauth_app_enabled', ?3, ?4, substr(c.name, 1, 200) FROM oauth_clients c
           WHERE c.id = ?1 AND c.disabled_at IS NOT NULL`,
        )
        .bind(app.id, audit.userId, audit.now, audit.ua),
    );
  }
  const write = updateClientStatement(db, app.id, update, audit.now);
  if (write) statements.push(write);
  if (statements.length === 0) return { done: true, value: null };
  const results = await db.batch(statements);
  const row = (results[results.length - 1]?.results[0] as OAuthClientListRow | undefined) ?? null;
  return { done: true, value: row };
}

/**
 * The statements that end the grants of a user when roles go (Phase 6 review, O1 and O2), for
 * the caller's batch, with what the caller read before: the domains of the user's role rows
 * (`roleDomains`) and the domains that have grants of the user (`withGrants`), from
 * `userGrantReads()`.
 *
 * - `kept` is the list of the domains that keep a role (a role change). The grants end on every
 *   domain that loses its role row, and on every domain where a grant has no role row that
 *   covers it: a leftover of a removal that did not finish, which a role that comes back must
 *   never revive. The caller deletes the role rows first, and inserts new ones after.
 * - `kept` null: the user is removed, and every grant of the user ends.
 *
 * A grant that is approved between the caller's read and the batch is on a domain with a role
 * row, so it is in the list and ends too. All domains are one counted step: the gate counts
 * the most that the domains with grants can have (20 grants each).
 */
export function userGrantEndStatements(
  db: D1Database,
  user: { id: number; email: string },
  read: UserGrantReads,
  kept: ReadonlySet<number> | null,
  d1WriteBudget: number,
  audit: AppAudit,
): D1PreparedStatement[] {
  const hasGrants = new Set(read.withGrants.map((d) => d.domain_id));
  const ids = new Set<number>();
  for (const id of read.roleDomains) if (kept === null || !kept.has(id)) ids.add(id);
  for (const d of read.withGrants) if (kept === null || d.dead > 0) ids.add(d.domain_id);
  const list = [...ids].sort((a, b) => a - b);
  return endUserGrantsStatements(
    db,
    user,
    list,
    { gatedDomains: list.filter((id) => hasGrants.has(id)).length, onlyDead: kept !== null },
    { day: dayOf(audit.now), d1WriteBudget },
    audit,
  );
}
