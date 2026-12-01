import { RANDOM_SLUG_ALPHABET } from "../../shared/slug";
import { sha256Hex } from "./crypto";

/** 10 codes of 12 characters (about 59 bits each), shown as xxxx-xxxx-xxxx. */
export const RECOVERY_CODE_COUNT = 10;
const CODE_LENGTH = 12;

export function generateRecoveryCodes(): string[] {
  const n = RANDOM_SLUG_ALPHABET.length;
  const limit = 256 - (256 % n);
  const codes: string[] = [];
  while (codes.length < RECOVERY_CODE_COUNT) {
    const chars: string[] = [];
    while (chars.length < CODE_LENGTH) {
      for (const b of crypto.getRandomValues(new Uint8Array(32))) {
        if (b < limit && chars.length < CODE_LENGTH)
          chars.push(RANDOM_SLUG_ALPHABET[b % n] as string);
      }
    }
    const code = chars.join("");
    codes.push(`${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`);
  }
  return codes;
}

/** Lowercase, without spaces and hyphens. */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(`clck-recovery:${normalizeRecoveryCode(code)}`);
}
