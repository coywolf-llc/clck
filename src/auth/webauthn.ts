import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { PasskeyRow } from "../db/types";
import type { AppEnv } from "../env";
import { adminOrigin, primaryHostname } from "../http/host";
import { ServiceError } from "../links/service";
import { fromB64url } from "./crypto";

/**
 * Passkeys (spec section 10). The RP ID is PRIMARY_DOMAIN. Discoverable credentials,
 * user verification required, attestation none. The challenge is made on the server and
 * works one time. For registration it is kept in auth_challenges. For sign-in it is in a
 * signed ID, and the database is written only after a valid passkey (auth/challenges.ts).
 */

/** ES256, Ed25519, RS256. */
const ALGORITHMS = [-7, -8, -257];
const TIMEOUT_MS = 5 * 60 * 1000;

export function rpId(env: AppEnv): string {
  return primaryHostname(env);
}

function transports(row: Pick<PasskeyRow, "transports">): string[] | undefined {
  if (!row.transports) return undefined;
  try {
    return JSON.parse(row.transports) as string[];
  } catch {
    return undefined;
  }
}

export function registrationOptions(
  env: AppEnv,
  user: { email: string; webauthnUserId: string },
  existing: Pick<PasskeyRow, "credential_id" | "transports">[],
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: "CLCK",
    rpID: rpId(env),
    userName: user.email,
    userDisplayName: user.email,
    userID: fromB64url(user.webauthnUserId),
    attestationType: "none",
    timeout: TIMEOUT_MS,
    supportedAlgorithmIDs: ALGORITHMS,
    excludeCredentials: existing.map((p) => {
      const t = transports(p);
      return t ? { id: p.credential_id, transports: t } : { id: p.credential_id };
    }),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export interface NewPasskey {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  aaguid: string;
}

/** Verifies a new passkey. Throws ServiceError (400) when it does not pass. */
export async function verifyRegistration(
  env: AppEnv,
  url: URL,
  response: unknown,
  expectedChallenge: string,
): Promise<NewPasskey> {
  let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge,
      expectedOrigin: adminOrigin(env, url),
      expectedRPID: rpId(env),
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
  } catch {
    throw new ServiceError(400, "passkey_failed", "The passkey could not be checked. Try again.");
  }
  if (!result.verified) {
    throw new ServiceError(400, "passkey_failed", "The passkey could not be checked. Try again.");
  }
  const info = result.registrationInfo;
  const fromClient = (response as RegistrationResponseJSON).response?.transports;
  return {
    credentialId: info.credential.id,
    publicKey: info.credential.publicKey,
    counter: info.credential.counter,
    transports: Array.isArray(fromClient) ? fromClient.filter((t) => typeof t === "string") : [],
    deviceType: info.credentialDeviceType,
    backedUp: info.credentialBackedUp,
    aaguid: info.aaguid,
  };
}

export function authenticationOptions(env: AppEnv): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: rpId(env),
    allowCredentials: [],
    userVerification: "required",
    timeout: TIMEOUT_MS,
  });
}

/** Verifies a passkey sign-in. Returns the new counter. Throws ServiceError (400). */
export async function verifyAuthentication(
  env: AppEnv,
  url: URL,
  response: unknown,
  expectedChallenge: string,
  passkey: PasskeyRow,
): Promise<number> {
  try {
    const t = transports(passkey);
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge,
      expectedOrigin: adminOrigin(env, url),
      expectedRPID: rpId(env),
      requireUserVerification: true,
      credential: {
        id: passkey.credential_id,
        publicKey: new Uint8Array(passkey.public_key),
        counter: passkey.counter,
        ...(t ? { transports: t } : {}),
      },
    });
    if (!result.verified) throw new Error("not verified");
    return result.authenticationInfo.newCounter;
  } catch {
    throw new ServiceError(400, "passkey_failed", "The passkey could not be checked. Try again.");
  }
}

/** The credential ID of a WebAuthn response, if it has a valid one. */
export function credentialIdOf(response: unknown): string | null {
  if (typeof response !== "object" || response === null) return null;
  const id = (response as { id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0 || id.length > 1024) return null;
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

/** The user handle of an authentication response, or null. */
export function userHandleOf(response: unknown): string | null {
  const handle = (response as { response?: { userHandle?: unknown } } | null)?.response?.userHandle;
  return typeof handle === "string" && handle.length > 0 ? handle : null;
}
