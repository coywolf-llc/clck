import type { WebhookUrlProblem } from "../../shared/webhook-url";

/**
 * One table of good and bad webhook URLs (Q85). test/node/webhook-url.test.ts runs it in
 * Node.js, test/worker/webhooks.test.ts runs it in the Workers runtime (its URL parser), and
 * the admin form (Task 11) runs it too, so every place checks a URL the same way.
 */

/** The hostnames of the install in every case. */
export const INSTALL_HOSTS = ["links.example.com", "clck.example.org"];

export interface WebhookUrlCase {
  url: string;
  expect: { ok: true; url: string; host: string } | { ok: false; code: WebhookUrlProblem };
}

const bad = (url: string, code: WebhookUrlProblem): WebhookUrlCase => ({
  url,
  expect: { ok: false, code },
});

const good = (url: string, href: string, host: string): WebhookUrlCase => ({
  url,
  expect: { ok: true, url: href, host },
});

export const WEBHOOK_URL_CASES: WebhookUrlCase[] = [
  // Good URLs, with a path and a query. The stored URL is the parser's form.
  good("https://hooks.example.com/clck", "https://hooks.example.com/clck", "hooks.example.com"),
  good(
    "https://Hooks.Example.COM/in/abc?token=s3cr3t&x=1",
    "https://hooks.example.com/in/abc?token=s3cr3t&x=1",
    "hooks.example.com",
  ),
  good("https://hooks.zapier.com:443/a/b", "https://hooks.zapier.com/a/b", "hooks.zapier.com"),
  good(
    "  https://n8n.example.net/webhook/1  ",
    "https://n8n.example.net/webhook/1",
    "n8n.example.net",
  ),
  good("https://例え.jp/hook", "https://xn--r8jz45g.jp/hook", "xn--r8jz45g.jp"),
  good("https://example.com/", "https://example.com/", "example.com"),
  // A subdomain of an install hostname is another host.
  good(
    "https://hooks.links.example.com/",
    "https://hooks.links.example.com/",
    "hooks.links.example.com",
  ),

  // Not https.
  bad("http://hooks.example.com/", "not_https"),
  bad("ftp://hooks.example.com/", "not_https"),
  bad("javascript:alert(1)", "not_https"),
  // A port other than 443.
  bad("https://hooks.example.com:8443/", "port"),
  bad("https://hooks.example.com:80/", "port"),
  // User info.
  bad("https://user:pass@hooks.example.com/", "user_info"),
  bad("https://user@hooks.example.com/", "user_info"),
  // A fragment, also an empty one.
  bad("https://hooks.example.com/#part", "fragment"),
  bad("https://hooks.example.com/#", "fragment"),
  // IPv4 in dotted, decimal, hex, octal, and short form. The parser makes each one 127.0.0.1.
  bad("https://127.0.0.1/", "ip_address"),
  bad("https://10.0.0.1/hook", "ip_address"),
  bad("https://169.254.169.254/latest/meta-data", "ip_address"),
  bad("https://2130706433/", "ip_address"),
  bad("https://0x7f.1/", "ip_address"),
  bad("https://0x7f000001/", "ip_address"),
  bad("https://0177.0.0.1/", "ip_address"),
  bad("https://127.1/", "ip_address"),
  bad("https://127.0.0.1./", "ip_address"),
  bad("https://8.8.8.8/", "ip_address"),
  // IPv6.
  bad("https://[::1]/", "ip_address"),
  bad("https://[::ffff:127.0.0.1]/", "ip_address"),
  bad("https://[2001:db8::1]/", "ip_address"),
  bad("https://[fd00::1]:443/", "ip_address"),
  // Local and internal names.
  bad("https://localhost/", "no_dot"),
  bad("https://foo.localhost/", "local_name"),
  bad("https://%6c%6fcalhost.localhost/", "local_name"),
  bad("https://printer.local/", "local_name"),
  bad("https://metadata.google.internal/", "local_name"),
  bad("https://wiki.intranet/", "local_name"),
  bad("https://db.private/", "local_name"),
  bad("https://ad.corp/", "local_name"),
  bad("https://nas.home/", "local_name"),
  bad("https://router.lan/", "local_name"),
  bad("https://localhost.localdomain/", "local_name"),
  bad("https://nas.home.arpa/", "local_name"),
  bad("https://1.0.0.127.in-addr.arpa/", "local_name"),
  bad("https://hooks.test/", "local_name"),
  bad("https://hooks.invalid/", "local_name"),
  bad("https://hooks.example/", "local_name"),
  bad("https://abcdefghijklmnop.onion/", "local_name"),
  bad("https://name.alt/", "local_name"),
  // A name without a dot.
  bad("https://intranet/", "no_dot"),
  bad("https://receiver/", "no_dot"),
  // A hostname of this install, in any case.
  bad("https://links.example.com/hook", "install_host"),
  bad("https://CLCK.example.org/", "install_host"),
  // A dot at the end (review finding 2): without this rule these would pass the rules above.
  bad("https://localhost./", "trailing_dot"),
  bad("https://foo.internal./", "trailing_dot"),
  bad("https://example.com./", "trailing_dot"),
  bad("https://links.example.com./hook", "trailing_dot"),
  bad("https://example.com。/", "trailing_dot"),
  // An empty label.
  bad("https://a..b/", "empty_label"),
  bad("https://hooks..example.com/", "empty_label"),
  // Labels that a DNS host name cannot have.
  bad("https://ex_ample.com/", "bad_name"),
  bad("https://-hooks.example.com/", "bad_name"),
  // Not a URL, or too long.
  bad("", "invalid"),
  bad("hooks.example.com/clck", "invalid"),
  bad("https://exa mple.com/", "invalid"),
  bad(`https://hooks.example.com/${"a".repeat(2040)}`, "too_long"),
];
