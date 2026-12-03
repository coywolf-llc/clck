import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  ACCOUNT_TOKENS_READ_LABEL,
  ADMIN_LOCKOUT_MESSAGE,
  ADMIN_TOKEN_PERMISSIONS,
  APP_PATHS_WARNING,
  HTTP_METHODS,
  matchesAdminPaths,
  matchesAppPaths,
  pathPrefixProblem,
  type RuleKind,
  SECURITY_LEVELS,
  secretCommand,
  varCommand,
  WAF_ACTIONS,
} from "../../../shared/cloudflare";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { CopyButton } from "../components/copy";
import { ConfirmDialog, TypedConfirmDialog } from "../components/dialog";
import { ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { TableWrap } from "../components/table";
import { focusSoon } from "../focus";
import { useApp } from "../state";

export interface CfStatus {
  configured: boolean;
  valid?: boolean;
  message?: string;
  tokenKind?: "user" | "account" | null;
  account?: { id: string; name: string | null } | null;
  worker?: string;
  primaryZone?: { id: string; name: string } | null;
  /** Apps (OAuth) are on: a block or challenge rule on their paths gets a warning (Q184). */
  oauth?: boolean;
  /** A problem with vars.WORKER_NAME, or null. */
  workerError?: string | null;
  writesEnabled?: boolean;
  /** The read-only check of the token's own permissions against the allow-list. */
  tokenCheck?: {
    ok: boolean;
    checked: boolean;
    extra: string[];
    problems: string[];
    message: string;
  };
  features?: {
    id: string;
    label: string;
    use: string;
    ok: boolean | null;
    message: string | null;
  }[];
}

interface WorkerInfo {
  worker: string;
  secrets: string[] | null;
  missingSecrets: string[];
  setupTokenPresent: boolean;
  vars: { name: string; value: string }[] | null;
  deployment: { createdOn: string | null; versions: { id: string; percentage: number }[] } | null;
  versions:
    | { id: string; number: number | null; createdOn: string | null; source: string | null }[]
    | null;
  errors: { part: string; message: string }[];
}

export interface CfZone {
  id: string;
  name: string;
  plan: string | null;
  clckHostnames: string[];
}

interface ZoneView {
  zone: { id: string; name: string; plan: string | null };
  hostnames: string[];
  baseline: {
    id: string;
    label: string;
    current: string;
    recommended: string;
    ok: boolean;
    editable: boolean;
  }[];
  securityLevel: string | null;
  browserCheck: string | null;
  notEditable: string[];
}

interface RuleInfo {
  id: string | null;
  description: string;
  name: string;
  expression: string;
  action: string;
  actionParameters?: {
    cache?: boolean;
    edge_ttl?: { default?: number };
    browser_ttl?: { default?: number };
  } | null;
  enabled: boolean;
  clck: boolean;
}

function when(value: string | null): string {
  return value
    ? new Date(value).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
    : "Unknown";
}

/** A command that the owner runs on their computer, with a copy button. */
export function Command(props: { text: string }) {
  return (
    <div class="cluster">
      <code class="command">{props.text}</code>
      <CopyButton text={props.text} label="Copy command" small />
    </div>
  );
}

/** What the admin token is for, its secret name, and the exact permissions. */
export function TokenHelp() {
  return (
    <div class="stack-sm">
      <p>
        With an admin token, this screen shows the Worker's status and manages zone settings, rules,
        and the cache of your CLCK domains. Store it as the Worker secret <code>CF_API_TOKEN</code>{" "}
        on your computer:
      </p>
      <Command text={secretCommand("CF_API_TOKEN")} />
      <p>
        Give the token these permissions and no others. Limit it to your account and to the zones
        that CLCK uses:
      </p>
      <ul>
        {ADMIN_TOKEN_PERMISSIONS.map((p) => (
          <li key={p.id}>
            <strong>{p.label}</strong> – {p.use}
          </li>
        ))}
      </ul>
      <p>
        An account-owned token uses <strong>{ACCOUNT_TOKENS_READ_LABEL}</strong> in place of the
        first permission. With it, CLCK reads the token's own permissions before every change. The
        check is read only.
      </p>
      <p class="note warn">
        Changes from this screen work only when the token has no other permission. Never give it{" "}
        <strong>Account &gt; Workers Scripts &gt; Edit</strong> or any other account-level write
        permission. With it, a stolen admin session could change the app's code or secrets. The
        command line uses a separate setup token for those changes. See <code>docs/setup.md</code>.
      </p>
    </div>
  );
}

/** Cloudflare management (spec section 12). Owner only. */
export function Cloudflare() {
  const { me } = useApp();
  const [status, setStatus] = useState<CfStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = () =>
    apiFetch<CfStatus>("/cloudflare/status")
      .then(setStatus)
      .catch((err) => setProblem(errorMessage(err)));
  useEffect(() => {
    if (me.cloudflare?.configured) void load();
  }, []);

  if (!me.cloudflare?.configured) {
    return (
      <section class="stack" aria-labelledby="page-title">
        <PageHeading title="Cloudflare" />
        <div class="card stack">
          <h2>Not connected</h2>
          <TokenHelp />
        </div>
      </section>
    );
  }

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Cloudflare" />
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      {!status ? <p class="muted">Loading…</p> : <Connection status={status} />}
      {status?.valid && status.account ? (
        <>
          <WorkerCard />
          <ZoneCards writable={status.writesEnabled === true} status={status} />
        </>
      ) : null}
    </section>
  );
}

