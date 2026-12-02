import {
  allowedScopes,
  appNameProblem,
  grantScopes,
  MAX_REDIRECT_URIS,
  OAUTH_SCOPES,
  type OAuthScope,
  REDIRECT_URI_TEXT,
  redirectHost,
  redirectUriProblem,
  scopeLabel,
  scopeText,
} from "../../../shared/oauth";
import { normalizeHost } from "../../../shared/public-host";
import { logEvent } from "../../auth/events";
import { isFresh } from "../../auth/sessions";
import { readConfig } from "../../config";
import {
  type AppAudit,
  clientAuditStatement,
  countClients,
  findClientByClientId,
  findClientById,
  insertClient,
  listClients,
  MAX_APPS,
  type OAuthClientListRow,
  updateClientStatement,
} from "../../db/oauth-clients";
import {
  approveGrant,
  type GrantCursor,
  type GrantListRow,
  grantCountsByClient,
  listDomainGrants,
  listOwnGrants,
  listUserGrants,
  revokeGrant,
} from "../../db/oauth-grants";
import { oauthSwitchOn, readSwitches, writeSwitch } from "../../db/oauth-settings";
import type { OAuthClientRow } from "../../db/types";
import { installHostsStatement } from "../../db/webhook-deliveries";
import { isBudgetGateError } from "../../db/write-usage";
import type { AppEnv } from "../../env";
import { json, jsonError } from "../../http/errors";
import { isLocalMode, issuerOrigin } from "../../http/host";
import { budgetReached } from "../../links/create-many";
import { onlyKnownFields, ServiceError } from "../../links/service";
import { CLIENT_ID_URL_TEXT, clientIdUrlProblem } from "../../oauth/clients";
import { readClientDocument } from "../../oauth/document";
import { authorizationRedirect } from "../../oauth/errors";
import { type AppChange, changeAppStep, removeAppStep } from "../../oauth/grants";
import {
  type AuthorizationCheck,
  allowedFor,
  type CheckedRequest,
  checkAuthorizationRequest,
  deniedRedirect,
  screenView,
} from "../../oauth/request";
import { isSwitchKey, SWITCHES } from "../../oauth/settings";
import {
  CODE_TTL_MS,
  GRANT_TTL_MS,
  makeClientId,
  makeClientSecret,
  makeCode,
} from "../../oauth/tokens";
import { installHosts } from "../../webhooks/url";
import type { AdminApp } from "./index";
import { isOwner, jsonBody, noFields, requireFresh, requireSession } from "./index";

/**
 * The app registry and the switches (docs/plan-phase-6.md, section 3, "Step 3", Task 4). Owner
 * only: an editor and a viewer get `403` on every route. Every change needs a session younger
 * than 15 minutes, and a body with a field that a route does not know gets `400 unknown_field`.
 *
 * - No answer has a client secret, except the one answer that makes it, and none has its hash.
 * - An app becomes known only here, started by the owner (Q154): a registered app, or a
 *   document app whose URL the owner typed and whose host the owner typed again. No route
 *   allows an app from an authorization request.
 * - The read of a metadata document is the one request of these routes to another host
 *   (src/oauth/document.ts). It stores nothing; "allow" reads the document again and stores it
 *   only when its hash is the hash that the owner saw.
 * - A removal of an app, and a change that removes a redirect URI with grants, end grants in
 *   counted steps (src/oauth/grants.ts): `202` while grants are left, `429` when the rows do not
 *   fit in the budget.
 */

type Ctx = {
  get(k: "session"): { user_id: number };
  get(k: "ua"): string | null;
};

const audit = (c: Ctx): AppAudit => ({
  userId: c.get("session").user_id,
  ua: c.get("ua"),
  now: Date.now(),
});

const id = (value: string): number => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : -1;
};

const notFound = () => new ServiceError(404, "not_found", "There is no such app.");

/** An app as the registry shows it: never the secret or its hash. */
function appView(row: OAuthClientListRow, grants: number) {
  const uris = JSON.parse(row.redirect_uris) as string[];
  return {
    id: row.id,
    clientId: row.client_id,
    kind: row.kind,
    name: row.name,
    redirectUris: uris,
    redirectHosts: [...new Set(uris.map(redirectHost))],
    confidential: row.confidential === 1,
    members: row.members === 1,
    disabled: row.disabled_at !== null,
    documentReadAt: row.document_read_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    grants,
  };
}

