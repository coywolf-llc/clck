import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { RESERVED_PATHS } from "../../../shared/reserved";
import { ApiError, apiFetch, apiSteps, errorMessage } from "../api/client";
import { ConfirmDialog, TypedConfirmDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { SecretNote } from "../components/secret";
import { TableWrap } from "../components/table";
import { focusSoon } from "../focus";
import { shortBase } from "../links";
import { type DomainInfo, useApp } from "../state";
import { type CfZone, Command, type DomainCheckResult, DomainChecks } from "./Cloudflare";
import { type FathomInfo, FathomSettings, type FathomStateInfo } from "./domains/Fathom";
import { Webhooks } from "./domains/Webhooks";

interface Token {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

const SCOPES = [
  { value: "links:read", label: "links:read – list and read links" },
  { value: "links:write", label: "links:write – make, change, and delete links" },
  { value: "stats:read", label: "stats:read – read reports" },
];

function date(value: string | null): string {
  return value ? new Date(value).toLocaleDateString("en-US", { dateStyle: "medium" }) : "Never";
}

function rootText(d: DomainInfo): string {
  if (d.rootMode === "redirect" && d.rootUrl) return `${d.rootStatus} to ${d.rootUrl}`;
  if (d.rootMode === "bio") return "Link-in-bio page";
  return "Not found (404)";
}

/**
 * Domains and API (Domains.dc.html, Phase 1 parts, the webhooks of a domain, Phase 3, and the
 * Fathom site of a domain, Phase 4).
 */
export function Domains() {
  const { me, active, isOwner, refresh, toast } = useApp();
  const primary = me.domains.find((d) => d.isPrimary) ?? me.domains[0];
  const [selectedId, setSelectedId] = useState<number | undefined>(
    active === "all" ? primary?.id : active,
  );
  // The domain switcher in the sidebar also chooses the domain shown here.
  useEffect(() => {
    if (active !== "all") setSelectedId(active);
  }, [active]);
  const selected = me.domains.find((d) => d.id === selectedId) ?? primary;
  // Members: the number of users with access to each domain, the owner included (Q44). The
  // same answer has the Fathom site, event, and state of each domain (the state for the owner).
  const [members, setMembers] = useState<Map<number, number> | null>(null);
  const [fathom, setFathom] = useState<Map<number, FathomInfo> | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    apiFetch<{
      domains: {
        id: number;
        members?: number;
        fathomSiteId?: string | null;
        fathomEvent?: string | null;
        fathomState?: FathomStateInfo | null;
      }[];
    }>("/domains")
      .then((r) => {
        setMembers(new Map(r.domains.map((d) => [d.id, d.members ?? 0])));
        setFathom(
          new Map(
            r.domains.map((d) => [
              d.id,
              {
                siteId: d.fathomSiteId ?? null,
                event: d.fathomEvent ?? null,
                state: d.fathomState ?? null,
              },
            ]),
          ),
        );
      })
      .catch(() => {
        setMembers(new Map());
        setFathom(new Map());
      });
  }, [me.domains, version]);

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Domains and API" />
      <div class="card stack">
        <h2>Your domains</h2>
        <TableWrap label="Your domains" id="domains-list">
          <table>
            <thead>
              <tr>
                <th scope="col">Domain</th>
                <th scope="col">Root goes to</th>
                <th scope="col">API base URL</th>
                <th scope="col">Members</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {me.domains.map((d) => (
                <tr key={d.id}>
                  <td>
                    <strong>{d.hostname}</strong>{" "}
                    {d.isPrimary ? <span class="badge">Primary</span> : null}
                  </td>
                  <td>{rootText(d)}</td>
                  <td>
                    <code>{shortBase(me, d.hostname)}/api/v1</code>
                  </td>
                  <td>{members === null ? "…" : (members.get(d.id) ?? "–")}</td>
                  <td>
                    <button
                      type="button"
                      class="button small"
                      aria-pressed={selected?.id === d.id ? "true" : "false"}
                      onClick={() => setSelectedId(d.id)}
                    >
                      Settings<span class="visually-hidden"> for {d.hostname}</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
        <p class="muted small">
          Members: the users with a role on the domain, you included. Manage them in{" "}
          <a href="/admin/users">Users</a>.
        </p>
      </div>

      {isOwner ? (
        me.cloudflare?.configured ? (
          <AddCustomDomain onAdded={async () => refresh()} />
        ) : (
          <AddDomain onAdded={async () => refresh()} />
        )
      ) : null}
      {selected ? (
        <DomainSettings
          key={selected.id}
          domain={selected}
          editable={isOwner}
          onSaved={async () => {
            await refresh();
            toast(`Saved the settings for ${selected.hostname}.`);
          }}
        />
      ) : null}
      {selected && isOwner && fathom ? (
        <FathomSettings
          key={`f${selected.id}`}
          domain={selected}
          info={fathom.get(selected.id) ?? null}
          tokenSet={me.fathom === true}
          onSaved={async (text) => {
            setVersion((v) => v + 1);
            toast(text);
          }}
        />
      ) : null}
      {selected && isOwner ? <Tokens key={`t${selected.id}`} domain={selected} /> : null}
      {selected && isOwner ? <Webhooks key={`w${selected.id}`} domain={selected} /> : null}
      {selected && isOwner && !selected.isPrimary ? (
        <RemoveDomain
          key={`r${selected.id}`}
          domain={selected}
          onRemoved={async () => {
            await refresh();
            // The card of the domain goes away with its button: the focus goes to the list.
            focusSoon("domains-list", "page-title");
            toast(`Removed ${selected.hostname}.`);
          }}
        />
      ) : null}
    </section>
  );
}

function AddDomain(props: { onAdded: () => Promise<void> }) {
  const { toast } = useApp();
  const [error, setError] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    if (!value.trim()) {
      setError("Type a domain name, for example example.com.");
      return;
    }
    try {
      const res = await apiFetch<{ domain: DomainInfo }>("/domains", { body: { hostname: value } });
      setValue("");
      await props.onAdded();
      toast(`Added ${res.domain.hostname}.`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <form class="card stack" onSubmit={submit} noValidate aria-labelledby="add-domain-title">
      <h2 id="add-domain-title">Add a domain</h2>
      <p class="muted">
        The domain must use Cloudflare DNS in the same account as CLCK. First attach it to the
        Worker on your computer with <code>npm run cf -- domains add &lt;domain&gt;</code>, or add
        it to <code>routes</code> in <code>wrangler.jsonc</code> and deploy. Then add it here.
      </p>
      <p class="hint">
        To check domains from here, connect Cloudflare in <a href="/admin/cloudflare">Cloudflare</a>
        .
      </p>
      <Field
        id="new-hostname"
        label="New domain"
        hint="For example: example.com or go.example.com"
        error={error}
      >
        {(aria) => (
          <input
            {...aria}
            {...codeInputProps}
            class="input"
            type="text"
            inputmode="url"
            autocomplete="off"
            value={value}
            onInput={(e) => setValue((e.currentTarget as HTMLInputElement).value)}
          />
        )}
      </Field>
      <div>
        <button type="submit" class="button primary">
          Add domain
        </button>
      </div>
    </form>
  );
}

function DomainSettings(props: {
  domain: DomainInfo;
  editable: boolean;
  onSaved: () => Promise<void>;
}) {
  const { me, setActive } = useApp();
  const d = props.domain;
  const [rootMode, setRootMode] = useState<DomainInfo["rootMode"]>(d.rootMode);
  // The link-in-bio page can be the root only when it is published (Q122). Null while it is
  // read.
  const [bioPublished, setBioPublished] = useState<boolean | null>(null);
  useEffect(() => {
    apiFetch<{ page: { published: boolean } | null }>(`/domains/${d.id}/bio`)
      .then((a) => setBioPublished(a.page?.published === true))
      .catch(() => setBioPublished(false));
  }, [d.id]);
  const bioOff = bioPublished !== true && d.rootMode !== "bio";
  const [rootUrl, setRootUrl] = useState(d.rootUrl ?? "");
  const [rootStatus, setRootStatus] = useState<301 | 302>(d.rootStatus);
  const [notFoundMode, setNotFoundMode] = useState(d.notFoundMode);
  const [caseSensitive, setCaseSensitive] = useState(d.caseSensitive);
  const [defaultStatus, setDefaultStatus] = useState<number>(d.defaultStatus === 302 ? 302 : 301);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [urlError, setUrlError] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    setProblems([]);
    setUrlError(null);
    if (rootMode === "redirect") {
      let ok = false;
      try {
        const u = new URL(rootUrl.trim());
        ok = u.protocol === "http:" || u.protocol === "https:";
      } catch {
        ok = false;
      }
      if (!ok) {
        const message =
          "Type the URL that the root redirects to. It starts with http:// or https://.";
        setUrlError(message);
        setProblems([{ field: "root-url", message }]);
        return;
      }
    }
    try {
      await apiFetch(`/domains/${d.id}`, {
        method: "PATCH",
        body: {
          rootMode,
          rootUrl: rootMode === "redirect" ? rootUrl.trim() : d.rootUrl,
          rootStatus,
          notFoundMode,
          caseSensitive,
          defaultStatus,
        },
      });
      await props.onSaved();
    } catch (err) {
      const field =
        err instanceof ApiError && err.code === "invalid_root_url"
          ? "root-url"
          : err instanceof ApiError && err.code === "bio_not_published"
            ? "root-bio"
            : null;
      if (field === "root-bio") setBioPublished(false);
      setProblems([{ field, message: errorMessage(err) }]);
    }
  };

  const disabled = !props.editable;
  return (
    <form class="card stack" onSubmit={submit} noValidate aria-labelledby="settings-title">
      <h2 id="settings-title">Settings for {d.hostname}</h2>
      <ErrorSummary problems={problems} />
      <fieldset class="stack-sm" disabled={disabled}>
        <legend>Root of the domain ({d.hostname}/)</legend>
        <div class="choices">
          <label class="choice">
            <input
              type="radio"
              name="root"
              checked={rootMode === "redirect"}
              onChange={() => setRootMode("redirect")}
            />
            Redirect to a URL
          </label>
          <label class="choice">
            <input
              type="radio"
              name="root"
              id="root-bio"
              checked={rootMode === "bio"}
              disabled={bioOff}
              aria-describedby="root-bio-note"
              onChange={() => setRootMode("bio")}
            />
            Link-in-bio page
          </label>
          <label class="choice">
            <input
              type="radio"
              name="root"
              checked={rootMode === "not_found"}
              onChange={() => setRootMode("not_found")}
            />
            Not found (404)
          </label>
        </div>
        <p id="root-bio-note" class="hint">
          {bioPublished === null ? (
            "Link-in-bio page: checking whether the domain has a published page…"
          ) : bioOff ? (
            <>
              Link-in-bio page is off until {d.hostname} has a published page. Make and publish it
              in{" "}
              <a href="/admin/bio" onClick={() => setActive(d.id)}>
                Link-in-bio page
              </a>
              .
            </>
          ) : (
            <>
              Link-in-bio page shows the published page of {d.hostname}. Change it in{" "}
              <a href="/admin/bio" onClick={() => setActive(d.id)}>
                Link-in-bio page
              </a>
              .
            </>
          )}
        </p>
        {rootMode === "redirect" ? (
          <>
            <Field id="root-url" label="Redirect URL" error={urlError}>
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  value={rootUrl}
                  onInput={(e) => setRootUrl((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
            <fieldset>
              <legend class="label">Redirect status</legend>
              <div class="choices">
                <label class="choice">
                  <input
                    type="radio"
                    name="root-status"
                    checked={rootStatus === 302}
                    onChange={() => setRootStatus(302)}
                  />
                  302 Temporary
                </label>
                <label class="choice">
                  <input
                    type="radio"
                    name="root-status"
                    checked={rootStatus === 301}
                    onChange={() => setRootStatus(301)}
                  />
                  301 Permanent
                </label>
              </div>
            </fieldset>
            <p class="hint">
              Use 302 until you are sure. Browsers keep 301 redirects in their cache.
            </p>
          </>
        ) : null}
      </fieldset>
      <p class="note small">
        Reserved on every domain: {RESERVED_PATHS.join(", ")}. Sign-in works on {me.primaryDomain}{" "}
        only.
      </p>
      <fieldset disabled={disabled}>
        <legend>Unknown slug</legend>
        <div class="choices">
          <label class="choice">
            <input
              type="radio"
              name="not-found"
              checked={notFoundMode === "page"}
              onChange={() => setNotFoundMode("page")}
            />
            404 page with similar slugs
          </label>
          <label class="choice">
            <input
              type="radio"
              name="not-found"
              checked={notFoundMode === "redirect_root"}
              onChange={() => setNotFoundMode("redirect_root")}
            />
            Redirect to root
          </label>
        </div>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Slugs</legend>
        <div class="choices">
          <label class="choice">
            <input
              type="radio"
              name="case"
              checked={!caseSensitive}
              onChange={() => setCaseSensitive(false)}
            />
            Case-insensitive
          </label>
          <label class="choice">
            <input
              type="radio"
              name="case"
              checked={caseSensitive}
              onChange={() => setCaseSensitive(true)}
            />
            Case-sensitive
          </label>
        </div>
        <p class="hint">This can change only while the domain has no links.</p>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Default status code</legend>
        <div class="choices">
          <label class="choice">
            <input
              type="radio"
              name="default-status"
              checked={defaultStatus === 301}
              onChange={() => setDefaultStatus(301)}
            />
            301 Permanent
          </label>
          <label class="choice">
            <input
              type="radio"
              name="default-status"
              checked={defaultStatus === 302}
              onChange={() => setDefaultStatus(302)}
            />
            302 Temporary
          </label>
        </div>
      </fieldset>
      {props.editable ? (
        <div>
          <button type="submit" class="button primary">
            Save settings
          </button>
        </div>
      ) : (
        <p class="muted small">Only the owner can change domain settings.</p>
      )}
    </form>
  );
}

function Tokens(props: { domain: DomainInfo }) {
  const { me, toast } = useApp();
  const d = props.domain;
  const base = shortBase(me, d.hostname);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [made, setMade] = useState<string | null>(null);
  const [toRevoke, setToRevoke] = useState<Token | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["links:read", "links:write"]);
  const [expiry, setExpiry] = useState("");
  // The server refuses a new token for a session older than 15 minutes.
  const [reauth, setReauth] = useState(false);
  const { route } = useLocation();
  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/domains");
    }
  };

  const load = () =>
    apiFetch<{ tokens: Token[] }>(`/domains/${d.id}/tokens`)
      .then((r) => setTokens(r.tokens))
      .catch((err) => setProblems([{ field: null, message: errorMessage(err) }]));
  useEffect(() => {
    void load();
  }, [d.id]);

  const create = async (e: Event) => {
    e.preventDefault();
    setProblems([]);
    if (!name.trim()) {
      setProblems([{ field: "token-name", message: "Type a name for the token." }]);
      return;
    }
    if (scopes.length === 0) {
      setProblems([{ field: "scope-links-read", message: "Choose at least one scope." }]);
      return;
    }
    try {
      const res = await apiFetch<{ token: string }>(`/domains/${d.id}/tokens`, {
        body: { name: name.trim(), scopes, expiresInDays: expiry ? Number(expiry) : null },
      });
      setMade(res.token);
      setName("");
      setReauth(false);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === "reauth_required") setReauth(true);
      else setProblems([{ field: null, message: errorMessage(err) }]);
    }
  };

  const revoke = async () => {
    const t = toRevoke;
    setToRevoke(null);
    if (!t) return;
    try {
      await apiFetch(`/domains/${d.id}/tokens/${t.id}`, { method: "DELETE" });
      await load();
      // The row goes away with its button: the focus goes to the table, or to the heading
      // of the card after the last token.
      focusSoon("token-list", "tokens-title");
      toast(`Revoked the token ${t.name}.`);
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  return (
    <div class="card stack">
      <h2 id="tokens-title" tabIndex={-1}>
        API tokens for {d.hostname}
      </h2>
      <p class="muted">
        Each token works on one domain only. Base URL: <code>{base}/api/v1</code> ·
        YOURLS-compatible: <code>{base}/yourls-api.php</code>
      </p>
      <ErrorSummary problems={problems} />
      {reauth ? (
        <div class="note warn stack-sm" role="alert">
          <p>For your security, sign in again to make this change.</p>
          <div>
            <button type="button" class="button" onClick={signInAgain}>
              Sign in again
            </button>
          </div>
        </div>
      ) : null}
      {made ? (
        <SecretNote
          id={`new-token-${d.id}`}
          label="New API token"
          value={made}
          announce="The new API token is shown below. Copy it now."
          copyLabel="Copy token"
          onDone={() => setMade(null)}
        >
          <p>
            <strong>Copy the token now. You cannot see it again.</strong>
          </p>
        </SecretNote>
      ) : null}
      {tokens.length > 0 ? (
        <TableWrap label="API tokens" id="token-list">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Token</th>
                <th scope="col">Scopes</th>
                <th scope="col">Last used</th>
                <th scope="col">Expires</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>
                    <code>{t.prefix}…</code>
                  </td>
                  <td>{t.scopes.join(", ")}</td>
                  <td>{t.lastUsedAt ? date(t.lastUsedAt) : "Not used"}</td>
                  <td>{date(t.expiresAt)}</td>
                  <td>
                    <button
                      type="button"
                      class="button small danger"
                      onClick={() => setToRevoke(t)}
                    >
                      Revoke<span class="visually-hidden"> {t.name}</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <p class="muted">No tokens yet.</p>
      )}
      <form class="stack" onSubmit={create} noValidate aria-labelledby="create-token-title">
        <h3 id="create-token-title">Create token</h3>
        <p class="muted small">
          Making a token needs a sign-in in the last 15 minutes. The token shows one time after you
          make it.
        </p>
        <Field id="token-name" label="Name" hint="For example: EmDash, or the name of the tool.">
          {(aria) => (
            <input
              {...aria}
              class="input"
              type="text"
              maxLength={60}
              autocomplete="off"
              value={name}
              onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            />
          )}
        </Field>
        <fieldset>
          <legend>Scopes</legend>
          <div class="stack-sm">
            {SCOPES.map((s) => (
              <label class="choice" key={s.value}>
                <input
                  id={`scope-${s.value.replace(":", "-")}`}
                  type="checkbox"
                  checked={scopes.includes(s.value)}
                  onChange={(e) =>
                    setScopes((list) =>
                      (e.currentTarget as HTMLInputElement).checked
                        ? [...list, s.value]
                        : list.filter((v) => v !== s.value),
                    )
                  }
                />
                {s.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div class="field">
          <label for="token-expiry">Expires</label>
          <select
            id="token-expiry"
            class="select"
            value={expiry}
            onChange={(e) => setExpiry((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="">Never</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In 1 year</option>
          </select>
        </div>
        <div>
          <button type="submit" class="button primary">
            Create token
          </button>
        </div>
      </form>
      <ConfirmDialog
        open={toRevoke !== null}
        title={`Revoke the token ${toRevoke?.name ?? ""}?`}
        confirmLabel="Revoke token"
        danger
        onConfirm={revoke}
        onClose={() => setToRevoke(null)}
      >
        <p>Tools that use this token stop working on {d.hostname}.</p>
      </ConfirmDialog>
    </div>
  );
}

/** "Add a custom domain" with the Cloudflare admin token (Domains.dc.html). */
function AddCustomDomain(props: { onAdded: () => Promise<void> }) {
  const { toast } = useApp();
  const [zones, setZones] = useState<CfZone[] | null>(null);
  const [zoneName, setZoneName] = useState("");
  const [sub, setSub] = useState("");
  const [result, setResult] = useState<DomainCheckResult | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch<{ zones: CfZone[] }>("/cloudflare/zones")
      .then((r) => setZones(r.zones))
      .catch((err) => setProblems([{ field: null, message: errorMessage(err) }]));
  }, []);

  const hostname = zoneName
    ? sub.trim()
      ? `${sub.trim().toLowerCase()}.${zoneName}`
      : zoneName
    : "";

  const check = async (e: Event) => {
    e.preventDefault();
    setProblems([]);
    setResult(null);
    if (!zoneName) {
      setProblems([
        { field: "cf-zone-pick", message: "Select a domain from your Cloudflare account." },
      ]);
      return;
    }
    if (
      sub.trim() &&
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(sub.trim())
    ) {
      setProblems([
        { field: "cf-sub", message: "A subdomain has letters, digits, hyphens, and dots only." },
      ]);
      return;
    }
    setBusy(true);
    try {
      setResult(
        await apiFetch<DomainCheckResult>(
          `/cloudflare/domains/check?hostname=${encodeURIComponent(hostname)}`,
        ),
      );
    } catch (err) {
      setProblems([{ field: null, message: errorMessage(err) }]);
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (!result) return;
    setProblems([]);
    try {
      const res = await apiFetch<{ domain: DomainInfo }>("/domains", {
        body: { hostname: result.hostname },
      });
      setResult(null);
      setSub("");
      await props.onAdded();
      toast(`Added ${res.domain.hostname}.`);
    } catch (err) {
      setProblems([{ field: null, message: errorMessage(err) }]);
    }
  };

  const subError = problems.find((p) => p.field === "cf-sub")?.message;
  const zoneError = problems.find((p) => p.field === "cf-zone-pick")?.message;
  return (
    <div class="card stack">
      <h2 id="add-custom-title">Add a custom domain</h2>
      <p class="muted">
        The domain must use Cloudflare DNS in the same account as CLCK. No DNS records to add.
      </p>
      <ErrorSummary problems={problems} />
      <form class="stack" onSubmit={check} noValidate aria-labelledby="add-custom-title">
        <div class="field">
          <label for="cf-zone-pick">Domain</label>
          <div id="cf-zone-pick-hint" class="hint">
            The list comes from your Cloudflare account.
          </div>
          <select
            id="cf-zone-pick"
            class="select"
            aria-describedby={
              zoneError ? "cf-zone-pick-hint cf-zone-pick-error" : "cf-zone-pick-hint"
            }
            aria-invalid={zoneError ? "true" : "false"}
            value={zoneName}
            onChange={(e) => {
              setZoneName((e.currentTarget as HTMLSelectElement).value);
              setResult(null);
            }}
          >
            <option value="">Select a domain from your Cloudflare account</option>
            {(zones ?? []).map((z) => (
              <option key={z.id} value={z.name}>
                {z.name}
              </option>
            ))}
          </select>
          {zoneError ? (
            <p id="cf-zone-pick-error" class="error-text">
              <span class="visually-hidden">Error: </span>
              {zoneError}
            </p>
          ) : null}
        </div>
        <Field
          id="cf-sub"
          label="Subdomain (optional)"
          hint={
            zoneName
              ? `For example: go, for go.${zoneName}. Leave it empty for ${zoneName}.`
              : "For example: go"
          }
          error={subError}
        >
          {(aria) => (
            <input
              {...aria}
              {...codeInputProps}
              class="input"
              type="text"
              autocomplete="off"
              value={sub}
              onInput={(e) => {
                setSub((e.currentTarget as HTMLInputElement).value);
                setResult(null);
              }}
            />
          )}
        </Field>
        <div>
          <button type="submit" class="button" disabled={busy}>
            {busy ? "Checking…" : "Check domain"}
          </button>
        </div>
      </form>
      {result ? (
        <div class="stack" role="status">
          <h3>{result.hostname}</h3>
          <DomainChecks result={result} />
          {result.inClck ? (
            <p class="note ok">This domain is already in CLCK.</p>
          ) : (
            <div class="stack-sm">
              <p class="hint">
                Adding the domain makes its settings and API in CLCK. Visitors reach it after it is
                attached.
              </p>
              <div>
                <button type="button" class="button primary" onClick={add}>
                  Add domain
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Removes a domain from CLCK: only without links, and after the hostname is typed. */
function RemoveDomain(props: { domain: DomainInfo; onRemoved: () => Promise<void> }) {
  const { me } = useApp();
  const d = props.domain;
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [check, setCheck] = useState<DomainCheckResult | null>(null);
  const remove = async (typed: string) => {
    setOpen(false);
    setProblem(null);
    try {
      // The app approvals of the domain end first, in steps (Phase 6).
      await apiSteps(`/domains/${d.id}`, { method: "DELETE", body: { confirm: typed } });
      await props.onRemoved();
    } catch (err) {
      setProblem(errorMessage(err));
    }
  };
  return (
    <div class="card stack">
      <h2>Remove {d.hostname}</h2>
      <p class="muted">
        You can remove a domain that never had links. This deletes its settings and API tokens in
        CLCK. To detach it from the Worker, run on your computer:
      </p>
      <Command text={`npm run cf -- domains remove ${d.hostname}`} />
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      <div class="cluster">
        {me.cloudflare?.configured ? (
          <button
            type="button"
            class="button"
            onClick={async () => {
              setProblem(null);
              try {
                setCheck(
                  await apiFetch<DomainCheckResult>(
                    `/cloudflare/domains/check?hostname=${encodeURIComponent(d.hostname)}`,
                  ),
                );
              } catch (err) {
                setProblem(errorMessage(err));
              }
            }}
          >
            Check on Cloudflare
          </button>
        ) : null}
        <button type="button" class="button danger" onClick={() => setOpen(true)}>
          Remove domain<span class="visually-hidden"> {d.hostname}</span>
        </button>
      </div>
      {check ? (
        <div role="status">
          <DomainChecks result={check} />
        </div>
      ) : null}
      <TypedConfirmDialog
        open={open}
        title={`Remove ${d.hostname} from CLCK?`}
        expected={d.hostname}
        confirmLabel="Remove domain"
        onConfirm={(typed) => void remove(typed)}
        onClose={() => setOpen(false)}
      >
        <p>Its settings and API tokens are deleted. This cannot be undone.</p>
      </TypedConfirmDialog>
    </div>
  );
}
