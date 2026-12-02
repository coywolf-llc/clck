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
  type DomainGrantCount,
  domainsWithClientGrants,
  endGrantSetStatements,
  GRANT_DELETE_STEP,
  type GrantSet,
  grantRedirects,
} from "../db/oauth-grants";
import type { OAuthClientRow } from "../db/types";
import { budgetReached } from "../links/create-many";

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

/** Runs a batch whose first statement may be the budget gate: a refused gate is `429`. */
export async function runGated(
  db: D1Database,
  statements: D1PreparedStatement[],
  now: number,
): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (e) {
    if (e instanceof Error && /constraint failed/i.test(e.message)) throw budgetReached(now);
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

/** The grants of an app on each domain whose redirect URI is one that the change removes. */
async function grantsOfRemovedUris(
  db: D1Database,
  app: OAuthClientRow,
  removed: readonly string[],
  kept: readonly string[],
): Promise<{ domain_id: number; hostname: string; ids: number[] }[]> {
  const out: { domain_id: number; hostname: string; ids: number[] }[] = [];
  if (removed.length === 0) return out;
  for (const domain of await domainsWithClientGrants(db, app.id)) {
    const ids = (await grantRedirects(db, domain.domain_id, app.id))
      .filter(
        (g) =>
          matchRedirectUri(g.redirect_uri, removed) !== null &&
          matchRedirectUri(g.redirect_uri, kept) === null,
      )
      .map((g) => g.id);
    if (ids.length > 0) out.push({ domain_id: domain.domain_id, hostname: domain.hostname, ids });
  }
  return out;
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
  const pending = await grantsOfRemovedUris(db, app, removed, newUris);
  const domain = pending[0];
  if (domain) {
    const ids = domain.ids.slice(0, GRANT_DELETE_STEP);
    const left = pending.reduce((sum, d) => sum + d.ids.length, 0) - ids.length;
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

/** One request of a step that ends the grants of a user on some domains. */
export interface UserGrantStep {
  /** The counted steps, each with its budget gate, for the caller's batch. */
  statements: D1PreparedStatement[];
  /** The grants that the statements end, and the grants that are left for the next request. */
  ended: number;
  left: number;
}

/**
 * The statements that end the grants of a user on the domains of `pending` (from
 * `domainsWithUserGrants()`), one domain after the other, at most `GRANT_DELETE_STEP` grants in
 * one request ("Deletes of many grants"): the removal of a user, and the removal of the user's
 * role on a domain. Each domain is one counted step (`endGrantSetStatements()`: the budget gate,
 * one `oauth_grants_ended` row with the user's email address and the hostname, the delete, and
 * the rows in `api_rows`). A domain has at most `GRANTS_PER_USER_DOMAIN` grants of a user, so a
 * request takes whole domains. The caller runs them with `runGated()`.
 */
export function userGrantSteps(
  db: D1Database,
  pending: readonly DomainGrantCount[],
  user: { id: number; email: string },
  d1WriteBudget: number,
  audit: AppAudit,
): UserGrantStep {
  const statements: D1PreparedStatement[] = [];
  let ended = 0;
  const total = pending.reduce((sum, d) => sum + d.n, 0);
  for (const domain of pending) {
    const n = Math.min(domain.n, GRANT_DELETE_STEP);
    if (ended > 0 && ended + n > GRANT_DELETE_STEP) break;
    statements.push(
      ...endGrantSetStatements(
        db,
        domain.domain_id,
        { kind: "user", userId: user.id },
        n,
        { day: dayOf(audit.now), d1WriteBudget },
        { ...audit, target: `${user.email} on ${domain.hostname}` },
      ),
    );
    ended += n;
  }
  return { statements, ended, left: Math.max(0, total - ended) };
}
