const NAME_MAX = 60;

/** The name the user typed for a passkey, or one made from the browser and OS. */
export function passkeyName(typed: unknown, ua: string | null): string {
  if (typeof typed === "string" && typed.trim()) return typed.trim().slice(0, NAME_MAX);
  return ua ? `Passkey (${ua})`.slice(0, NAME_MAX) : "Passkey";
}
