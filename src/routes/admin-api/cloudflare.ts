import type { Context } from "hono";
import type { TokenInspection } from "../../../shared/cloudflare";
import {
  ADMIN_TOKEN_PERMISSIONS,
  type AdminPermissionId,
  APP_PATHS_WARNING,
  matchesAppPaths,
  permissionLabel,
  RULE_KINDS,
  type RuleKind,
  SECURITY_LEVELS,
  type SecurityLevel,
} from "../../../shared/cloudflare";
import { type AuthEventType, logEvent } from "../../auth/events";
import {
  type AccountInfo,
  cfClient,
  resolveAccount,
  tokenGate,
  verifyToken,
  workerName,
  workerNameProblem,
} from "../../cloudflare/account";
import { type CfClient, CfError } from "../../cloudflare/client";
import {
  addRule,
  cacheRuleFromInput,
  deleteRule,
  getEntrypoint,
  isClckRule,
  type Rule,
  RuleInputError,
  ruleName,
  ruleView,
  updateRule,
  upsertSignInRule,
  wafRuleFromInput,
} from "../../cloudflare/rulesets";
import { workerStatus } from "../../cloudflare/worker";
import {
  applyBaseline,
  BASELINE_IDS,
  type BaselineId,
  baseline,
  certificateStatus,
  dnsConflicts,
  listZones,
  patchSetting,
  purgeHost,
  setSecurityLevel,
  workerDomains,
  type Zone,
  zoneForHost,
  zoneSettings,
} from "../../cloudflare/zones";
import { findDomainByHostname, listDomains } from "../../db/domains";
import { oauthSwitchOn } from "../../db/oauth-settings";
import { json, jsonError } from "../../http/errors";
import { primaryHostname } from "../../http/host";
import type { AdminApp, AdminEnv } from "./index";
import { jsonBody, requireFresh, requireSession } from "./index";
import { normalizeHostname } from "./manage";

type C = Context<AdminEnv>;

interface CfContext {
  client: CfClient;
  account: AccountInfo;
  worker: string;
}

/** A Cloudflare error as a JSON response. It never holds the token. */
function cfErrorResponse(error: CfError): Response {
  const permission = error.permission ? permissionLabel(error.permission) : null;
  const message =
    error.kind === "permission"
      ? permission
        ? `The Cloudflare token is missing a permission: ${permission}. Add it to the token, then try again.`
        : "The Cloudflare token is missing a permission for this change."
      : error.message;
  return json({ error: { code: `cf_${error.kind}`, message, permission } }, 502);
}

async function withCf(c: C, run: (cf: CfContext) => Promise<Response>): Promise<Response> {
  const client = cfClient(c.env);
  if (!client) {
    return jsonError(409, "cf_not_configured", "Set the CF_API_TOKEN secret to use this.");
  }
  try {
    const account = await resolveAccount(client, c.env);
    if (!account) {
      return jsonError(
        409,
        "cf_account_unknown",
        "The token can see more than one account. Set vars.CF_ACCOUNT_ID in wrangler.jsonc and deploy.",
      );
    }
    return await run({ client, account, worker: workerName(c.env) });
  } catch (error) {
    if (error instanceof CfError) return cfErrorResponse(error);
    if (error instanceof RuleInputError) {
      return json(
        { error: { code: "invalid_rule", message: error.message, field: error.field } },
        400,
      );
    }
    throw error;
  }
}

/**
 * Every change to Cloudflare first checks the admin token, for this request: the admin
 * reads the token's own policies (read-only) and compares them with the allow-list. A
 * token with any other permission, or a check that fails, turns all changes off.
 */
async function writeGate(cf: CfContext, zones?: Zone[]): Promise<Response | null> {
  let list = zones;
  if (!list) {
    try {
      list = await listZones(cf.client, cf.account.id);
    } catch (error) {
      if (!(error instanceof CfError)) throw error;
      list = [];
    }
  }
  const gate = await tokenGate(
    cf.client,
    cf.account.id,
    list.map((z) => z.id),
  );
  return gate.ok ? null : writesOff(gate);
}

function writesOff(gate: TokenInspection): Response {
  return json(
    {
      error: {
        code: "cf_writes_off",
        message: `Changes from the admin are off. ${gate.message}`,
        extra: gate.extra,
      },
    },
    409,
  );
}

