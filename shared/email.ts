export const EMAIL_MAX = 254;

/** Lowercase and trimmed, or null when it does not look like an email address. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX) return null;
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}