function checkName(value: unknown): string {
  const problem = appNameProblem(value);
  if (problem === null) return (value as string).trim();
  const message =
    problem === "hidden"
      ? "The name cannot have hidden characters (control, direction, or zero-width characters)."
      : "Type a name of 1 to 100 characters.";
  throw new ServiceError(400, "invalid_name", message, "name");
}

/** A checked list of redirect URIs, as the stored JSON text. */
function checkRedirectUris(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECT_URIS) {
    throw new ServiceError(
      400,
      "invalid_redirect_uris",
      `Type 1 to ${MAX_REDIRECT_URIS} redirect URIs.`,
      "redirect_uris",
    );
  }
  value.forEach((uri, i) => {
    const problem = typeof uri === "string" ? redirectUriProblem(uri) : "not_url";
    if (problem !== null) {
      throw new ServiceError(
        400,
        "invalid_redirect_uri",
        REDIRECT_URI_TEXT[problem],
        `redirect_uris.${i}`,
      );
    }
  });
  if (new Set(value).size !== value.length) {
    throw new ServiceError(
      400,
      "invalid_redirect_uris",
      "Each redirect URI can be in the list one time.",
      "redirect_uris",
    );
  }
  return JSON.stringify(value);
}

function checkBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new ServiceError(400, "invalid_request", `${field} must be true or false.`, field);
  }
  return value;
}

async function hostsOf(env: AppEnv): Promise<string[]> {
  const rows = (await installHostsStatement(env.DB).all<{ hostname: string }>()).results;
  return installHosts(env, rows);
}

/** The typed host of a document, compared without case. An empty text never passes. */
function checkConfirm(confirm: unknown, url: string): void {
  const host = new URL(url).hostname;
  const typed = typeof confirm === "string" ? normalizeHost(confirm) : "";
  if (typed === "" || typed !== host) {
    throw new ServiceError(400, "confirm_mismatch", `To confirm, type ${host} exactly.`, "confirm");
  }
}

function documentUrl(value: unknown, hosts: readonly string[]): string {
  if (typeof value !== "string") {
    throw new ServiceError(400, "invalid_url", CLIENT_ID_URL_TEXT.not_url, "url");
  }
  const problem = clientIdUrlProblem(value, hosts);
  if (problem !== null) {
    throw new ServiceError(400, "invalid_url", CLIENT_ID_URL_TEXT[problem], "url");
  }
  return value;
}

/** Reads a document, or throws the error of the read. Stores nothing. */
async function readDocument(url: string, hosts: readonly string[]) {
  const read = await readClientDocument(url, hosts);
  if (read.ok) return read;
  if (read.code === "url") throw new ServiceError(400, "invalid_url", read.message, "url");
  if (read.code === "document") throw new ServiceError(422, "invalid_document", read.message);
  throw new ServiceError(502, "document_unavailable", read.message);
}

/** The answer of a step: `202` with the number of grants left, or the value when done. */
function stepAnswer<T>(
  result: { done: true; value: T } | { done: false; left: number },
  done: (value: T) => Response | Promise<Response>,
): Response | Promise<Response> {
  if (!result.done) return json({ done: false, grantsLeft: result.left }, 202);
  return done(result.value);
}

async function loadApp(db: D1Database, value: string): Promise<OAuthClientRow> {
  const row = await findClientById(db, id(value));
  if (!row) throw notFound();
  return row;
}

async function viewOf(db: D1Database, appId: number) {
  const row = (await listClients(db)).find((r) => r.id === appId);
  if (!row) throw notFound();
  return appView(row, (await grantCountsByClient(db)).get(appId) ?? 0);
}

/**
 * A grant as the Apps screen shows it ("Connected apps"): never a hash, a code, a token, or the
 * redirect URI. `scopes` are the scopes as approved; `scopesNow` are the scopes that work now:
 * those that the role of the user allows now (Q164), and none while the app is disabled, or
 * closed to members for a user who is not the owner (Q161). So the screen can say when a grant
 * gives less than it shows (R122).
 */