async function audit(c: C, type: AuthEventType, target: string): Promise<void> {
  await logEvent(c.env.DB, c.get("session").user_id, type, c.get("ua"), Date.now(), target);
}

/**
 * Writes the audit row before the change, so a change is never without a row. When the
 * change fails, a second row says so. Both hold the type and the target only.
 */
async function audited<T>(
  c: C,
  type: AuthEventType,
  target: string,
  write: () => Promise<T>,
): Promise<T> {
  await audit(c, type, target);
  try {
    return await write();
  } catch (error) {
    await audit(c, "cf_change_failed", `${type}: ${target}`);
    throw error;
  }
}

const ZONE_ID = /^[a-f0-9]{32}$/;
const RULE_ID = /^[a-f0-9]{32}$/;

/** The zone and the CLCK hostnames in it. Only zones that hold a CLCK domain are managed. */
async function clckZone(
  c: C,
  cf: CfContext,
  zoneId: string,
): Promise<{ zone: Zone; hostnames: string[]; zones: Zone[] } | Response> {
  if (!ZONE_ID.test(zoneId)) return jsonError(404, "cf_zone_unknown", "There is no such zone.");
  const [zones, domains] = await Promise.all([
    listZones(cf.client, cf.account.id),
    listDomains(c.env.DB),
  ]);
  const zone = zones.find((z) => z.id === zoneId);
  const hostnames = domains
    .map((d) => d.hostname)
    .filter((h) => zone && zoneForHost(zones, h)?.id === zone.id);
  if (!zone || hostnames.length === 0) {
    return jsonError(404, "cf_zone_unknown", "This zone does not hold a CLCK domain.");
  }
  return { zone, hostnames, zones };
}

/**
 * Q184: a block or challenge rule on a path of apps (`matchesAppPaths()`) while apps (OAuth)
 * are on needs `confirmAppPaths: true`, which the admin sends after its warning. It is not
 * refused: the owner may want to limit these paths to the addresses of one client. A `409`
 * without it, before any request to Cloudflare. Returns null when the rule may be saved.
 */
async function appPathsGate(
  c: C,
  kind: RuleKind | "ratelimit",
  rule: Rule,
  body: Record<string, unknown>,
): Promise<Response | null> {
  if (kind !== "waf" || rule.action === "skip" || body.confirmAppPaths === true) return null;
  const hostname = typeof body.hostname === "string" ? body.hostname.trim().toLowerCase() : "";
  const pathPrefix = typeof body.pathPrefix === "string" ? body.pathPrefix.trim() : "";
  if (!matchesAppPaths(pathPrefix, hostname === primaryHostname(c.env))) return null;
  if (!(await oauthSwitchOn(c.env.DB))) return null;
  return jsonError(409, "app_paths_confirm", APP_PATHS_WARNING);
}

function confirmText(body: Record<string, unknown>): string {
  return typeof body.confirm === "string" ? body.confirm.trim() : "";
}

/** The typed confirmation. An empty expected name can never be confirmed. */
function confirmed(body: Record<string, unknown>, expected: string): boolean {
  return expected.trim() !== "" && confirmText(body) === expected;
}

function confirmError(expected: string): Response {
  return jsonError(400, "confirm_mismatch", `To confirm, type ${expected} exactly.`);
}

async function featureCheck(
  id: AdminPermissionId,
  run: () => Promise<unknown>,
): Promise<{ id: AdminPermissionId; ok: boolean | null; message: string | null }> {
  try {
    await run();
    return { id, ok: true, message: null };
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    if (error.kind === "not_found") return { id, ok: true, message: null };
    if (error.kind === "permission") {
      return { id, ok: false, message: `Missing: ${permissionLabel(id)}` };
    }
    return { id, ok: null, message: error.message };
  }
}

