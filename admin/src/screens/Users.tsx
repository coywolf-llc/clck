import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { CopyButton } from "../components/copy";
import { ConfirmDialog, TypedConfirmDialog } from "../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { PageHeading } from "../components/page";
import { TableWrap } from "../components/table";
import { type DomainInfo, useApp } from "../state";

/**
 * Users and invites (owner only, docs/plan-phase-2.md Task 10, Q44, Q45, Q63). Each user has
 * a role on each domain: no access, viewer, or editor. The owner has every domain. An invite
 * link is shown one time, here only. CLCK sends no email.
 */

type MemberRole = "editor" | "viewer";
type RoleChoice = MemberRole | "none";

interface DomainRoleView {
  id: number;
  hostname: string;
  role: MemberRole;
}

interface UserView {
  id: number;
  email: string;
  owner: boolean;
  createdAt: string;
  domains: DomainRoleView[];
}

interface InviteView {
  id: number;
  email: string;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
  domains: DomainRoleView[];
}

const ROLE_LABEL: Record<RoleChoice, string> = {
  none: "No access",
  viewer: "Viewer",
  editor: "Editor",
};

export const INVITE_NOTE =
  "Send this link yourself. CLCK sends no email. It works one time and ends in 7 days.";

function date(value: string): string {
  return new Date(value).toLocaleDateString("en-US", { dateStyle: "medium" });
}

/** The roles of a form as the API wants them: domains with "No access" are left out. */
function rolesBody(choices: Record<number, RoleChoice>): { id: number; role: MemberRole }[] {
  return Object.entries(choices)
    .filter((entry): entry is [string, MemberRole] => entry[1] !== "none")
    .map(([id, role]) => ({ id: Number(id), role }));
}

function RoleList(props: { domains: DomainRoleView[] }) {
  if (props.domains.length === 0) return <span class="muted">No access</span>;
  return (
    <ul class="role-list">
      {props.domains.map((d) => (
        <li key={d.id}>
          {d.hostname}: {ROLE_LABEL[d.role]}
        </li>
      ))}
    </ul>
  );
}

/** One select for each domain: "No access", "Viewer", or "Editor". */
function RoleFields(props: {
  idPrefix: string;
  domains: DomainInfo[];
  value: Record<number, RoleChoice>;
  onChange: (value: Record<number, RoleChoice>) => void;
}) {
  return (
    <div class="grid-2">
      {props.domains.map((d) => {
        const id = `${props.idPrefix}-${d.id}`;
        return (
          <div class="field" key={d.id}>
            <label for={id}>{d.hostname}</label>
            <select
              id={id}
              class="select"
              value={props.value[d.id] ?? "none"}
              onChange={(e) =>
                props.onChange({
                  ...props.value,
                  [d.id]: (e.currentTarget as HTMLSelectElement).value as RoleChoice,
                })
              }
            >
              <option value="none">No access</option>
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
            </select>
          </div>
        );
      })}
    </div>
  );
}