function Connection(props: { status: CfStatus }) {
  const s = props.status;
  return (
    <div class="card stack">
      <h2>Connection</h2>
      {s.valid === false || !s.account ? (
        <p class="note warn" role="status">
          {s.message}
        </p>
      ) : (
        <dl class="stack-sm">
          <div>
            <dt class="label">Account</dt>
            <dd>
              {s.account.name ?? s.account.id} <span class="muted small">({s.account.id})</span>
            </dd>
          </div>
          <div>
            <dt class="label">Worker</dt>
            <dd>{s.worker}</dd>
          </div>
          <div>
            <dt class="label">Token</dt>
            <dd>{s.tokenKind === "account" ? "Account token" : "User token"}</dd>
          </div>
        </dl>
      )}
      {s.workerError ? (
        <p class="note danger" role="alert">
          {s.workerError}
        </p>
      ) : null}
      {s.tokenCheck && !s.tokenCheck.ok ? (
        <div class="note danger stack-sm" role="alert">
          <p>
            <strong>Changes from the admin are off.</strong>{" "}
            {s.tokenCheck.extra.length > 0
              ? "This token has permissions that the admin token must not have:"
              : "CLCK could not confirm that this token has only the permissions of the admin token."}
          </p>
          {s.tokenCheck.extra.length > 0 ? (
            <ul>
              {s.tokenCheck.extra.map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          ) : null}
          {s.tokenCheck.problems.map((text) => (
            <p key={text}>{text}</p>
          ))}
          <p>
            Make a token with only the permissions in the table, for this account and its zones.
            Then replace <code>CF_API_TOKEN</code>:
          </p>
          <Command text={secretCommand("CF_API_TOKEN")} />
        </div>
      ) : null}
      {s.features ? (
        <TableWrap label="Token permissions">
          <table>
            <caption class="visually-hidden">Token permissions</caption>
            <thead>
              <tr>
                <th scope="col">Feature</th>
                <th scope="col">Permission</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {s.features.map((f) => (
                <tr key={f.id}>
                  <td>{f.use}</td>
                  <td>{f.label}</td>
                  <td>
                    {f.ok === true ? (
                      <span class="status-ok">OK</span>
                    ) : f.ok === false ? (
                      <span class="status-bad">Missing</span>
                    ) : (
                      <span class="muted">{f.message ?? "Not checked"}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : null}
    </div>
  );
}

function WorkerCard() {
  const [info, setInfo] = useState<WorkerInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    apiFetch<WorkerInfo>("/cloudflare/worker")
      .then(setInfo)
      .catch((err) => setProblem(errorMessage(err)));
  }, []);
  const current = info?.deployment?.versions[0]?.id ?? null;
  return (
    <div class="card stack">
      <h2>Worker</h2>
      <p class="muted">
        Read only. The admin never changes the Worker's code, secrets, or variables. Run the command
        next to an item on your computer, with your setup token in <code>CLOUDFLARE_API_TOKEN</code>
        .
      </p>
      {problem ? <p class="error-text">{problem}</p> : null}
      {!info && !problem ? <p class="muted">Loading…</p> : null}
      {info ? (
        <>
          {info.errors.map((e) => (
            <p key={e.part} class="note warn">
              {e.part}: {e.message}
            </p>
          ))}
          {info.missingSecrets.map((name) => (
            <div key={name} class="note danger stack-sm">
              <p>
                <strong>{name} is missing.</strong> The app needs it.
              </p>
              <Command text={`${secretCommand(name)} --random`} />
            </div>
          ))}
          {info.setupTokenPresent ? (
            <div class="note warn stack-sm">
              <p>The owner account exists, so delete SETUP_TOKEN.</p>
              <Command text={secretCommand("SETUP_TOKEN", "delete")} />
            </div>
          ) : null}
          <h3>Deployed version</h3>
          {info.deployment ? (
            <p>
              {info.deployment.versions.map((v) => `${v.id} (${v.percentage}%)`).join(", ")}, since{" "}
              {when(info.deployment.createdOn)}
            </p>
          ) : (
            <p class="muted">Not known.</p>
          )}
          {info.versions && info.versions.length > 0 ? (
            <TableWrap label="Recent versions">
              <table>
                <caption class="visually-hidden">Recent versions</caption>
                <thead>
                  <tr>
                    <th scope="col">Version</th>
                    <th scope="col">Made</th>
                    <th scope="col">Roll back with</th>
                  </tr>
                </thead>
                <tbody>
                  {info.versions.map((v) => (
                    <tr key={v.id}>
                      <td>
                        {v.number ?? "?"} <span class="muted small">{v.id}</span>
                        {v.id === current ? <span class="badge">Deployed</span> : null}
                      </td>
                      <td>{when(v.createdOn)}</td>
                      <td>
                        {v.id === current ? (
                          <span class="muted">Current</span>
                        ) : (
                          <Command text={`npm run cf -- rollback ${v.id}`} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          ) : null}
          <h3>Secrets</h3>
          {info.secrets ? (
            <ul class="stack-sm">
              {info.secrets.map((name) => (
                <li key={name}>
                  <code>{name}</code> <span class="muted small">(value hidden)</span>
                  <Command text={secretCommand(name)} />
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted">Not known.</p>
          )}
          <h3>Variables</h3>
          {info.vars ? (
            <TableWrap label="Variables">
              <table>
                <caption class="visually-hidden">Variables</caption>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Value</th>
                    <th scope="col">Change with</th>
                  </tr>
                </thead>
                <tbody>
                  {info.vars.map((v) => (
                    <tr key={v.name}>
                      <td>
                        <code>{v.name}</code>
                      </td>
                      <td>
                        <code>{v.value || "(empty)"}</code>
                      </td>
                      <td>
                        <Command text={varCommand(v.name)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          ) : (
            <p class="muted">Not known.</p>
          )}
          <p class="hint">
            A variable change edits <code>wrangler.jsonc</code> and deploys, so the file stays the
            source of truth and the next deploy does not undo it.
          </p>
        </>
      ) : null}
    </div>
  );
}

function ZoneCards(props: { writable: boolean; status: CfStatus }) {
  const [zones, setZones] = useState<CfZone[] | null>(null);
  const [zoneId, setZoneId] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    apiFetch<{ zones: CfZone[] }>("/cloudflare/zones")
      .then((r) => {
        const ours = r.zones.filter((z) => z.clckHostnames.length > 0);
        setZones(ours);
        setZoneId(props.status.primaryZone?.id ?? ours[0]?.id ?? "");
      })
      .catch((err) => setProblem(errorMessage(err)));
  }, []);
  const zone = zones?.find((z) => z.id === zoneId) ?? null;
  return (
    <>
      <div class="card stack">
        <h2>Zones</h2>
        {problem ? <p class="error-text">{problem}</p> : null}
        {zones && zones.length === 0 ? (
          <p class="muted">No zone in this account holds a CLCK domain.</p>
        ) : null}
        {zones && zones.length > 0 ? (
          <div class="field">
            <label for="cf-zone">Zone</label>
            <div id="cf-zone-hint" class="hint">
              Settings and rules apply to every site in the zone. CLCK changes only its own rules.
            </div>
            <select
              id="cf-zone"
              class="select"
              aria-describedby="cf-zone-hint"
              value={zoneId}
              onChange={(e) => setZoneId((e.currentTarget as HTMLSelectElement).value)}
            >
              {zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name} ({z.clckHostnames.join(", ")})
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>
      {zone ? (
        <>
          <ZoneSecurity key={`s${zone.id}`} zone={zone} writable={props.writable} />
          <Rules
            key={`w${zone.id}`}
            zone={zone}
            kind="waf"
            writable={props.writable}
            appsOn={props.status.oauth === true}
          />
          <Rules
            key={`c${zone.id}`}
            zone={zone}
            kind="cache"
            writable={props.writable}
            appsOn={props.status.oauth === true}
          />
          <Purge key={`p${zone.id}`} zone={zone} writable={props.writable} />
        </>
      ) : null}
      {props.status.primaryZone ? (
        <RateLimit zoneId={props.status.primaryZone.id} writable={props.writable} />
      ) : null}
    </>
  );
}

function WriteNote(props: { writable: boolean }) {
  return props.writable ? null : (
    <p class="note warn">Changes are off. See the token warning under Connection.</p>
  );
}

function ZoneSecurity(props: { zone: CfZone; writable: boolean }) {
  const { toast } = useApp();
  const [view, setView] = useState<ZoneView | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [confirmBaseline, setConfirmBaseline] = useState(false);
  const [level, setLevel] = useState("");
  const [confirmLevel, setConfirmLevel] = useState(false);
  const [confirmBic, setConfirmBic] = useState(false);
  const base = `/cloudflare/zones/${props.zone.id}`;

  const load = () =>
    apiFetch<ZoneView>(`${base}/settings`)
      .then((v) => {
        setView(v);
        setChosen(v.baseline.filter((b) => !b.ok && b.editable).map((b) => b.id));
        setLevel(v.securityLevel ?? "");
      })
      .catch((err) => setProblems([{ field: null, message: errorMessage(err) }]));
  useEffect(() => {
    void load();
  }, []);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setProblems([]);
    try {
      await action();
      await load();
      toast(done);
    } catch (err) {
      setProblems([{ field: null, message: errorMessage(err) }]);
    }
  };

  return (
    <div class="card stack">
      <h2>Edge security for {props.zone.name}</h2>
      <ErrorSummary problems={problems} />
      <WriteNote writable={props.writable} />
      {!view ? <p class="muted">Loading…</p> : null}
      {view ? (
        <>
          <form
            class="stack"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (chosen.length === 0) {
                setProblems([{ field: null, message: "Choose at least one setting to change." }]);
                return;
              }
              setConfirmBaseline(true);
            }}
          >
            <fieldset disabled={!props.writable}>
              <legend>Recommended baseline</legend>
              <div class="stack-sm">
                {view.baseline.map((b) => (
                  <label class="choice" key={b.id}>
                    <input
                      type="checkbox"
                      disabled={b.ok || !b.editable}
                      checked={chosen.includes(b.id)}
                      onChange={(e) =>
                        setChosen((list) =>
                          (e.currentTarget as HTMLInputElement).checked
                            ? [...list, b.id]
                            : list.filter((v) => v !== b.id),
                        )
                      }
                    />
                    <span>
                      <strong>{b.label}</strong>: now {b.current}.{" "}
                      {b.ok
                        ? "Already good."
                        : b.editable
                          ? `Recommended: ${b.recommended}.`
                          : "Not available on this plan."}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <p class="hint">
              HSTS is set without subdomains and without preload, because other sites can share the
              zone.
            </p>
            <div>
              <button type="submit" class="button primary" disabled={!props.writable}>
                Apply the chosen settings
              </button>
            </div>
          </form>

          <form
            class="stack-sm"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              setConfirmLevel(true);
            }}
          >
            <div class="field">
              <label for="cf-security-level">Security level</label>
              <div id="cf-security-level-hint" class="hint">
                A higher level shows challenges to more visitors. It can block API clients.
              </div>
              <select
                id="cf-security-level"
                class="select"
                aria-describedby="cf-security-level-hint"
                disabled={!props.writable || view.notEditable.includes("security_level")}
                value={level}
                onChange={(e) => setLevel((e.currentTarget as HTMLSelectElement).value)}
              >
                {SECURITY_LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {l.replace("_", " ")}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <button
                type="submit"
                class="button"
                disabled={!props.writable || level === view.securityLevel}
              >
                Change the security level
              </button>
            </div>
          </form>

          <div class="cluster">
            <p>
              Browser Integrity Check: <strong>{view.browserCheck === "on" ? "On" : "Off"}</strong>
            </p>
            <button
              type="button"
              class="button small"
              disabled={!props.writable || view.notEditable.includes("browser_check")}
              onClick={() => setConfirmBic(true)}
            >
              Turn it {view.browserCheck === "on" ? "off" : "on"}
            </button>
          </div>

          <TypedConfirmDialog
            open={confirmBaseline}
            title={`Change ${chosen.length} setting(s) on ${props.zone.name}?`}
            expected={props.zone.name}
            confirmLabel="Apply settings"
            onConfirm={(typed) => {
              setConfirmBaseline(false);
              void run(
                () => apiFetch(`${base}/baseline`, { body: { items: chosen, confirm: typed } }),
                "Applied the settings.",
              );
            }}
            onClose={() => setConfirmBaseline(false)}
          >
            <p>
              These settings apply to every site in the zone {props.zone.name}. A site in the zone
              that does not work with HTTPS, TLS 1.2, or HSTS stops working for its visitors.
            </p>
          </TypedConfirmDialog>
          <TypedConfirmDialog
            open={confirmLevel}
            title={`Change the security level of ${props.zone.name}?`}
            expected={props.zone.name}
            confirmLabel="Change the level"
            onConfirm={(typed) => {
              setConfirmLevel(false);
              void run(
                () =>
                  apiFetch(`${base}/security-level`, { body: { value: level, confirm: typed } }),
                "Changed the security level.",
              );
            }}
            onClose={() => setConfirmLevel(false)}
          >
            <p>The new level is {level.replace("_", " ")}. It applies to every site in the zone.</p>
          </TypedConfirmDialog>
          {view.browserCheck === "on" ? (
            <TypedConfirmDialog
              open={confirmBic}
              title="Turn Browser Integrity Check off?"
              expected={props.zone.name}
              confirmLabel="Turn it off"
              onConfirm={(typed) => {
                setConfirmBic(false);
                void run(
                  () =>
                    apiFetch(`${base}/browser-check`, { body: { value: "off", confirm: typed } }),
                  "Changed Browser Integrity Check.",
                );
              }}
              onClose={() => setConfirmBic(false)}
            >
              <p>
                This lowers the protection of every site in the zone {props.zone.name}. Cloudflare
                stops checking requests for the headers that bots and abusive clients often send.
              </p>
            </TypedConfirmDialog>
          ) : (
            <ConfirmDialog
              open={confirmBic}
              title="Turn Browser Integrity Check on?"
              confirmLabel="Turn it on"
              onConfirm={() => {
                setConfirmBic(false);
                void run(
                  () => apiFetch(`${base}/browser-check`, { body: { value: "on" } }),
                  "Changed Browser Integrity Check.",
                );
              }}
              onClose={() => setConfirmBic(false)}
            >
              <p>This applies to every site in the zone {props.zone.name}.</p>
            </ConfirmDialog>
          )}
        </>
      ) : null}
    </div>
  );
}

const KIND_TEXT: Record<RuleKind, { title: string; help: string }> = {
  waf: {
    title: "Custom rules (WAF)",
    help: "Block, challenge, or skip requests to a CLCK domain. A challenge or block can stop API clients such as EmDash and YOURLS tools.",
  },
  cache: {
    title: "Cache rules",
    help: "The Worker answers link redirects itself, so the zone cache does not store them. These rules matter only for content that the zone caches.",
  },
};

interface RuleFormValues {
  name: string;
  hostname: string;
  pathPrefix: string;
  method: string;
  action: string;
  mode: string;
  edgeTtl: string;
  browserTtl: string;
}

function Rules(props: { zone: CfZone; kind: RuleKind; writable: boolean; appsOn: boolean }) {
  const { toast } = useApp();
  const [rules, setRules] = useState<RuleInfo[] | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [editing, setEditing] = useState<RuleInfo | "new" | null>(null);
  const [toDelete, setToDelete] = useState<RuleInfo | null>(null);
  const base = `/cloudflare/zones/${props.zone.id}/rules/${props.kind}`;
  const text = KIND_TEXT[props.kind];

  const load = () =>
    apiFetch<{ rules: RuleInfo[] }>(base)
      .then((r) => setRules(r.rules))
      .catch((err) => setProblems([{ field: null, message: errorMessage(err) }]));
  useEffect(() => {
    void load();
  }, []);

  const remove = async (typed: string) => {
    const rule = toDelete;
    setToDelete(null);
    if (!rule?.id) return;
    try {
      await apiFetch(`${base}/${rule.id}`, { method: "DELETE", body: { confirm: typed } });
      await load();
      // The row goes away with its button: the focus goes to the table, or to the heading
      // of the card after the last rule.
      focusSoon(`cf-rules-${props.kind}`, `cf-rules-${props.kind}-title`);
      toast(`Deleted the rule ${rule.name}.`);
    } catch (err) {
      setProblems([{ field: null, message: errorMessage(err) }]);
    }
  };

  return (
    <div class="card stack">
      <h2 id={`cf-rules-${props.kind}-title`} tabIndex={-1}>
        {text.title} for {props.zone.name}
      </h2>
      <p class="muted">{text.help}</p>
      <ErrorSummary problems={problems} />
      <WriteNote writable={props.writable} />
      {rules && rules.length > 0 ? (
        <TableWrap label={text.title} id={`cf-rules-${props.kind}`}>
          <table>
            <caption class="visually-hidden">{text.title}</caption>
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">Action</th>
                <th scope="col">Made by</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id ?? r.description}>
                  <td>
                    <strong>{r.name || "(no description)"}</strong>
                    <div class="command muted">{r.expression}</div>
                  </td>
                  <td>
                    {r.action}
                    {r.enabled ? null : <span class="badge">Off</span>}
                  </td>
                  <td>{r.clck ? "CLCK" : "Someone else (read only)"}</td>
                  <td>
                    {r.clck ? (
                      <div class="cluster">
                        <button
                          type="button"
                          class="button small"
                          disabled={!props.writable}
                          onClick={() => setEditing(r)}
                        >
                          Edit<span class="visually-hidden"> {r.name}</span>
                        </button>
                        <button
                          type="button"
                          class="button small danger"
                          disabled={!props.writable}
                          onClick={() => setToDelete(r)}
                        >
                          Delete<span class="visually-hidden"> {r.name}</span>
                        </button>
                      </div>
                    ) : (
                      <span class="muted small">Change it in the Cloudflare dashboard.</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : rules ? (
        <p class="muted">No rules yet.</p>
      ) : null}
      {editing ? (
        <RuleForm
          kind={props.kind}
          zone={props.zone}
          appsOn={props.appsOn}
          rule={editing === "new" ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={async (name) => {
            setEditing(null);
            await load();
            toast(`Saved the rule ${name}.`);
          }}
        />
      ) : (
        <div>
          <button
            type="button"
            class="button"
            disabled={!props.writable}
            onClick={() => setEditing("new")}
          >
            Add a rule
          </button>
        </div>
      )}
      <TypedConfirmDialog
        open={toDelete !== null}
        title={`Delete the rule ${toDelete?.name ?? ""}?`}
        expected={toDelete?.name ?? ""}
        confirmLabel="Delete rule"
        onConfirm={(typed) => void remove(typed)}
        onClose={() => setToDelete(null)}
      >
        <p>Cloudflare stops using this rule on {props.zone.name} at once.</p>
      </TypedConfirmDialog>
    </div>
  );
}

/** The form values of a CLCK rule, read back from the expression that CLCK wrote. */
export function formValues(rule: RuleInfo | null, zone: CfZone): RuleFormValues {
  const expr = rule?.expression ?? "";
  const host = /http\.host eq "([^"]+)"/.exec(expr)?.[1];
  const params = rule?.actionParameters ?? null;
  return {
    name: rule?.name ?? "",
    hostname: host && zone.clckHostnames.includes(host) ? host : (zone.clckHostnames[0] ?? ""),
    pathPrefix: /starts_with\(http\.request\.uri\.path, "([^"]*)"\)/.exec(expr)?.[1] ?? "",
    method: /http\.request\.method eq "([A-Z]+)"/.exec(expr)?.[1] ?? "ANY",
    action:
      rule && (WAF_ACTIONS as readonly string[]).includes(rule.action) ? rule.action : "block",
    mode: params && params.cache !== false ? "cache" : "bypass",
    edgeTtl: String(params?.edge_ttl?.default ?? 7200),
    browserTtl: String(params?.browser_ttl?.default ?? 3600),
  };
}

function RuleForm(props: {
  kind: RuleKind;
  zone: CfZone;
  /** Apps (OAuth) are on (Q184). */
  appsOn: boolean;
  rule: RuleInfo | null;
  onCancel: () => void;
  onSaved: (name: string) => Promise<void>;
}) {
  const { me } = useApp();
  const [v, setV] = useState<RuleFormValues>(() => formValues(props.rule, props.zone));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [confirm, setConfirm] = useState(false);
  // The server asked for the confirm of Q184 (apps were turned on after the screen loaded).
  const [serverWarned, setServerWarned] = useState(false);
  const set = (key: keyof RuleFormValues) => (e: Event) =>
    setV((old) => ({ ...old, [key]: (e.currentTarget as HTMLInputElement).value }));
  const id = (name: string) => `rule-${props.kind}-${name}`;

  const check = (): boolean => {
    const out: Problem[] = [];
    const pathError = pathPrefixProblem(v.pathPrefix.trim());
    if (pathError) out.push({ field: id("path"), message: pathError });
    // The server checks this too. A block or challenge on the admin would lock you out.
    if (
      props.kind === "waf" &&
      v.action !== "skip" &&
      v.hostname === me.primaryDomain &&
      matchesAdminPaths(v.pathPrefix.trim())
    ) {
      out.push({ field: id("path"), message: ADMIN_LOCKOUT_MESSAGE });
    }
    if (props.kind === "cache" && v.mode === "cache") {
      for (const [key, label] of [
        ["edgeTtl", "Edge TTL"],
        ["browserTtl", "Browser TTL"],
      ] as const) {
        const n = Number(v[key]);
        if (!Number.isInteger(n) || n < 1) {
          out.push({ field: id(key), message: `${label} is a whole number of seconds.` });
        }
      }
    }
    setProblems(out);
    return out.length === 0;
  };

  // Q184: a block or challenge on a path of apps while apps are on gets a warning in the
  // confirm, and the confirm is sent with the rule. The server checks it again.
  const appWarning =
    props.kind === "waf" &&
    v.action !== "skip" &&
    (props.appsOn || serverWarned) &&
    matchesAppPaths(v.pathPrefix.trim(), v.hostname === me.primaryDomain);

  const save = async () => {
    setConfirm(false);
    const body = {
      ...(appWarning ? { confirmAppPaths: true } : {}),
      name: v.name.trim(),
      hostname: v.hostname,
      pathPrefix: v.pathPrefix.trim(),
      ...(props.kind === "waf"
        ? { method: v.method, action: v.action }
        : { mode: v.mode, edgeTtl: Number(v.edgeTtl), browserTtl: Number(v.browserTtl) }),
    };
    const base = `/cloudflare/zones/${props.zone.id}/rules/${props.kind}`;
    try {
      const res = await apiFetch<{ rule: RuleInfo }>(
        props.rule?.id ? `${base}/${props.rule.id}` : base,
        { method: props.rule?.id ? "PATCH" : "POST", body },
      );
      await props.onSaved(res.rule.name);
    } catch (err) {
      if (err instanceof ApiError && err.code === "app_paths_confirm") {
        setServerWarned(true);
        setConfirm(true);
        return;
      }
      setProblems([{ field: null, message: errorMessage(err) }]);
    }
  };

  return (
    <form
      class="stack"
      noValidate
      aria-labelledby={id("title")}
      onSubmit={(e) => {
        e.preventDefault();
        if (check()) setConfirm(true);
      }}
    >
      <h3 id={id("title")}>{props.rule ? `Edit ${props.rule.name}` : "Add a rule"}</h3>
      <ErrorSummary problems={problems} />
      <Field id={id("name")} label="Name (optional)" hint="Shown in the Cloudflare dashboard.">
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            maxLength={80}
            autocomplete="off"
            value={v.name}
            onInput={set("name")}
          />
        )}
      </Field>
      <div class="field">
        <label for={id("host")}>Domain</label>
        <select id={id("host")} class="select" value={v.hostname} onChange={set("hostname")}>
          {props.zone.clckHostnames.map((h) => (
            <option key={h} value={h}>
              {h}
            </option>
          ))}
        </select>
      </div>
      <Field
        id={id("path")}
        label="Path starts with (optional)"
        hint="For example: /admin/. Leave it empty for every path."
        error={problems.find((p) => p.field === id("path"))?.message}
      >
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            value={v.pathPrefix}
            onInput={set("pathPrefix")}
          />
        )}
      </Field>
      {props.kind === "waf" ? (
        <>
          <div class="field">
            <label for={id("method")}>Request method</label>
            <select id={id("method")} class="select" value={v.method} onChange={set("method")}>
              <option value="ANY">Any method</option>
              {HTTP_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
          <fieldset>
            <legend>Action</legend>
            <div class="choices">
              {WAF_ACTIONS.map((a) => (
                <label class="choice" key={a}>
                  <input
                    type="radio"
                    name={id("action")}
                    value={a}
                    checked={v.action === a}
                    onChange={set("action")}
                  />
                  {a === "managed_challenge"
                    ? "Managed challenge"
                    : a === "skip"
                      ? "Skip the other custom rules"
                      : "Block"}
                </label>
              ))}
            </div>
            <p class="hint">
              On {me.primaryDomain}, a block or a challenge cannot cover <code>/admin</code>,{" "}
              <code>/admin/api</code>, or <code>/login</code>. Such a rule could lock you out of
              this admin.
            </p>
          </fieldset>
        </>
      ) : (
        <>
          <fieldset>
            <legend>Action</legend>
            <div class="choices">
              <label class="choice">
                <input
                  type="radio"
                  name={id("mode")}
                  value="bypass"
                  checked={v.mode === "bypass"}
                  onChange={set("mode")}
                />
                Bypass the cache
              </label>
              <label class="choice">
                <input
                  type="radio"
                  name={id("mode")}
                  value="cache"
                  checked={v.mode === "cache"}
                  onChange={set("mode")}
                />
                Cache
              </label>
            </div>
          </fieldset>
          {v.mode === "cache" ? (
            <>
              <p class="note warn">
                Never cache link redirects at the edge: cached redirects are not counted.
              </p>
              <Field
                id={id("edgeTtl")}
                label="Edge TTL (seconds)"
                error={problems.find((p) => p.field === id("edgeTtl"))?.message}
              >
                {(aria) => (
                  <input
                    {...aria}
                    class="input"
                    type="text"
                    inputmode="numeric"
                    value={v.edgeTtl}
                    onInput={set("edgeTtl")}
                  />
                )}
              </Field>
              <Field
                id={id("browserTtl")}
                label="Browser TTL (seconds)"
                error={problems.find((p) => p.field === id("browserTtl"))?.message}
              >
                {(aria) => (
                  <input
                    {...aria}
                    class="input"
                    type="text"
                    inputmode="numeric"
                    value={v.browserTtl}
                    onInput={set("browserTtl")}
                  />
                )}
              </Field>
            </>
          ) : null}
        </>
      )}
      <div class="cluster">
        <button type="submit" class="button primary">
          Save rule
        </button>
        <button type="button" class="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
      <ConfirmDialog
        open={confirm}
        title={`Save this rule on ${props.zone.name}?`}
        confirmLabel={appWarning ? "Save the rule anyway" : "Save rule"}
        danger={appWarning}
        onConfirm={() => void save()}
        onClose={() => setConfirm(false)}
      >
        {appWarning ? (
          <p class="note warn">
            <strong>Warning: </strong>
            {APP_PATHS_WARNING}
          </p>
        ) : null}
        <p>Cloudflare uses the rule at once for {v.hostname}.</p>
      </ConfirmDialog>
    </form>
  );
}

function RateLimit(props: { zoneId: string; writable: boolean }) {
  const { toast, me } = useApp();
  const [rule, setRule] = useState<RuleInfo | null | undefined>(undefined);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const load = () =>
    apiFetch<{ rules: RuleInfo[] }>(`/cloudflare/zones/${props.zoneId}/rules/ratelimit`)
      .then((r) => setRule(r.rules.find((x) => x.clck && x.name === "sign-in rate limit") ?? null))
      .catch((err) => setProblem(errorMessage(err)));
  useEffect(() => {
    void load();
  }, []);
  return (
    <div class="card stack">
      <h2>Sign-in rate limit</h2>
      <p class="muted">
        One rule limits POST requests to <code>/admin/api/auth/*</code> and{" "}
        <code>/admin/api/setup/*</code> on {me.primaryDomain}: 10 requests in 10 seconds for each
        address, then a block for 10 seconds. These values work on every plan. Cloudflare counts the
        requests; CLCK still stores no IP address.
      </p>
      {problem ? <p class="error-text">{problem}</p> : null}
      <WriteNote writable={props.writable} />
      <p role="status">
        {rule === undefined
          ? "Loading…"
          : rule
            ? "The rule is on."
            : "There is no sign-in rule yet. The Free plan allows one rate-limiting rule for each zone."}
      </p>
      <div>
        <button
          type="button"
          class="button primary"
          disabled={!props.writable}
          onClick={() => setConfirm(true)}
        >
          {rule ? "Update the rule" : "Add the rule"}
        </button>
      </div>
      <ConfirmDialog
        open={confirm}
        title="Add or update the sign-in rate limit?"
        confirmLabel={rule ? "Update rule" : "Add rule"}
        onConfirm={async () => {
          setConfirm(false);
          setProblem(null);
          try {
            await apiFetch("/cloudflare/rate-limit", { body: {} });
            await load();
            toast("Saved the sign-in rate limit.");
          } catch (err) {
            setProblem(errorMessage(err));
          }
        }}
        onClose={() => setConfirm(false)}
      >
        <p>Cloudflare uses the rule at once.</p>
      </ConfirmDialog>
    </div>
  );
}

function Purge(props: { zone: CfZone; writable: boolean }) {
  const { toast } = useApp();
  const [hostname, setHostname] = useState(props.zone.clckHostnames[0] ?? "");
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div class="card stack">
      <h2 id={`purge-${props.zone.id}`}>Purge the cache</h2>
      <p class="muted">
        Link redirects are not cached at the edge, so this is rarely needed. It removes what the
        zone cache holds for one CLCK domain only.
      </p>
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      <WriteNote writable={props.writable} />
      <form
        class="stack"
        noValidate
        aria-labelledby={`purge-${props.zone.id}`}
        onSubmit={(e) => {
          e.preventDefault();
          setConfirm(true);
        }}
      >
        <div class="field">
          <label for={`purge-host-${props.zone.id}`}>Domain</label>
          <select
            id={`purge-host-${props.zone.id}`}
            class="select"
            value={hostname}
            onChange={(e) => setHostname((e.currentTarget as HTMLSelectElement).value)}
          >
            {props.zone.clckHostnames.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </div>
        <div>
          <button type="submit" class="button danger" disabled={!props.writable}>
            Purge the cache
          </button>
        </div>
      </form>
      <TypedConfirmDialog
        open={confirm}
        title={`Purge the cache for ${hostname}?`}
        expected={hostname}
        confirmLabel="Purge cache"
        onConfirm={async (typed) => {
          setConfirm(false);
          setProblem(null);
          try {
            await apiFetch("/cloudflare/purge", { body: { hostname, confirm: typed } });
            toast(`Purged the cache for ${hostname}.`);
          } catch (err) {
            setProblem(errorMessage(err));
          }
        }}
        onClose={() => setConfirm(false)}
      >
        <p>The next requests for {hostname} go to the Worker again.</p>
      </TypedConfirmDialog>
    </div>
  );
}

/** Shows the four domain checks for a hostname (Domains.dc.html, "Add a custom domain"). */
export interface DomainCheckResult {
  hostname: string;
  inClck: boolean;
  zone: { id: string; name: string } | null;
  conflicts?: { type: string; name: string; proxied: boolean | null }[] | null;
  attached?: boolean | null;
  attachedTo?: string | null;
  certificate?: { status: "active" | "pending" | "none"; detail: string | null } | null;
  command: string;
  errors?: { step: string; message: string }[];
}

function Step(props: { n: number; state: "ok" | "bad" | "todo"; children: ComponentChildren }) {
  const word = props.state === "ok" ? "Done" : props.state === "bad" ? "Problem" : "Not yet";
  return (
    <li>
      <span class={`step-mark ${props.state === "todo" ? "" : props.state}`} aria-hidden="true">
        {props.state === "ok" ? "✓" : props.state === "bad" ? "!" : props.n}
      </span>
      <span>
        <span class="visually-hidden">{word}: </span>
        {props.children}
      </span>
    </li>
  );
}

export function DomainChecks(props: { result: DomainCheckResult }) {
  const r = props.result;
  const stepError = (name: string) => r.errors?.find((e) => e.step === name)?.message;
  const conflicts = r.conflicts ?? null;
  return (
    <div class="stack-sm">
      <ol class="steps">
        <Step n={1} state={r.zone ? "ok" : "bad"}>
          {r.zone
            ? `Zone ${r.zone.name} found in your Cloudflare account`
            : "No zone in your Cloudflare account holds this domain. Add the domain to Cloudflare first."}
        </Step>
        {r.zone ? (
          <>
            <Step
              n={2}
              state={stepError("dns") ? "todo" : conflicts && conflicts.length > 0 ? "bad" : "ok"}
            >
              {stepError("dns") ??
                (conflicts && conflicts.length > 0
                  ? `DNS records on the hostname block a custom domain: ${conflicts.map((c) => c.type).join(", ")}. The command below deletes them after you confirm.`
                  : "No CNAME, A, or AAAA record on the hostname")}
            </Step>
            <Step n={3} state={r.attached ? "ok" : r.attachedTo ? "bad" : "todo"}>
              {stepError("attached") ??
                (r.attached
                  ? "Attached to the CLCK Worker as a custom domain"
                  : r.attachedTo
                    ? `Attached to another Worker: ${r.attachedTo}`
                    : "Not attached to the CLCK Worker yet")}
            </Step>
            <Step n={4} state={r.certificate?.status === "active" ? "ok" : "todo"}>
              {stepError("certificate") ??
                (r.certificate?.status === "active"
                  ? "TLS certificate issued"
                  : r.certificate?.status === "pending"
                    ? `TLS certificate pending (${r.certificate.detail ?? "in progress"}). This can take a few minutes.`
                    : "TLS certificate issued (automatic, after the domain is attached)")}
            </Step>
          </>
        ) : null}
      </ol>
      {r.zone && !r.attached ? (
        <div class="stack-sm">
          <p>
            Attach the domain on your computer. The command checks the DNS records, asks before it
            deletes any, attaches the domain, and adds it to <code>routes</code> in{" "}
            <code>wrangler.jsonc</code>, so a deploy keeps it:
          </p>
          <Command text={r.command} />
        </div>
      ) : null}
    </div>
  );
}