function grantView(row: GrantListRow, now: number) {
  const scopes = grantScopes(row.scopes);
  const role = row.user_role;
  const appClosed = role !== "owner" && row.app_members !== 1;
  const appDisabled = row.app_disabled_at !== null;
  const byRole = role === null ? [] : allowedScopes(scopes, role);
  const ended =
    row.exchanged === 1
      ? now >= row.expires_at || (row.refresh_expires_at !== null && now >= row.refresh_expires_at)
      : now >= row.created_at + CODE_TTL_MS;
  return {
    id: row.id,
    domainId: row.domain_id,
    userId: row.user_id,
    /** The owner's list only; null in a user's own list. */
    userEmail: row.user_email,
    app: {
      id: row.client_id,
      name: row.app_name,
      kind: row.app_kind,
      members: row.app_members === 1,
      disabled: appDisabled,
    },
    resource: row.resource,
    scopes,
    scopesNow: appClosed || appDisabled ? [] : byRole,
    /** The user's role on the domain now gives less than the grant (or no role at all). */
    roleLimits: byRole.length < scopes.length,
    /** The user is not the owner, and the app is not open to members now. */
    appClosed,
    /**
     * `active`; `pending` while the app has not exchanged its code (60 seconds); `ended` after
     * the end of the grant, of its refresh token, or of a code that was never exchanged. An
     * ended grant works for nothing, and the daily job deletes it.
     */
    state: ended ? "ended" : row.exchanged === 1 ? "active" : "pending",
    approvedAt: row.created_at,
    lastUsedAt: row.last_used_at,
    /** The grant ends then at the latest (90 days after the approval). */
    endsAt: row.expires_at,
    /** It ends sooner when the app does not refresh its token before this time. */
    idleEndsAt: row.refresh_expires_at,
  };
}

/** The answer of a request that did not pass `checkAuthorizationRequest()`. */
function checkAnswer(check: Exclude<AuthorizationCheck, { kind: "ok" }>): Response {
  switch (check.kind) {
    // Rows 1 to 4: the screen shows the text. No redirect, no link, no client ID.
    case "screen":
      return jsonError(check.code === "oauth_off" ? 404 : 400, check.code, check.message);
    // Rows 5 to 8: back to the app with the OAuth error.
    case "redirect":
      return json(
        { error: { code: check.error, message: check.message }, redirect_to: check.redirectTo },
        400,
      );
    // Rows 9 to 11: the only way is back to the app with `access_denied`.
    case "deny":
      return json(
        { error: { code: check.code, message: check.message }, redirect_to: check.redirectTo },
        403,
      );
  }
}

/** The query of an authorization request in a body: the raw text, as the screen read it. */
function bodyQuery(value: unknown): string {
  if (typeof value !== "string") {
    throw new ServiceError(400, "invalid_request", "Send the query of the request.", "query");
  }
  return value.startsWith("?") ? value.slice(1) : value;
}

/**
 * The scopes that the user checked on the approval screen: 1 to 3 known scopes, each one time,
 * each asked for by the app (400), and each allowed by the user's role now (403). A scope over
 * the role fails the request; it is never cut without a word.
 */
function checkedScopes(value: unknown, request: CheckedRequest): OAuthScope[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    !value.every((s) => (OAUTH_SCOPES as readonly unknown[]).includes(s))
  ) {
    throw new ServiceError(
      400,
      "invalid_scopes",
      "Check at least one scope that the app asked for.",
      "scopes",
    );
  }
  const scopes = value as OAuthScope[];
  if (!scopes.every((s) => request.scopes.includes(s))) {
    throw new ServiceError(
      400,
      "invalid_scopes",
      "Approve only scopes that the app asked for.",
      "scopes",
    );
  }
  const over = scopes.find((s) => !allowedFor(request.role, s));
  if (over !== undefined) {
    throw new ServiceError(
      403,
      "scope_not_allowed",
      `Your role on this domain cannot give ${over}.`,
      "scopes",
    );
  }
  return scopes;
}

/** The cursor of the owner's list: `<user ID>.<grant ID>` of the last grant of a page. */
function grantCursor(value: string | undefined): GrantCursor | null {
  if (value === undefined || value === "") return null;
  const m = /^([1-9]\d{0,15})\.([1-9]\d{0,15})$/.exec(value);
  const userId = Number(m?.[1]);
  const grantId = Number(m?.[2]);
  if (!m || !Number.isSafeInteger(userId) || !Number.isSafeInteger(grantId)) {
    throw new ServiceError(400, "invalid_cursor", "The cursor is not valid.", "cursor");
  }
  return { userId, id: grantId };
}

