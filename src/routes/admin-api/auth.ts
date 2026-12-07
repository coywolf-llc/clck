import { githubRepo } from "../../../shared/github-repo.mjs";
import {
  compareVersions,
  formatVersion,
  parseVersion,
  type ReleaseCode,
  VERSION,
} from "../../../shared/version";
import { visibleDomains } from "../../auth/access";
import { readSignedChallenge, signChallenge, useSignedChallenge } from "../../auth/challenges";
import { logEvent } from "../../auth/events";
import { createSession, endSession, isFresh, readSession } from "../../auth/sessions";
import {
  authenticationOptions,
  credentialIdOf,
  userHandleOf,
  verifyAuthentication,
} from "../../auth/webauthn";
import { readConfig } from "../../config";
import { ensurePrimaryDomain, findDomainByHostname } from "../../db/domains";
import { countUserPasskeys, findPasskeyByCredentialId, markPasskeyUsed } from "../../db/passkeys";
import { first } from "../../db/query";
import { countUnusedRecoveryCodes } from "../../db/recovery-codes";
import { readUpdateState, type UpdateState } from "../../db/release";
import { findUserById } from "../../db/users";
import { fathomToken } from "../../fathom/client";
import { json, jsonError } from "../../http/errors";
import { isLocalMode, primaryHostname } from "../../http/host";
import { safetyKey } from "../../safety/service";
import type { AdminApp } from "./index";
import { AUTH_BODY_MAX, isOwner, jsonBody, requireSession } from "./index";

/** The update check in `/me`, for the owner (docs/spec.md section 12, "The version of CLCK"). */
export interface UpdateInfo {
  /** The check is on (the default). */
  check: boolean;
  /** The latest release on GitHub ("1.1.0"), or null: none, not known, or the check is off. */
  latest: string | null;
  /** The latest release is higher than the version of this Worker. The Worker compares. */
  newer: boolean;
  /** When the last check ran, and when a check last got an answer. ISO times, or null. */
  checkedAt: string | null;
  okAt: string | null;
  /** The result of the last check, or null. */
  code: ReleaseCode | null;
  /**
   * The owner's fork on GitHub (`GITHUB_REPO`, `owner/name`), or null. The admin links
   * "Update on GitHub" to it. Also with the check off: the link needs no check.
   */
  repo: string | null;
}

/** What the owner sees of the update check. With the check off, only `check` and `repo`. */
export function updateOf(state: UpdateState | null, repoVar?: unknown): UpdateInfo {
  const repo = githubRepo(repoVar);
  const off: UpdateInfo = {
    check: state?.check ?? true,
    latest: null,
    newer: false,
    checkedAt: null,
    okAt: null,
    code: null,
    repo,
  };
  const status = state?.status ?? null;
  if (!state?.check || !status) return off;
  const latest =
    status.major === null || status.minor === null || status.patch === null
      ? null
      : { major: status.major, minor: status.minor, patch: status.patch };
  const own = parseVersion(VERSION);
  return {
    check: true,
    latest: latest ? formatVersion(latest) : null,
    newer: latest !== null && own !== null && compareVersions(latest, own) > 0,
    checkedAt: new Date(status.checked_at).toISOString(),
    okAt: status.ok_at === null ? null : new Date(status.ok_at).toISOString(),
    code: status.code,
    repo,
  };
}