/** Cloudflare management (spec section 12). Owner only. Every change needs a fresh session. */
export function cloudflareRoutes(app: AdminApp): void {
  app.use("/cloudflare/*", requireSession("owner"));

  // Connection status, and which permissions the token is missing.
  app.get("/cloudflare/status", async (c) => {
    const client = cfClient(c.env);
    if (!client) return json({ configured: false });
    const accountVar = (c.env.CF_ACCOUNT_ID ?? "").trim() || null;
    try {
      const token = await verifyToken(client, accountVar);
      if (!token.valid) {
        return json({
          configured: true,
          valid: false,
          message: "Cloudflare does not accept the token in CF_API_TOKEN. Replace it.",
        });
      }
      const account = await resolveAccount(client, c.env);
      const worker = workerName(c.env);
      if (!account) {
        return json({
          configured: true,
          valid: true,
          tokenKind: token.kind,
          account: null,
          worker,
          message:
            "The token can see more than one account. Set vars.CF_ACCOUNT_ID in wrangler.jsonc and deploy.",
        });
      }
      let zones: Zone[] = [];
      const zoneCheck = await featureCheck("zone_read", async () => {
        zones = await listZones(client, account.id);
      });
      // The Worker name comes from the configuration (vars.WORKER_NAME), never from a
      // request. A name that is not a script of this account is an error, not "OK".
      let workerError = workerNameProblem(worker);
      let workerCheck: Awaited<ReturnType<typeof featureCheck>> = {
        id: "workers_read",
        ok: null,
        message: workerError,
      };
      if (!workerError) {
        try {
          await client.get(
            `/accounts/${account.id}/workers/scripts/${encodeURIComponent(worker)}/versions`,
            { query: { per_page: 1 }, permission: "workers_read" },
          );
          workerCheck = { id: "workers_read", ok: true, message: null };
        } catch (error) {
          if (!(error instanceof CfError)) throw error;
          if (error.kind === "not_found") {
            workerError = `The token cannot read a Worker named ${worker} in this account. Set vars.WORKER_NAME to the "name" in wrangler.jsonc and deploy.`;
            workerCheck = { id: "workers_read", ok: null, message: "Worker not found" };
          } else if (error.kind === "permission") {
            workerCheck = {
              id: "workers_read",
              ok: false,
              message: `Missing: ${permissionLabel("workers_read")}`,
            };
          } else {
            workerCheck = { id: "workers_read", ok: null, message: error.message };
          }
        }
      }
      const gate = await tokenGate(
        client,
        account.id,
        zones.map((z) => z.id),
      );
      const features = [
        {
          id: "tokens_read" as const,
          ok: gate.checked ? true : null,
          message: gate.checked ? null : "Not readable",
        },
        zoneCheck,
        workerCheck,
      ];
      const primary = primaryHostname(c.env);
      const zone = zoneForHost(zones, primary);
      if (zone) {
        features.push(
          await featureCheck("dns_read", () => dnsConflicts(client, zone.id, primary)),
          await featureCheck("ssl_read", () =>
            client.get(`/zones/${zone.id}/ssl/certificate_packs`, {
              query: { per_page: 5 },
              permission: "ssl_read",
            }),
          ),
          await featureCheck("zone_settings", () => zoneSettings(client, zone.id)),
          await featureCheck("cache_rules", () => getEntrypoint(client, zone.id, "cache")),
          await featureCheck("waf", () => getEntrypoint(client, zone.id, "waf")),
        );
      }
      const checked = new Map(features.map((f) => [f.id, f]));
      return json({
        configured: true,
        valid: true,
        tokenKind: token.kind,
        account,
        worker,
        // Apps (OAuth) are on: a block or challenge rule on their paths gets a warning (Q184).
        oauth: await oauthSwitchOn(c.env.DB),
        primaryZone: zone ? { id: zone.id, name: zone.name } : null,
        workerError,
        writesEnabled: gate.ok,
        tokenCheck: {
          ok: gate.ok,
          checked: gate.checked,
          extra: gate.extra,
          problems: gate.problems,
          message: gate.message,
        },
        features: ADMIN_TOKEN_PERMISSIONS.map((p) => ({
          id: p.id,
          label: p.label,
          use: p.use,
          ok: checked.get(p.id)?.ok ?? null,
          message:
            checked.get(p.id)?.message ??
            (p.id === "cache_purge" ? "Checked when you purge." : null),
        })),
      });
    } catch (error) {
      if (error instanceof CfError) return cfErrorResponse(error);
      throw error;
    }
  });

  // The Worker: secret names, variables, deployment, and versions. Read only.
  app.get("/cloudflare/worker", (c) =>
    withCf(c, async (cf) => {
      // The name is from vars.WORKER_NAME only. It is never taken from the request.
      const problem = workerNameProblem(cf.worker);
      if (problem) return jsonError(409, "cf_worker_name", problem);
      return json({
        worker: cf.worker,
        ...(await workerStatus(cf.client, cf.account.id, cf.worker)),
      });
    }),
  );

  // Zones of the account, for the "Add a custom domain" picker.
  app.get("/cloudflare/zones", (c) =>
    withCf(c, async (cf) => {
      const [zones, domains] = await Promise.all([
        listZones(cf.client, cf.account.id),
        listDomains(c.env.DB),
      ]);
      return json({
        zones: zones.map((z) => ({
          id: z.id,
          name: z.name,
          plan: z.plan,
          status: z.status,
          clckHostnames: domains
            .map((d) => d.hostname)
            .filter((h) => zoneForHost(zones, h)?.id === z.id),
        })),
      });
    }),
  );

  // The four checks for a hostname: zone, DNS conflicts, custom domain, certificate.
  app.get("/cloudflare/domains/check", (c) =>
    withCf(c, async (cf) => {
      const hostname = normalizeHostname(c.env, c.req.query("hostname"));
      if (!hostname) {
        return jsonError(400, "invalid_hostname", "Type a domain name, for example example.com.");
      }
      const zones = await listZones(cf.client, cf.account.id);
      const zone = zoneForHost(zones, hostname);
      const inClck = (await findDomainByHostname(c.env.DB, hostname)) !== null;
      const command = `npm run cf -- domains add ${hostname}`;
      if (!zone) {
        return json({ hostname, inClck, zone: null, command });
      }
      const errors: { step: string; message: string }[] = [];
      const step = async <T>(name: string, run: () => Promise<T>): Promise<T | null> => {
        try {
          return await run();
        } catch (error) {
          if (!(error instanceof CfError)) throw error;
          errors.push({ step: name, message: cfMessage(error) });
          return null;
        }
      };
      const domains = await step("attached", () =>
        workerDomains(cf.client, cf.account.id, { hostname }),
      );
      const match = domains?.find((d) => d.hostname === hostname) ?? null;
      const attached = match?.service === cf.worker;
      // A custom domain manages its own DNS record, so the conflict check is for new domains.
      const conflicts = attached
        ? []
        : await step("dns", () => dnsConflicts(cf.client, zone.id, hostname));
      const certificate = await step("certificate", () =>
        certificateStatus(cf.client, zone.id, hostname),
      );
      return json({
        hostname,
        inClck,
        zone: { id: zone.id, name: zone.name },
        conflicts,
        attached: domains === null ? null : attached,
        attachedTo: match && !attached ? match.service : null,
        certificate,
        command,
        errors,
      });
    }),
  );

  // Edge security and security settings of one zone.
  app.get("/cloudflare/zones/:zoneId/settings", (c) =>
    withCf(c, async (cf) => {
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      const settings = await zoneSettings(cf.client, found.zone.id);
      return json({
        zone: { id: found.zone.id, name: found.zone.name, plan: found.zone.plan },
        hostnames: found.hostnames,
        baseline: baseline(settings),
        securityLevel: settings.security_level,
        browserCheck: settings.browser_check,
        notEditable: settings.notEditable,
      });
    }),
  );

  app.post("/cloudflare/zones/:zoneId/baseline", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const body = await jsonBody(c.req.raw);
      const items = Array.isArray(body.items) ? body.items : [];
      const ids = BASELINE_IDS.filter((id) => items.includes(id));
      if (ids.length === 0)
        return jsonError(400, "nothing_selected", "Choose at least one setting.");
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      if (!confirmed(body, found.zone.name)) return confirmError(found.zone.name);
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      const current = await zoneSettings(cf.client, found.zone.id);
      const plan = new Map(baseline(current).map((b) => [b.id, b]));
      const applied: BaselineId[] = [];
      for (const id of ids) {
        const item = plan.get(id);
        if (!item || item.ok || !item.editable) continue;
        await audited(c, "cf_baseline_applied", `${found.zone.name}: ${id}`, () =>
          applyBaseline(cf.client, found.zone.id, id, current),
        );
        applied.push(id);
      }
      return json({ applied });
    }),
  );

  app.post("/cloudflare/zones/:zoneId/security-level", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const body = await jsonBody(c.req.raw);
      const value = body.value as SecurityLevel;
      if (!SECURITY_LEVELS.includes(value)) {
        return jsonError(400, "invalid_value", "Choose a security level.");
      }
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      if (!confirmed(body, found.zone.name)) return confirmError(found.zone.name);
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      await audited(c, "cf_security_level_changed", found.zone.name, () =>
        setSecurityLevel(cf.client, found.zone.id, value),
      );
      return json({ securityLevel: value });
    }),
  );

  app.post("/cloudflare/zones/:zoneId/browser-check", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const body = await jsonBody(c.req.raw);
      if (body.value !== "on" && body.value !== "off") {
        return jsonError(400, "invalid_value", "Browser Integrity Check is on or off.");
      }
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      // Turning the check off lowers the protection of every site in the zone.
      if (body.value === "off" && !confirmed(body, found.zone.name)) {
        return confirmError(found.zone.name);
      }
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      await audited(c, "cf_browser_check_changed", found.zone.name, () =>
        patchSetting(cf.client, found.zone.id, "browser_check", body.value),
      );
      return json({ browserCheck: body.value });
    }),
  );

  // Rules: cache rules, custom (WAF) rules, and the rate-limiting rules (read and delete).
  app.get("/cloudflare/zones/:zoneId/rules/:kind", (c) =>
    withCf(c, async (cf) => {
      const kind = ruleKind(c.req.param("kind"), true);
      if (!kind) return jsonError(404, "not_found", "Not found.");
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      const entry = await getEntrypoint(cf.client, found.zone.id, kind);
      return json({ hostnames: found.hostnames, rules: (entry?.rules ?? []).map(ruleView) });
    }),
  );

  app.post("/cloudflare/zones/:zoneId/rules/:kind", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const kind = ruleKind(c.req.param("kind"), false);
      if (!kind) return jsonError(404, "not_found", "Not found.");
      const body = await jsonBody(c.req.raw);
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      const rule = buildRule(kind, body, found.hostnames, primaryHostname(c.env));
      const warned = await appPathsGate(c, kind, rule, body);
      if (warned) return warned;
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      const entry = await getEntrypoint(cf.client, found.zone.id, kind);
      await audited(c, "cf_rule_added", `${found.zone.name}: ${rule.description}`, () =>
        addRule(cf.client, found.zone.id, kind, rule, entry),
      );
      return json({ rule: ruleView(rule) }, 201);
    }),
  );

  app.patch("/cloudflare/zones/:zoneId/rules/:kind/:ruleId", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const kind = ruleKind(c.req.param("kind"), false);
      if (!kind) return jsonError(404, "not_found", "Not found.");
      const body = await jsonBody(c.req.raw);
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      const target = await clckRule(cf, found.zone.id, kind, c.req.param("ruleId"));
      if (target instanceof Response) return target;
      // An edit keeps the rule on or off, as it is now.
      const rule = {
        ...buildRule(kind, body, found.hostnames, primaryHostname(c.env)),
        enabled: target.rule.enabled !== false,
      };
      const warned = await appPathsGate(c, kind, rule, body);
      if (warned) return warned;
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      await audited(c, "cf_rule_changed", `${found.zone.name}: ${rule.description}`, () =>
        updateRule(cf.client, found.zone.id, kind, target.rulesetId, target.rule.id ?? "", rule),
      );
      return json({ rule: ruleView({ ...rule, id: target.rule.id }) });
    }),
  );

  app.delete("/cloudflare/zones/:zoneId/rules/:kind/:ruleId", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const kind = ruleKind(c.req.param("kind"), true);
      if (!kind) return jsonError(404, "not_found", "Not found.");
      const body = await jsonBody(c.req.raw);
      const found = await clckZone(c, cf, c.req.param("zoneId"));
      if (found instanceof Response) return found;
      const target = await clckRule(cf, found.zone.id, kind, c.req.param("ruleId"));
      if (target instanceof Response) return target;
      const name = ruleName(target.rule).trim();
      if (!name) {
        return jsonError(
          400,
          "rule_without_name",
          "This rule has no name, so the delete cannot be confirmed. Edit the rule and give it a name first, or delete it in the Cloudflare dashboard.",
        );
      }
      if (!confirmed(body, name)) return confirmError(name);
      const blocked = await writeGate(cf, found.zones);
      if (blocked) return blocked;
      await audited(
        c,
        "cf_rule_deleted",
        `${found.zone.name}: ${target.rule.description ?? ""}`,
        () => deleteRule(cf.client, found.zone.id, kind, target.rulesetId, target.rule.id ?? ""),
      );
      return new Response(null, { status: 204 });
    }),
  );

  // The sign-in rate-limiting rule on the primary domain's zone.
  app.post("/cloudflare/rate-limit", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const primary = primaryHostname(c.env);
      const zones = await listZones(cf.client, cf.account.id);
      const zone = zoneForHost(zones, primary);
      if (!zone) {
        return jsonError(404, "cf_zone_unknown", `The zone of ${primary} is not in this account.`);
      }
      const blocked = await writeGate(cf, zones);
      if (blocked) return blocked;
      const result = await audited(c, "cf_rate_limit_set", zone.name, () =>
        upsertSignInRule(cf.client, zone.id, primary),
      );
      return json({ result, zone: { id: zone.id, name: zone.name } });
    }),
  );

  // Purge the zone cache for one CLCK hostname.
  app.post("/cloudflare/purge", requireFresh, (c) =>
    withCf(c, async (cf) => {
      const body = await jsonBody(c.req.raw);
      const hostname = normalizeHostname(c.env, body.hostname);
      if (!hostname || !(await findDomainByHostname(c.env.DB, hostname))) {
        return jsonError(400, "invalid_hostname", "Choose one of your CLCK domains.");
      }
      if (!confirmed(body, hostname)) return confirmError(hostname);
      const zones = await listZones(cf.client, cf.account.id);
      const zone = zoneForHost(zones, hostname);
      if (!zone) {
        return jsonError(404, "cf_zone_unknown", `The zone of ${hostname} is not in this account.`);
      }
      const blocked = await writeGate(cf, zones);
      if (blocked) return blocked;
      await audited(c, "cf_cache_purged", hostname, () => purgeHost(cf.client, zone.id, hostname));
      return json({ purged: hostname });
    }),
  );
}

