/**
 * The host rules for a request from the Worker to another host: a public DNS name, never an
 * IP address, a local or internal name, or a hostname of this install. The webhook URL rules
 * (shared/webhook-url.ts, Q85) and the URL rules of a link check (shared/check-url.ts, Q112)
 * use this one function, so both refuse the same hosts.
 *
 * The rules read the hostname after the URL parser (`new URL().hostname`), never the typed
 * text. The parser turns every form of an IPv4 address (`0x7f.1`, `2130706433`,
 * `0177.0.0.1`, `127.1`) into `127.0.0.1`, decodes `%6c%6fcalhost`, and turns Unicode into
 * punycode. So a rule on the parsed hostname also sees the forms that hide an address or a
 * local name. The parser keeps a dot at the end (`localhost.`) and an empty label (`a..b`),
 * so those are refused too.
 *
 * A Worker cannot look up DNS before `fetch()`, so these rules cannot see the address that a
 * public name points to (R33). `docs/setup.md` has the check for the owner.
 *
 * No runtime APIs, so the Worker, the admin, and Node.js load this file.
 */

/**
 * Names that are local or internal, never on the public Internet: the name itself and every
 * name under it. RFC 6761 (`localhost`, `test`, `invalid`, `example`), RFC 6762 (`local`, and
 * the private names of its appendix G: `intranet`, `internal`, `private`, `corp`, `home`,
 * `lan`), RFC 8375 (`home.arpa`), RFC 7686 (`onion`), RFC 9476 (`alt`), `arpa` (reverse
 * lookups and other infrastructure), and `localdomain`.
 */
export const LOCAL_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "intranet",
  "private",
  "corp",
  "home",
  "lan",
  "localdomain",
  "home.arpa",
  "arpa",
  "test",
  "invalid",
  "example",
  "onion",
  "alt",
] as const;

/** Why a hostname is not a public host of another system. */
export type PublicHostProblem =
  | "ip_address"
  | "trailing_dot"
  | "empty_label"
  | "no_dot"
  | "bad_name"
  | "local_name"
  | "install_host";

/**
 * One label of a DNS name: letters, digits, and hyphens, 1 to 63, no hyphen at an end. No
 * lookbehind: the admin bundle loads this file, and Safari before 16.4 cannot parse one.
 */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A hostname as the install compares it: trimmed, lowercase, without a dot at the end. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Why `hostname` (the `hostname` of a parsed URL) is not a public host, or null. The rules
 * run in this order, and the first one that fails is the answer: an IP address in any form,
 * a dot at the end, an empty label, no dot, a label that is not a DNS label (or a name longer
 * than 253 characters), a top-level label of digits only, a local or internal name, and a
 * hostname of this install (`installHosts`, compared without case).
 */
export function publicHostProblem(
  hostname: string,
  installHosts: readonly string[] = [],
): PublicHostProblem | null {
  const host = hostname.toLowerCase();
  // IPv6 (`[::1]`, `[::ffff:7f00:1]`) and IPv4 in any form: the parser has made every IPv4
  // form into four decimal numbers.
  if (host.startsWith("[") || host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return "ip_address";
  }
  if (host.endsWith(".")) return "trailing_dot";
  const labels = host.split(".");
  if (labels.some((l) => l === "")) return "empty_label";
  if (labels.length < 2) return "no_dot";
  if (host.length > 253 || !labels.every((l) => LABEL.test(l))) return "bad_name";
  // A last label of digits only is an IPv4 form to the parser. It never gets here, but a
  // top-level domain always has a letter.
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return "ip_address";
  for (const suffix of LOCAL_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return "local_name";
  }
  const own = new Set(installHosts.map(normalizeHost));
  if (own.has(host)) return "install_host";
  return null;
}