export function Users() {
  const { me, toast } = useApp();
  const { route } = useLocation();
  const [users, setUsers] = useState<UserView[] | null>(null);
  const [invites, setInvites] = useState<InviteView[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [made, setMade] = useState<{ email: string; link: string } | null>(null);
  const [editing, setEditing] = useState<UserView | null>(null);
  const [toRemove, setToRemove] = useState<UserView | null>(null);
  const [toRevoke, setToRevoke] = useState<InviteView | null>(null);

  const load = async () => {
    const [u, i] = await Promise.all([
      apiFetch<{ users: UserView[] }>("/users"),
      apiFetch<{ invites: InviteView[] }>("/invites"),
    ]);
    setUsers(u.users);
    setInvites(i.invites);
  };
  useEffect(() => {
    load().catch((e) => setMessage(errorMessage(e)));
  }, []);

  /** Runs a change. A session older than 15 minutes gets the "sign in again" note. */
  const run = async (action: () => Promise<void>, done?: string): Promise<boolean> => {
    setMessage(null);
    try {
      await action();
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") setReauth(true);
      else setMessage(errorMessage(e));
      return false;
    }
    // The change is made. A failed reload of the lists does not hide it (an invite link
    // must still show, because it cannot be shown again).
    if (done) toast(done);
    await load().catch((e) => setMessage(errorMessage(e)));
    return true;
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/users");
    }
  };

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Users" />
      <p class="muted">
        Each user has a role on each domain. A viewer sees the links and reports. An editor can also
        make, change, and delete links. You are the owner: you have every domain, and only you
        manage domains, API tokens, users, and Cloudflare.
      </p>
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
      {message ? (
        <p class="error-text" role="alert">
          {message}
        </p>
      ) : null}

      <div class="card stack">
        <h2>Users</h2>
        {users === null ? (
          <p class="muted">Loading…</p>
        ) : (
          <TableWrap label="Users">
            <table class="users-table">
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Roles</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <span class="email">{u.email}</span>{" "}
                      {u.owner ? <span class="badge">Owner</span> : null}
                      {u.id === me.user.id ? <span class="badge">You</span> : null}
                    </td>
                    <td>{u.owner ? "Every domain" : <RoleList domains={u.domains} />}</td>
                    <td>
                      {u.owner ? null : (
                        <div class="cluster">
                          <button
                            type="button"
                            class="button small"
                            aria-pressed={editing?.id === u.id ? "true" : "false"}
                            onClick={() => setEditing(u)}
                          >
                            Change roles<span class="visually-hidden"> of {u.email}</span>
                          </button>
                          <button
                            type="button"
                            class="button small danger"
                            onClick={() => setToRemove(u)}
                          >
                            Remove user<span class="visually-hidden"> {u.email}</span>
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      {editing ? (
        <RolesEditor
          key={editing.id}
          user={editing}
          domains={me.domains}
          onCancel={() => setEditing(null)}
          onSave={async (domains) => {
            const ok = await run(
              () =>
                apiFetch(`/users/${editing.id}`, { method: "PATCH", body: { domains } }).then(
                  () => undefined,
                ),
              `Saved the roles of ${editing.email}.`,
            );
            if (ok) setEditing(null);
          }}
        />
      ) : null}

      <InviteForm
        domains={me.domains}
        onSubmit={async (email, domains) => {
          const out: { made: { email: string; link: string } | null } = { made: null };
          const ok = await run(async () => {
            const res = await apiFetch<{ link: string; invite: { email: string } }>("/invites", {
              body: { email, domains },
            });
            out.made = { email: res.invite.email, link: res.link };
          });
          if (ok && out.made) setMade(out.made);
          return ok;
        }}
      >
        {made ? <MadeLink made={made} onDone={() => setMade(null)} /> : null}
      </InviteForm>

      <div class="card stack">
        <h2>Open invites</h2>
        {invites.length === 0 ? (
          <p class="muted">No open invites.</p>
        ) : (
          <TableWrap label="Open invites">
            <table class="users-table">
              <thead>
                <tr>
                  <th scope="col">Email</th>
                  <th scope="col">Roles</th>
                  <th scope="col">Ends</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {invites.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <span class="email">{i.email}</span>
                    </td>
                    <td>
                      <RoleList domains={i.domains} />
                    </td>
                    <td>{i.expired ? `Ended ${date(i.expiresAt)}` : date(i.expiresAt)}</td>
                    <td>
                      <button
                        type="button"
                        class="button small danger"
                        onClick={() => setToRevoke(i)}
                      >
                        Revoke<span class="visually-hidden"> the invite for {i.email}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      <ConfirmDialog
        open={toRevoke !== null}
        title={`Revoke the invite for ${toRevoke?.email ?? ""}?`}
        confirmLabel="Revoke invite"
        danger
        onClose={() => setToRevoke(null)}
        onConfirm={() => {
          const invite = toRevoke;
          setToRevoke(null);
          if (!invite) return;
          void run(
            () => apiFetch(`/invites/${invite.id}`, { method: "DELETE" }).then(() => undefined),
            `Revoked the invite for ${invite.email}.`,
          );
        }}
      >
        <p>The link stops working. You can make a new invite later.</p>
      </ConfirmDialog>

      <TypedConfirmDialog
        open={toRemove !== null}
        title={`Remove ${toRemove?.email ?? ""}?`}
        expected={toRemove?.email ?? ""}
        confirmLabel="Remove user"
        onClose={() => setToRemove(null)}
        onConfirm={(typed) => {
          const user = toRemove;
          setToRemove(null);
          if (!user) return;
          if (editing?.id === user.id) setEditing(null);
          void run(
            () =>
              apiFetch(`/users/${user.id}`, { method: "DELETE", body: { confirm: typed } }).then(
                () => undefined,
              ),
            `Removed ${user.email}.`,
          );
        }}
      >
        <p>
          The user is signed out at once. Their passkeys, recovery codes, and roles are deleted.
          Their links stay. This cannot be undone.
        </p>
      </TypedConfirmDialog>
    </section>
  );
}

function RolesEditor(props: {
  user: UserView;
  domains: DomainInfo[];
  onSave: (domains: { id: number; role: MemberRole }[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState<Record<number, RoleChoice>>(() =>
    Object.fromEntries(props.user.domains.map((d) => [d.id, d.role])),
  );
  const [busy, setBusy] = useState(false);
  const titleId = `roles-title-${props.user.id}`;
  const heading = useRef<HTMLHeadingElement>(null);
  // The editor opens below the table: move focus to it, so keyboard and screen-reader users
  // land on it (and it scrolls into view at phone width).
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <form
      class="card stack"
      aria-labelledby={titleId}
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await props.onSave(rolesBody(value));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 id={titleId} ref={heading} tabIndex={-1}>
        Roles of <span class="email">{props.user.email}</span>
      </h2>
      <p class="muted small">
        "No access" hides the domain from the user. A change applies at once.
      </p>
      <fieldset>
        <legend>Role on each domain</legend>
        <RoleFields
          idPrefix={`roles-${props.user.id}`}
          domains={props.domains}
          value={value}
          onChange={setValue}
        />
      </fieldset>
      <div class="cluster">
        <button type="submit" class="button primary" disabled={busy}>
          Save roles
        </button>
        <button type="button" class="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * The invite link, one time. It is kept in the memory of this screen only: it is not in the
 * list of open invites, and the server cannot show it again.
 */
function MadeLink(props: { made: { email: string; link: string }; onDone: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.made.link]);
  return (
    <div class="note ok stack-sm" role="status" ref={ref}>
      <p>
        <strong>Invite link for {props.made.email}. Copy it now. You cannot see it again.</strong>
      </p>
      <p class="secret">{props.made.link}</p>
      <p>{INVITE_NOTE}</p>
      <div class="cluster">
        <CopyButton text={props.made.link} label="Copy link" />
        <button type="button" class="button" onClick={props.onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

function InviteForm(props: {
  domains: DomainInfo[];
  onSubmit: (email: string, domains: { id: number; role: MemberRole }[]) => Promise<boolean>;
  children?: ComponentChildren;
}) {
  const [email, setEmail] = useState("");
  const [roles, setRoles] = useState<Record<number, RoleChoice>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const firstDomain = props.domains[0];
  const rolesField = firstDomain ? `invite-role-${firstDomain.id}` : null;

  const submit = async (e: Event) => {
    e.preventDefault();
    const found: Record<string, string> = {};
    const value = email.trim();
    if (!value) found["invite-email"] = "Type the email address of the person you invite.";
    else if (!/^[^\s@]+@[^\s@]+$/.test(value)) {
      found["invite-email"] = "Type a valid email address, for example name@example.com.";
    }
    const domains = rolesBody(roles);
    if (domains.length === 0 && rolesField) {
      found[rolesField] = "Choose Viewer or Editor for at least one domain.";
    }
    setErrors(found);
    setProblems(Object.entries(found).map(([field, message]) => ({ field, message })));
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      if (await props.onSubmit(value, domains)) {
        setEmail("");
        setRoles({});
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="card stack" onSubmit={submit} noValidate aria-labelledby="invite-title">
      <h2 id="invite-title">Invite a user</h2>
      <ErrorSummary problems={problems} />
      <Field
        id="invite-email"
        label="Email address"
        hint="The invite works for this address only."
        error={errors["invite-email"]}
      >
        {(aria) => (
          <input
            {...aria}
            {...codeInputProps}
            class="input"
            name="invite-email"
            type="email"
            autocomplete="off"
            maxLength={254}
            value={email}
            onInput={(e) => setEmail((e.currentTarget as HTMLInputElement).value)}
          />
        )}
      </Field>
      <fieldset
        aria-describedby={rolesField && errors[rolesField] ? "invite-roles-error" : undefined}
      >
        <legend>Role on each domain</legend>
        <RoleFields
          idPrefix="invite-role"
          domains={props.domains}
          value={roles}
          onChange={setRoles}
        />
        {rolesField && errors[rolesField] ? (
          <p id="invite-roles-error" class="error-text">
            <span class="visually-hidden">Error: </span>
            {errors[rolesField]}
          </p>
        ) : null}
      </fieldset>
      <div>
        <button type="submit" class="button primary" disabled={busy}>
          Make invite link
        </button>
      </div>
      {props.children}
    </form>
  );
}
