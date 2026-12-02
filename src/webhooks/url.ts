import { checkWebhookUrl, type WebhookUrlCheck } from "../../shared/webhook-url";
import { installHostsStatement } from "../db/webhook-deliveries";
import type { AppEnv } from "../env";

/**
 * The URL rules of shared/webhook-url.ts with the hostnames of this install (Q85): every row
 * of `domains` and `PRIMARY_DOMAIN`. A URL is checked when a webhook is saved and again
 * before every send, so a URL that was changed in the database, or a domain that was added
 * later, is refused at the send (`blocked_url`).
 */

/** The hostnames of the install, from the rows of `domains` and `PRIMARY_DOMAIN`. */
export function installHosts(env: Pick<AppEnv, "PRIMARY_DOMAIN">, rows: { hostname: string }[]) {
  const hosts = rows.map((r) => r.hostname);
  if (typeof env.PRIMARY_DOMAIN === "string" && env.PRIMARY_DOMAIN.trim() !== "") {
    hosts.push(env.PRIMARY_DOMAIN);
  }
  return hosts;
}

/** Reads the hostnames of the install and checks a URL. */
export async function checkUrlForSave(
  env: AppEnv,
  db: D1Database,
  url: unknown,
): Promise<WebhookUrlCheck> {
  const rows = (await installHostsStatement(db).all<{ hostname: string }>()).results;
  return checkWebhookUrl(url, installHosts(env, rows));
}

/** Checks a URL before a send, with the hostnames that the round read. */
export function checkUrlForSend(url: string, hosts: readonly string[]): WebhookUrlCheck {
  return checkWebhookUrl(url, hosts);
}
