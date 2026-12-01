/**
 * Passkeys with the native WebAuthn JSON methods (Chrome 129, Firefox 119, Safari 18.4).
 * No client package (plan Q13).
 */

type Json = Record<string, unknown>;

interface PkcStatic {
  parseCreationOptionsFromJSON?: (o: Json) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (o: Json) => PublicKeyCredentialRequestOptions;
  getClientCapabilities?: () => Promise<Record<string, boolean>>;
  isConditionalMediationAvailable?: () => Promise<boolean>;
  signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void>;
}

function pkc(): PkcStatic | undefined {
  return (globalThis as unknown as { PublicKeyCredential?: PkcStatic }).PublicKeyCredential;
}

export class UnsupportedError extends Error {
  constructor() {
    super("This browser cannot use passkeys here. Update it, or use another browser.");
  }
}

export function passkeysSupported(): boolean {
  const p = pkc();
  return Boolean(
    p?.parseCreationOptionsFromJSON &&
      p.parseRequestOptionsFromJSON &&
      typeof navigator !== "undefined" &&
      navigator.credentials,
  );
}

/** True when the browser can offer passkeys in the email field's autofill. */
export async function conditionalAvailable(): Promise<boolean> {
  const p = pkc();
  if (!p || !passkeysSupported()) return false;
  try {
    const caps = await p.getClientCapabilities?.();
    if (caps && typeof caps.conditionalGet === "boolean") return caps.conditionalGet;
  } catch {
    // fall back to the older check
  }
  try {
    return (await p.isConditionalMediationAvailable?.()) === true;
  } catch {
    return false;
  }
}

function toJson(credential: Credential | null): Json | null {
  if (!credential) return null;
  const c = credential as Credential & { toJSON?: () => Json };
  if (typeof c.toJSON !== "function") throw new UnsupportedError();
  return c.toJSON();
}

export async function createPasskey(options: Json): Promise<Json> {
  const p = pkc();
  if (!p?.parseCreationOptionsFromJSON) throw new UnsupportedError();
  const credential = await navigator.credentials.create({
    publicKey: p.parseCreationOptionsFromJSON(options),
  });
  const json = toJson(credential);
  if (!json) throw new UnsupportedError();
  return json;
}

export async function getPasskey(
  options: Json,
  conditional: boolean,
  signal?: AbortSignal,
): Promise<Json | null> {
  const p = pkc();
  if (!p?.parseRequestOptionsFromJSON) throw new UnsupportedError();
  const request: CredentialRequestOptions = { publicKey: p.parseRequestOptionsFromJSON(options) };
  if (conditional) request.mediation = "conditional";
  if (signal) request.signal = signal;
  return toJson(await navigator.credentials.get(request));
}

/** Tells the passkey manager that the server does not know this passkey (after a 404). */
export async function signalUnknownCredential(rpId: string, credentialId: string): Promise<void> {
  try {
    await pkc()?.signalUnknownCredential?.({ rpId, credentialId });
  } catch {
    // The Signal API is a hint only.
  }
}
