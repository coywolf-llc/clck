/**
 * The URL rules for a webhook (docs/plan-phase-3.md, section 3, "Webhooks", Q85). Every rule
 * is here, in one function, so the admin form, the save, and every send check a URL the same
 * way. The Worker checks a URL when a webhook is saved and again before each send
 * (src/webhooks/url.ts adds the hostnames of the install).
 *
 * The rules read the URL after the URL parser (`new URL()`), never the typed text. The parser
 * turns every form of an IPv4 address (`0x7f.1`, `2130706433`, `0177.0.0.1`, `127.1`) into
 * `127.0.0.1`, decodes `%6c%6fcalhost`, and turns Unicode into punycode. So a rule on the
 * parsed hostname also sees the forms that hide an address or a local name. The parser keeps
 * a dot at the end (`localhost.`) and an empty label (`a..b`), so those are refused too.
 *
 * The stored URL is `url.href`, so what was checked is what is sent.
 *
 * A Worker cannot look up DNS before `fetch()`, so these rules cannot see the address that a
 * public name points to (R33). `docs/setup.md` has the check for the owner.
 *
 * No runtime APIs other than `URL`, so the Worker, the admin, and Node.js load this file.
 */

/** The longest webhook URL, after the parser. */
export const WEBHOOK_URL_MAX = 2048;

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

export type WebhookUrlProblem =
  | "invalid"
  | "not_https"
  | "user_info"
  | "port"
  | "fragment"
  | "too_long"
  | "ip_address"
  | "trailing_dot"
  | "empty_label"
  | "no_dot"
  | "bad_name"
  | "local_name"
  | "install_host";

export const WEBHOOK_URL_TEXT: Record<WebhookUrlProblem, string> = {
  invalid: "Type a full URL, for example https://hooks.example.com/clck.",
  not_https: "A webhook URL must start with https://.",
  user_info: "A webhook URL cannot have a user name or a password.",
  port: "A webhook URL cannot have a port. Port 443 is used.",
  fragment: "A webhook URL cannot have a # part.",
  too_long: `A webhook URL can have at most ${WEBHOOK_URL_MAX} characters.`,
  ip_address: "A webhook URL needs a domain name, not an IP address.",
  trailing_dot: "The domain name of a webhook URL cannot end with a dot.",
  empty_label: "The domain name of a webhook URL cannot have two dots in a row.",
  no_dot: "The domain name of a webhook URL needs at least one dot, for example hooks.example.com.",
  bad_name:
    "Each part of the domain name can have letters, digits, and hyphens (-), and cannot start or end with a hyphen.",
  local_name: "A webhook URL cannot use a local or internal name, such as localhost or .internal.",
  install_host: "A webhook URL cannot use a domain of this CLCK install.",
};

export type WebhookUrlCheck =
  | {
      ok: true;
      /** The URL as the parser writes it (`url.href`). Store and send this text. */
      url: string;
      /** The hostname, lowercase. */
      host: string;
    }
  | { ok: false; code: WebhookUrlProblem; message: string };

/**
 * One label of a DNS name: letters, digits, and hyphens, 1 to 63, no hyphen at an end. No
 * lookbehind: the admin bundle loads this file, and Safari before 16.4 cannot parse one.
 */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const problem = (code: WebhookUrlProblem): WebhookUrlCheck => ({
  ok: false,
  code,
  message: WEBHOOK_URL_TEXT[code],
});

/**
 * Checks a webhook URL. `installHosts` are the hostnames of this install (every row of
 * `domains`, and `PRIMARY_DOMAIN`): a webhook never calls the app itself. The admin form
 * passes the hostnames that it knows. The server always passes all of them.
 */
export function checkWebhookUrl(
  input: unknown,
  installHosts: readonly string[] = [],
): WebhookUrlCheck {
  if (typeof input !== "string" || input.trim() === "") return problem("invalid");
  if (input.length > WEBHOOK_URL_MAX) return problem("too_long");
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return problem("invalid");
  }
  if (url.protocol !== "https:") return problem("not_https");
  if (url.username !== "" || url.password !== "") return problem("user_info");
  // The parser drops the default port (443), so any port here is another port.
  if (url.port !== "") return problem("port");
  // `https://a.example/#` has an empty `hash` and a "#" in `href`.
  if (url.hash !== "" || url.href.includes("#")) return problem("fragment");
  if (url.href.length > WEBHOOK_URL_MAX) return problem("too_long");

  const host = url.hostname.toLowerCase();
  // IPv6 (`[::1]`, `[::ffff:7f00:1]`) and IPv4 in any form: the parser has made every IPv4
  // form into four decimal numbers.
  if (host.startsWith("[") || host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return problem("ip_address");
  }
  if (host.endsWith(".")) return problem("trailing_dot");
  const labels = host.split(".");
  if (labels.some((l) => l === "")) return problem("empty_label");
  if (labels.length < 2) return problem("no_dot");
  if (host.length > 253 || !labels.every((l) => LABEL.test(l))) return problem("bad_name");
  // A last label of digits only is an IPv4 form to the parser. It never gets here, but a
  // top-level domain always has a letter.
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return problem("ip_address");
  for (const suffix of LOCAL_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return problem("local_name");
  }
  const own = new Set(installHosts.map((h) => h.trim().toLowerCase().replace(/\.$/, "")));
  if (own.has(host)) return problem("install_host");
  return { ok: true, url: url.href, host };
}

/**
 * Second-level names under a two-letter country domain that are registries, not owners, such
 * as `co.uk` and `com.au`: the name that someone owns has three labels there.
 */
const REGISTRY_LABELS = ["co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go"];

/** The likely name of the DNS zone of a hostname: its last two labels, or three under `co.uk`. */
function likelyZone(hostname: string): string {
  const labels = hostname.trim().toLowerCase().replace(/\.$/, "").split(".");
  const tld = labels[labels.length - 1] ?? "";
  const second = labels[labels.length - 2] ?? "";
  const n = tld.length === 2 && REGISTRY_LABELS.includes(second) ? 3 : 2;
  return labels.slice(-n).join(".");
}

/**
 * The hostname of this install whose Cloudflare zone a webhook URL seems to be in too, or
 * null. It is a guess from the names (the same last labels), for a warning in the admin form,
 * never a rule: the app does not know the zones.
 *
 * Why a warning: Cloudflare does not run the WAF custom rules and managed rules of a zone on
 * a request that a Worker sends to a hostname of its own zone. The owner must not rely on WAF
 * rules to protect such a receiver from the webhook requests (docs/setup.md, "Webhooks").
 */
export function sameZoneHost(input: unknown, installHosts: readonly string[]): string | null {
  if (typeof input !== "string" || input.trim() === "") return null;
  let host: string;
  try {
    host = new URL(input.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host.includes(".")) return null;
  const zone = likelyZone(host);
  for (const own of installHosts) {
    if (own.includes(".") && likelyZone(own) === zone) return own.trim().toLowerCase();
  }
  return null;
}