/** Passkey sign-in, sign-out, and /me (spec section 10). */
export function authRoutes(app: AdminApp): void {
  app.post("/auth/passkey/options", async (c) => {
    const options = await authenticationOptions(c.env);
    // No database write here: this step needs no session (see signChallenge).
    const challengeId = await signChallenge(c.env, "passkey_auth", options.challenge);
    return json({ challengeId, options });
  });

  app.post("/auth/passkey/verify", async (c) => {
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    const challenge = await readSignedChallenge(c.env, body.challengeId, "passkey_auth");
    if (!challenge) {
      return jsonError(400, "challenge_expired", "The sign-in step expired. Try again.");
    }
    const credentialId = credentialIdOf(body.response);
    if (!credentialId) return jsonError(400, "passkey_failed", "The passkey answer is not valid.");
    const passkey = await findPasskeyByCredentialId(c.env.DB, credentialId);
    // 404 tells the browser that this passkey is unknown here (Signal API).
    if (!passkey) {
      return jsonError(404, "unknown_credential", "This passkey is not known here.");
    }
    const user = await findUserById(c.env.DB, passkey.user_id);
    if (!user) return jsonError(404, "unknown_credential", "This passkey is not known here.");
    const handle = userHandleOf(body.response);
    if (handle !== null && handle !== user.webauthn_user_id) {
      return jsonError(400, "passkey_failed", "The passkey could not be checked. Try again.");
    }
    const url = new URL(c.req.url);
    const counter = await verifyAuthentication(
      c.env,
      url,
      body.response,
      challenge.challenge,
      passkey,
    );
    const now = Date.now();
    // A challenge works one time. The only write of this step is after a valid passkey.
    if (!(await useSignedChallenge(c.env.DB, "passkey_auth", challenge, now))) {
      return jsonError(400, "challenge_expired", "The sign-in step expired. Try again.");
    }
    await markPasskeyUsed(c.env.DB, passkey.id, counter, now);
    const ua = c.get("ua");
    await logEvent(c.env.DB, user.id, "sign_in_passkey", ua, now);
    const { setCookie } = await createSession(c.env, user.id, ua, now);
    return json({ user: { id: user.id, email: user.email, role: user.role } }, 200, {
      "Set-Cookie": setCookie,
    });
  });

  app.post("/auth/sign-out", async (c) => {
    const session = await readSession(c.env, c.req.raw);
    // No Clear-Site-Data: it would also delete the trust cookie and the cookies of
    // other sites on the same registrable domain.
    const headers = new Headers();
    if (session) {
      headers.append("Set-Cookie", await endSession(c.env, session.id_hash));
      await logEvent(c.env.DB, session.user_id, "sign_out", c.get("ua"));
    }
    return new Response(null, { status: 204, headers });
  });

  app.get("/me", requireSession(), async (c) => {
    const session = c.get("session");
    const db = c.env.DB;
    const primary = primaryHostname(c.env);
    // The row of the primary domain is read with the other reads, at the same time.
    const [primaryRow, listed, passkeys, recoveryCodes, totp, updateState] = await Promise.all([
      primary ? findDomainByHostname(db, primary) : null,
      visibleDomains(db, session.user),
      countUserPasskeys(db, session.user_id),
      countUnusedRecoveryCodes(db, session.user_id),
      first<{ confirmed_at: number | null }>(
        db,
        "SELECT confirmed_at FROM totp WHERE user_id = ?",
        session.user_id,
      ),
      // The update check, for the owner only: the switch and the last result (one read).
      isOwner(session) ? readUpdateState(db) : null,
    ]);
    // Makes the primary domain row again if PRIMARY_DOMAIN changed (plan Q6): a write only
    // when the row is missing or not primary. Then the domains are read again, after it.
    const domains = (await ensurePrimaryDomain(db, primary, Date.now(), primaryRow))
      ? await visibleDomains(db, session.user)
      : listed;
    return json({
      user: { id: session.user.id, email: session.user.email, role: session.user.role },
      // The version of the Worker (shared/version.ts), for every user.
      version: VERSION,
      // "Ask before links are deleted" of the Account screen: the user's own choice, read with
      // the session (no other read).
      confirmDelete: session.user.confirm_delete !== 0,
      primaryDomain: primary,
      localMode: isLocalMode(c.env),
      // Only the user's domains, each with the user's role on it (Q44). The owner has all.
      domains: domains.map(({ domain: d, role }) => ({
        id: d.id,
        hostname: d.hostname,
        isPrimary: d.is_primary === 1,
        caseSensitive: d.case_sensitive === 1,
        rootMode: d.root_mode,
        rootUrl: d.root_url,
        rootStatus: d.root_status,
        notFoundMode: d.not_found_mode,
        defaultStatus: d.default_status,
        role,
      })),
      methods: {
        passkeys,
        totp: Boolean(totp?.confirmed_at),
        password: session.user.password_hash !== null,
        recoveryCodes,
      },
      session: { fresh: isFresh(session), createdAt: new Date(session.created_at).toISOString() },
      // The Free plan values (docs/setup.md, "Plan limits"): `D1_WRITE_BUDGET` is not 0. The
      // code cannot see the plan of the account, so the notes of the link form use this value
      // (docs/plan-phase-4.md, Q102). A true or false only, for every user, never a var value.
      freePlanValues: readConfig(c.env).d1WriteBudget !== 0,
      // Whether the checks run sends health checks to link destinations (`LINK_HEALTH`, Q128),
      // for the link form and link analytics. A true or false only.
      linkHealth: readConfig(c.env).linkHealth,
      // Whether a Safe Browsing key is set (Q116), for the link form and the links list. A true
      // or false only, never the key.
      safeBrowsing: safetyKey(c.env) !== null,
      // Whether a Fathom token is set (Q121), for the Fathom setting and the reports. A true or
      // false only, never the token.
      fathom: fathomToken(c.env) !== null,
      // Only whether the optional admin token is set, and only for the owner. Never the token.
      ...(isOwner(session)
        ? {
            cloudflare: { configured: Boolean((c.env.CF_API_TOKEN ?? "").trim()) },
            update: updateOf(updateState, c.env.GITHUB_REPO),
          }
        : {}),
    });
  });
}