export function oauthRoutes(app: AdminApp): void {
  for (const path of ["/oauth/apps", "/oauth/apps/*", "/oauth/settings"]) {
    app.use(path, requireSession("owner"));
  }

  // The consent routes of the approval screen (docs/plan-phase-6.md, "The authorization
  // request", Task 6). Every user with a session. Each runs `checkAuthorizationRequest()` on
  // the query of the request: the approve trusts nothing of the read.
  app.use("/oauth/authorization", requireSession());
  app.use("/oauth/authorization/*", requireSession());
  // "Connected apps": every user with a session reads the user's own approvals.
  app.use("/oauth/grants/mine", requireSession());

  const checkOptions = (c: { env: AppEnv; req: { url: string } }) => ({
    issuer: issuerOrigin(c.env, new URL(c.req.url)),
    local: isLocalMode(c.env),
  });

  // What the approval screen shows. Writes nothing.
  app.get("/oauth/authorization", async (c) => {
    const session = c.get("session");
    const query = new URL(c.req.url).search.slice(1);
    const check = await checkAuthorizationRequest(c.env.DB, query, session.user, checkOptions(c));
    if (check.kind !== "ok") return checkAnswer(check);
    const { request } = check;
    return json({
      ...screenView(request, (s) => scopeLabel(s, request.resource)),
      user: { email: session.user.email },
      // False: the screen shows "Sign in again to approve" in place of "Approve" (Q162).
      fresh: isFresh(session),
      grantDays: GRANT_TTL_MS / 86_400_000,
    });
  });

  // Approve: `{ "query", "scopes" }`. A fresh session (Q162). The request is checked again,
  // and the scopes against the role that is read from D1 now. One batch makes the grant with
  // its code (and the usage row), ends the oldest of five grants of the app, and writes
  // `oauth_grant_approved`. The code is only in the answer, in `redirect_to`.
  app.post("/oauth/authorization/approve", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 16 * 1024);
    onlyKnownFields(body, ["query", "scopes"]);
    const query = bodyQuery(body.query);
    const options = checkOptions(c);
    const session = c.get("session");
    const check = await checkAuthorizationRequest(c.env.DB, query, session.user, options);
    if (check.kind !== "ok") return checkAnswer(check);
    const { request } = check;
    const scopes = checkedScopes(body.scopes, request);
    const code = await makeCode();
    const now = Date.now();
    // The rows of an approval count in today's write budget (Phase 6 review, C2). When they
    // do not fit, nothing is written, and the answer is `429 budget_reached`.
    const made = await approveGrant(
      c.env.DB,
      {
        domainId: request.domain.id,
        userId: session.user.id,
        clientId: request.client.id,
        resource: request.resource,
        scopes: scopeText(scopes),
        redirectUri: request.redirectUri,
        codeHash: code.hash,
        codeChallenge: request.codeChallenge,
        codeExpiresAt: now + CODE_TTL_MS,
        expiresAt: now + GRANT_TTL_MS,
        now,
        ua: c.get("ua"),
      },
      readConfig(c.env).d1WriteBudget,
    ).catch((e: unknown) => {
      throw isBudgetGateError(e) ? budgetReached(now) : e;
    });
    if (!made) {
      // A check changed between the read and the batch (the app, a switch, the role, a cap).
      throw new ServiceError(
        409,
        "request_changed",
        "Something changed while you approved. Start again in the app.",
      );
    }
    return json({
      redirect_to: authorizationRedirect(request.redirectUri, {
        code: code.code,
        state: request.state,
        iss: options.issuer,
      }),
    });
  });

  // Deny: `{ "query" }`. Back to the app with `access_denied`. Writes nothing.
  app.post("/oauth/authorization/deny", async (c) => {
    const body = await jsonBody(c.req.raw, 16 * 1024);
    onlyKnownFields(body, ["query"]);
    const options = checkOptions(c);
    const check = await checkAuthorizationRequest(
      c.env.DB,
      bodyQuery(body.query),
      c.get("session").user,
      options,
    );
    if (check.kind === "ok")
      return json({ redirect_to: deniedRedirect(check.request, options.issuer) });
    if (check.kind === "deny") return json({ redirect_to: check.redirectTo });
    return checkAnswer(check);
  });

  // "Connected apps" (docs/plan-phase-6.md, section 3, Task 13). The paths are under
  // /domains/:domainId, so the session and the access to the domain of manageRoutes() run
  // first: a domain without a role gets the same 404 as a domain that does not exist (Q44).
  //
  // `?mine=1`: the user's own grants on the domain, for every member (at most 20). Without it:
  // the grants of the domain with the email address of each user, for the owner only, 100 in
  // an answer (Phase 6 review, C6). `next_cursor` is the `cursor` of the next page, or null.
  // The pages are in the order of the user and then the approval, which the index gives: a
  // page reads the rows that it returns.
  app.get("/domains/:domainId/oauth/grants", async (c) => {
    const session = c.get("session");
    const domain = c.get("domain");
    const mine = c.req.query("mine");
    let rows: GrantListRow[];
    let next: GrantCursor | null = null;
    if (mine === "1") {
      rows = await listUserGrants(c.env.DB, domain.id, session.user_id);
    } else if (mine === undefined) {
      if (!isOwner(session)) {
        return jsonError(403, "forbidden", "Only the owner sees the apps of every user.");
      }
      const page = await listDomainGrants(c.env.DB, domain.id, grantCursor(c.req.query("cursor")));
      rows = page.rows;
      next = page.next;
    } else {
      throw new ServiceError(400, "invalid_request", "Send mine=1, or nothing.", "mine");
    }
    const now = Date.now();
    return json({
      grants: rows.map((r) => grantView(r, now)),
      next_cursor: next ? `${next.userId}.${next.id}` : null,
      // Off: no grant works, and they work again when the owner turns it on.
      oauth: await oauthSwitchOn(c.env.DB),
    });
  });

  // "Connected apps" in one request (Phase 6 review, F5): the user's own grants on every domain
  // that the user can open, each with the hostname of its domain. One read, which names the
  // user of the session: no request for each domain, so one failed request cannot hide every
  // approval. A grant of another user is never in it.
  app.get("/oauth/grants/mine", async (c) => {
    const now = Date.now();
    const [rows, oauth] = await Promise.all([
      listOwnGrants(c.env.DB, c.get("session").user_id),
      oauthSwitchOn(c.env.DB),
    ]);
    return json({
      grants: rows.map((r) => ({ ...grantView(r, now), hostname: r.hostname })),
      oauth,
    });
  });

  // Revoke one grant: its user, or the owner. No fresh session: a revoke only takes access
  // away. One batch: the audit row `oauth_grant_revoked` first (with the person who revoked),
  // then the delete; both statements check, from D1, that the person may. A grant of another
  // user, of another domain, or that does not exist is the same 404, and nothing is written.
  app.delete("/domains/:domainId/oauth/grants/:grantId", async (c) => {
    await noFields(c.req.raw);
    const grantId = id(c.req.param("grantId"));
    const done =
      grantId > 0 &&
      (await revokeGrant(c.env.DB, c.get("domain").id, grantId, {
        userId: c.get("session").user_id,
        ua: c.get("ua"),
        now: Date.now(),
      }));
    if (!done) return jsonError(404, "not_found", "There is no such app approval.");
    return new Response(null, { status: 204 });
  });

  // The registry. Never a secret or its hash.
  app.get("/oauth/apps", async (c) => {
    const [rows, counts] = await Promise.all([
      listClients(c.env.DB),
      grantCountsByClient(c.env.DB),
    ]);
    return json({ apps: rows.map((r) => appView(r, counts.get(r.id) ?? 0)), max: MAX_APPS });
  });

  // Register an app. The secret of a confidential app is in this one answer.
  app.post("/oauth/apps", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 64 * 1024);
    onlyKnownFields(body, ["name", "redirect_uris", "confidential", "members"]);
    const name = checkName(body.name);
    const redirectUris = checkRedirectUris(body.redirect_uris);
    const confidential = checkBoolean(body.confidential, "confidential");
    const members = body.members === undefined ? false : checkBoolean(body.members, "members");
    if ((await countClients(c.env.DB)) >= MAX_APPS) {
      throw new ServiceError(409, "too_many_apps", `An install can have at most ${MAX_APPS} apps.`);
    }
    const secret = confidential ? await makeClientSecret() : null;
    const row = await insertClient(
      c.env.DB,
      {
        client_id: makeClientId(),
        kind: "registered",
        name,
        redirect_uris: redirectUris,
        secret_hash: secret?.hash ?? null,
        members: members ? 1 : 0,
        document_hash: null,
        document_read_at: null,
      },
      { ...audit(c), type: "oauth_app_registered" },
    );
    if (!row) {
      throw new ServiceError(409, "too_many_apps", `An install can have at most ${MAX_APPS} apps.`);
    }
    return json({ app: appView(row, 0), secret: secret?.secret ?? null }, 201);
  });

  // Read a metadata document that the owner typed. Stores nothing.
  app.post("/oauth/apps/document/read", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["url"]);
    const hosts = await hostsOf(c.env);
    const url = documentUrl(body.url, hosts);
    const read = await readDocument(url, hosts);
    const existing = await findClientByClientId(c.env.DB, url);
    return json({
      clientId: url,
      host: new URL(url).hostname,
      name: read.document.name,
      redirectHosts: [...new Set(read.document.redirectUris.map(redirectHost))],
      hash: read.hash,
      appId: existing?.id ?? null,
    });
  });

  // Allow a document app, or replace the stored copy of one ("Read again", with `id`). The owner
  // typed the host of the document (`confirm`). The audit row is written first, then the
  // document is read again, and it is stored only when its hash is the hash the owner saw.
  app.post("/oauth/apps/document", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["url", "hash", "confirm", "id", "disabled"]);
    const hosts = await hostsOf(c.env);
    const url = documentUrl(body.url, hosts);
    if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/.test(body.hash)) {
      throw new ServiceError(
        400,
        "invalid_request",
        "Send the hash of the document that you read.",
        "hash",
      );
    }
    checkConfirm(body.confirm, url);
    const a = audit(c);
    const host = new URL(url).hostname;
    if (body.id !== undefined) {
      // "Read again": the app keeps its ID and its grants. The end state is stated.
      const row = await findClientById(
        c.env.DB,
        typeof body.id === "number" ? id(String(body.id)) : -1,
      );
      if (row?.kind !== "document" || row.client_id !== url) throw notFound();
      const disabled = checkBoolean(body.disabled, "disabled");
      await logEvent(c.env.DB, a.userId, "oauth_app_document_read", a.ua, a.now, host);
      const read = await readDocument(url, hosts);
      if (read.hash !== body.hash) {
        throw new ServiceError(
          409,
          "document_changed",
          "The document changed since you read it. Read it again.",
        );
      }
      const change: AppChange = {
        name: read.document.name,
        redirect_uris: JSON.stringify(read.document.redirectUris),
        document_hash: read.hash,
        document_read_at: a.now,
        disabled,
      };
      const result = await changeAppStep(c.env.DB, row, change, readConfig(c.env).d1WriteBudget, a);
      return stepAnswer(result, async () => json({ app: await viewOf(c.env.DB, row.id) }));
    }
    if (body.disabled !== undefined) onlyKnownFields(body, ["url", "hash", "confirm"]);
    if (await findClientByClientId(c.env.DB, url)) {
      throw new ServiceError(409, "app_exists", "This app is allowed already. Use Read again.");
    }
    if ((await countClients(c.env.DB)) >= MAX_APPS) {
      throw new ServiceError(409, "too_many_apps", `An install can have at most ${MAX_APPS} apps.`);
    }
    await logEvent(c.env.DB, a.userId, "oauth_app_allowed", a.ua, a.now, host);
    const read = await readDocument(url, hosts);
    if (read.hash !== body.hash) {
      throw new ServiceError(
        409,
        "document_changed",
        "The document changed since you read it. Read it again.",
      );
    }
    const row = await insertClient(
      c.env.DB,
      {
        client_id: url,
        kind: "document",
        name: read.document.name,
        redirect_uris: JSON.stringify(read.document.redirectUris),
        secret_hash: null,
        members: 0,
        document_hash: read.hash,
        document_read_at: a.now,
      },
      { ...a, type: null },
    );
    if (!row)
      throw new ServiceError(409, "too_many_apps", `An install can have at most ${MAX_APPS} apps.`);
    return json({ app: appView(row, 0) }, 201);
  });

  // Change an app: `name`, `redirect_uris` (with `disabled`, the state when it is done),
  // `members`, `disabled`. A document app takes its name and redirect URIs from its document.
  app.patch("/oauth/apps/:appId", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 64 * 1024);
    onlyKnownFields(body, ["name", "redirect_uris", "members", "disabled"]);
    const row = await loadApp(c.env.DB, c.req.param("appId"));
    if (Object.keys(body).length === 0) {
      throw new ServiceError(400, "invalid_request", "Send a field to change.");
    }
    const change: AppChange = {};
    if (body.name !== undefined || body.redirect_uris !== undefined) {
      if (row.kind === "document") {
        throw new ServiceError(
          409,
          "document_app",
          "An app allowed by its address takes its name and redirect URIs from its document. Use Read again.",
        );
      }
    }
    if (body.name !== undefined) change.name = checkName(body.name);
    if (body.redirect_uris !== undefined) {
      change.redirect_uris = checkRedirectUris(body.redirect_uris);
      if (body.disabled === undefined) {
        throw new ServiceError(
          400,
          "invalid_request",
          "Send disabled with redirect_uris: the state of the app when the change is done.",
          "disabled",
        );
      }
    }
    if (body.members !== undefined) change.members = checkBoolean(body.members, "members") ? 1 : 0;
    if (body.disabled !== undefined) change.disabled = checkBoolean(body.disabled, "disabled");
    const result = await changeAppStep(
      c.env.DB,
      row,
      change,
      readConfig(c.env).d1WriteBudget,
      audit(c),
    );
    return stepAnswer(result, async () => json({ app: await viewOf(c.env.DB, row.id) }));
  });

  // A new secret for a confidential registered app, in this one answer. The old one stops at
  // once. An app without a secret stays public: register a new app for a confidential one.
  app.post("/oauth/apps/:appId/secret", requireFresh, async (c) => {
    await noFields(c.req.raw);
    const row = await loadApp(c.env.DB, c.req.param("appId"));
    if (row.kind !== "registered" || row.secret_hash === null) {
      throw new ServiceError(
        409,
        "not_confidential",
        "Only an app that was registered with a secret gets a new secret.",
      );
    }
    const a = audit(c);
    const secret = await makeClientSecret();
    const write = updateClientStatement(c.env.DB, row.id, { secret_hash: secret.hash }, a.now);
    await c.env.DB.batch([
      clientAuditStatement(c.env.DB, row.id, "oauth_app_secret_made", a),
      write as D1PreparedStatement,
    ]);
    return json({ secret: secret.secret });
  });

  // Remove an app: `{ "confirm": "<name of the app>" }`, checked here. 204 when the app is gone,
  // 202 while grants are left (the same request again goes on), 429 at the write budget.
  app.delete("/oauth/apps/:appId", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["confirm"]);
    const row = await loadApp(c.env.DB, c.req.param("appId"));
    const typed = typeof body.confirm === "string" ? body.confirm.trim() : "";
    if (typed === "" || typed !== row.name) {
      throw new ServiceError(
        400,
        "confirm_mismatch",
        `To confirm, type ${row.name} exactly.`,
        "confirm",
      );
    }
    const result = await removeAppStep(c.env.DB, row, readConfig(c.env).d1WriteBudget, audit(c));
    return stepAnswer(result, () => new Response(null, { status: 204 }));
  });

  // The switches of the install and of each domain (Q153).
  app.get("/oauth/settings", async (c) => {
    const state = await readSwitches(c.env.DB);
    return json({
      oauth: state.oauth,
      domains: state.domains.map((d) => ({
        id: d.id,
        hostname: d.hostname,
        mcp: d.mcp === 1,
        mcpCreate: d.mcp_create === 1,
        mcpUpdate: d.mcp_update === 1,
      })),
    });
  });

  // One switch on or off: `{ "key", "on", "domainId" }` (`domainId` for a domain's switch
  // only). The audit row is in the batch, and only when the state changes.
  app.put("/oauth/settings", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["key", "on", "domainId"]);
    if (!isSwitchKey(body.key)) {
      throw new ServiceError(400, "invalid_request", "There is no such switch.", "key");
    }
    const on = checkBoolean(body.on, "on");
    const info = SWITCHES[body.key];
    let domainId = 0;
    if (info.scope === "domain") {
      if (typeof body.domainId !== "number" || id(String(body.domainId)) < 0) {
        throw new ServiceError(
          400,
          "invalid_request",
          "Send the domain of the switch.",
          "domainId",
        );
      }
      domainId = body.domainId;
      const exists = (await readSwitches(c.env.DB)).domains.some((d) => d.id === domainId);
      if (!exists) return jsonError(404, "not_found", "There is no such domain.");
    } else if (body.domainId !== undefined) {
      throw new ServiceError(
        400,
        "invalid_request",
        "This switch is for the whole install.",
        "domainId",
      );
    }
    const changed = await writeSwitch(c.env.DB, body.key, domainId, on, audit(c));
    return json({
      key: body.key,
      domainId: info.scope === "domain" ? domainId : null,
      on,
      changed,
    });
  });
}