function cfMessage(error: CfError): string {
  if (error.kind === "permission" && error.permission) {
    return `Missing: ${permissionLabel(error.permission)}`;
  }
  return error.message;
}

function ruleKind(value: string, allowRateLimit: boolean): RuleKind | "ratelimit" | null {
  if ((RULE_KINDS as readonly string[]).includes(value)) return value as RuleKind;
  if (allowRateLimit && value === "ratelimit") return "ratelimit";
  return null;
}

function buildRule(
  kind: RuleKind | "ratelimit",
  body: Record<string, unknown>,
  hostnames: string[],
  primaryHost: string,
): Rule {
  if (kind === "cache") return cacheRuleFromInput(body, hostnames);
  if (kind === "waf") return wafRuleFromInput(body, hostnames, primaryHost);
  throw new RuleInputError("kind", "This rule cannot be changed here.");
}

/** A rule that CLCK made. Rules made by others are never changed. */
async function clckRule(
  cf: CfContext,
  zoneId: string,
  kind: RuleKind | "ratelimit",
  ruleId: string,
): Promise<{ rulesetId: string; rule: Rule } | Response> {
  if (!RULE_ID.test(ruleId)) return jsonError(404, "not_found", "There is no such rule.");
  const entry = await getEntrypoint(cf.client, zoneId, kind);
  const rule = entry?.rules.find((r) => r.id === ruleId);
  if (!entry || !rule) return jsonError(404, "not_found", "There is no such rule.");
  if (!isClckRule(rule)) {
    return jsonError(
      403,
      "not_clck_rule",
      "CLCK did not make this rule, so it is read-only here. Change it in the Cloudflare dashboard.",
    );
  }
  return { rulesetId: entry.id, rule };
}
