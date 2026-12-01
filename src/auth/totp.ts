import { Secret, TOTP } from "otpauth";

/** Authenticator-app codes: 6 digits, 30 seconds, SHA-1 (what every app supports). */
const PERIOD = 30;

function totp(secretBase32: string, label = "CLCK"): TOTP {
  return new TOTP({
    issuer: "CLCK",
    label,
    algorithm: "SHA1",
    digits: 6,
    period: PERIOD,
    secret: Secret.fromBase32(secretBase32),
  });
}

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

/** The otpauth:// URI for the QR code. */
export function totpUri(secretBase32: string, email: string): string {
  return totp(secretBase32, email).toString();
}

/**
 * Checks a code. Returns the time step it belongs to, or null. A code of a step at or
 * before `lastUsedStep` is refused, so a code works one time.
 */
export function checkTotp(
  secretBase32: string,
  code: string,
  lastUsedStep: number | null,
  now = Date.now(),
): number | null {
  const token = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(token)) return null;
  const delta = totp(secretBase32).validate({
    token,
    timestamp: now,
    window: 1,
    afterCounter: lastUsedStep,
  });
  if (delta === null) return null;
  return Math.floor(now / 1000 / PERIOD) + delta;
}
