import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type OAuthScope, scopeLabel } from "../../../../shared/oauth";
import { apiFetch, errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/dialog";
import { TableWrap } from "../../components/table";
import { useApp } from "../../state";
import { day } from "./shared";

/**
 * "Connected apps" (every user) and "All connected apps" (the owner): the grants of the Apps
 * screen (docs/plan-phase-6.md, "Admin: the Apps screen"). A user sees and revokes the user's
 * own grants, on each domain that the user can see. The owner sees and revokes every grant of
 * the active domain. The server checks who may do what again.
 */

/** A grant as `GET /domains/:id/oauth/grants` gives it. Never a token or a hash. */
export interface GrantView {
  id: number;
  domainId: number;
  userId: number;
  userEmail: string | null;
  app: {
    id: number;
    name: string;
    kind: "registered" | "document";
    members: boolean;
    disabled: boolean;
  };
  resource: "mcp" | "api";
  scopes: OAuthScope[];
  /** The scopes that work now: the role of now, the app, and its `members`. */
  scopesNow: OAuthScope[];
  roleLimits: boolean;
  appClosed: boolean;
  state: "active" | "pending" | "ended";
  approvedAt: number;
  lastUsedAt: number | null;
  endsAt: number;
  idleEndsAt: number | null;
}

interface GrantsAnswer {
  grants: GrantView[];
  oauth: boolean;
  /** The owner's list: the cursor of the next 100, or null at the end. */
  next_cursor?: string | null;
}

/** A grant of `GET /oauth/grants/mine`: with the hostname of its domain. */
interface OwnGrantView extends GrantView {
  hostname: string;
}

const ACCESS: Record<GrantView["resource"], string> = {
  mcp: "AI tools (MCP)",
  api: "API",
};

/** The notes of a grant that gives less than its scopes show (R122), as text. */
function grantNotes(g: GrantView, own: boolean): string[] {
  const notes: string[] = [];
  const whose = own ? "Your role" : "The user's role";
  if (g.state === "ended") {
    notes.push("Ended. It works for nothing, and the daily job deletes it.");
    return notes;
  }
  if (g.state === "pending") notes.push("Not finished: the app has not taken its token yet.");
  if (g.app.disabled) notes.push("The owner disabled this app. It works for nothing now.");
  else if (g.appClosed) {
    notes.push("The app is no longer open to members. It works for nothing now.");
  } else if (g.roleLimits) {
    notes.push(
      g.scopesNow.length === 0
        ? `${whose} on this domain gives none of this now.`
        : `${whose} on this domain now gives only: ${g.scopesNow
            .map((s) => scopeLabel(s, g.resource))
            .join("; ")}.`,
    );
  }
  return notes;
}

function GrantTable(props: {
  label: string;
  grants: GrantView[];
  hostname: (domainId: number) => string;
  /** The owner's list: the user of each grant, and no domain column. */
  owner: boolean;
  onRevoke: (grant: GrantView) => void;
}) {
  return (
    <TableWrap label={props.label}>
      <table class="grants-table">
        <thead>
          <tr>
            <th scope="col">App</th>
            <th scope="col">{props.owner ? "User" : "Domain"}</th>
            <th scope="col">Access</th>
            <th scope="col">Scopes</th>
            <th scope="col">Approved</th>
            <th scope="col">Last used</th>
            <th scope="col">Ends</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {props.grants.map((g) => {
            const notes = grantNotes(g, !props.owner);
            const host = props.hostname(g.domainId);
            return (
              <tr key={`${g.domainId}-${g.id}`}>
                <td>
                  <strong>
                    <bdi>{g.app.name}</bdi>
                  </strong>
                </td>
                <td class="grant-who">
                  {props.owner ? (
                    <span class="email">{g.userEmail}</span>
                  ) : (
                    <span class="host">{host}</span>
                  )}
                </td>
                <td>{ACCESS[g.resource]}</td>
                <td>
                  <ul class="plain-list">
                    {g.scopes.map((s) => (
                      <li key={s}>{scopeLabel(s, g.resource)}</li>
                    ))}
                  </ul>
                  {notes.map((n) => (
                    <p key={n} class="small status-hint">
                      <strong>Note: </strong>
                      {n}
                    </p>
                  ))}
                </td>
                <td class="grant-date">{day(g.approvedAt)}</td>
                <td class="grant-date">{g.lastUsedAt ? day(g.lastUsedAt) : "Not used"}</td>
                <td class="grant-date">
                  {day(g.endsAt)}
                  {g.idleEndsAt !== null && g.idleEndsAt < g.endsAt && g.state === "active" ? (
                    <div class="small muted">Sooner if not used by {day(g.idleEndsAt)}</div>
                  ) : null}
                </td>
                <td>
                  <button
                    type="button"
                    class="button small danger"
                    onClick={() => props.onRevoke(g)}
                  >
                    Revoke
                    <span class="visually-hidden">
                      {" "}
                      {g.app.name} on {host}
                      {props.owner && g.userEmail ? ` for ${g.userEmail}` : ""}
                    </span>
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
  );
}

/**
 * The confirm of a revoke, and the call. After it, `done` reloads the grants (of both cards:
 * the same grant can be in each), and the focus goes to the card's heading, because the row
 * and its button are gone.
 */
function useRevoke(
  done: () => void,
  hostname: (id: number) => string,
  heading: RefObject<HTMLHeadingElement | null>,
) {
  const { toast } = useApp();
  const [target, setTarget] = useState<GrantView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The focus moves in an effect, after the effect of the dialog that closes it: while the
  // modal dialog is open, the rest of the page is inert and takes no focus.
  const [refocus, setRefocus] = useState(0);
  useEffect(() => {
    if (refocus > 0) heading.current?.focus();
  }, [refocus]);
  const dialog = (
    <ConfirmDialog
      open={target !== null}
      title={`Revoke ${target?.app.name ?? ""} on ${target ? hostname(target.domainId) : ""}?`}
      confirmLabel="Revoke"
      danger
      onClose={() => setTarget(null)}
      onConfirm={async () => {
        const g = target;
        setTarget(null);
        if (!g) return;
        setProblem(null);
        try {
          await apiFetch(`/domains/${g.domainId}/oauth/grants/${g.id}`, { method: "DELETE" });
          toast(`Revoked ${g.app.name} on ${hostname(g.domainId)}.`);
        } catch (error) {
          setProblem(errorMessage(error));
        }
        done();
        setRefocus((n) => n + 1);
      }}
    >
      <p>
        The app loses its access at once, and its tokens stop working. To use it again, approve it
        again in the app.
      </p>
    </ConfirmDialog>
  );
  return { ask: setTarget, dialog, problem };
}

/** What the two cards share: a change of one reloads both. */
export interface GrantCardProps {
  /** Goes up after each revoke, in either card. */
  version: number;
  onRevoked: () => void;
}

/**
 * "Connected apps": the user's own grants on every domain that the user can see, in one
 * request (Phase 6 review, F5). A load that fails shows its error and keeps the list that was
 * loaded before.
 */
export function ConnectedApps(props: GrantCardProps) {
  const { me } = useApp();
  const [grants, setGrants] = useState<OwnGrantView[] | null>(null);
  const [oauthOff, setOauthOff] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The hostname comes with each grant, so a domain that is not in the sidebar yet has one.
  const hostname = (id: number) =>
    grants?.find((g) => g.domainId === id)?.hostname ??
    me.domains.find((d) => d.id === id)?.hostname ??
    "";

  const load = async () => {
    try {
      const answer = await apiFetch<{ grants: OwnGrantView[]; oauth: boolean }>(
        "/oauth/grants/mine",
      );
      setGrants(answer.grants);
      setOauthOff(!answer.oauth);
      setProblem(null);
    } catch (error) {
      setProblem(`The list could not be read again. ${errorMessage(error)}`);
    }
  };
  useEffect(() => {
    void load();
  }, [props.version]);
  const heading = useRef<HTMLHeadingElement>(null);
  const revoke = useRevoke(props.onRevoked, hostname, heading);

  return (
    <div class="card stack">
      <h2 ref={heading} tabIndex={-1}>
        Connected apps
      </h2>
      <p class="muted">
        The apps and AI tools that you approved. Each has access to one domain, with the scopes that
        you checked, for 90 days or until you revoke it. It can never do more than your role allows.
      </p>
      {oauthOff ? (
        <p class="note warn">
          Apps are turned off on this install. No approval works until the owner turns them on.
        </p>
      ) : null}
      {problem || revoke.problem ? (
        <p class="error-text" role="alert">
          {problem ?? revoke.problem}
        </p>
      ) : null}
      {grants === null ? (
        problem ? null : (
          <p class="muted">Loading…</p>
        )
      ) : grants.length === 0 ? (
        <p class="muted">You have not approved an app.</p>
      ) : (
        <GrantTable
          label="Connected apps"
          grants={grants}
          hostname={hostname}
          owner={false}
          onRevoke={revoke.ask}
        />
      )}
      {revoke.dialog}
    </div>
  );
}

/**
 * "All connected apps" (the owner): the grants of the active domain with their users, 100 at a
 * time (Phase 6 review, C6), in the order of the user and then the approval. "Show more" reads
 * the next 100. A load that fails shows its error and keeps what is on the page.
 */
export function AllConnectedApps(props: GrantCardProps) {
  const { domain } = useApp();
  const [grants, setGrants] = useState<GrantView[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Said in a status region that is always on the page.
  const [said, setSaid] = useState("");
  const hostname = () => domain?.hostname ?? "";
  // An answer for a domain that is no longer the active one is dropped.
  const shown = useRef<number | null>(null);
  shown.current = domain?.id ?? null;

  /** Reads the first page, or with `more` the page after the last grant on the page. */
  const load = async (more: boolean) => {
    if (!domain || (more && (next === null || busy))) return;
    const id = domain.id;
    setBusy(true);
    try {
      const query = more ? `?cursor=${encodeURIComponent(next ?? "")}` : "";
      const answer = await apiFetch<GrantsAnswer>(`/domains/${id}/oauth/grants${query}`);
      if (shown.current !== id) return;
      const all = more ? [...(grants ?? []), ...answer.grants] : answer.grants;
      setGrants(all);
      setNext(answer.next_cursor ?? null);
      setProblem(null);
      if (more) {
        setSaid(
          `${answer.grants.length} more shown, ${all.length} in all.${
            answer.next_cursor ? "" : " That is every approval of this domain."
          }`,
        );
      }
    } catch (error) {
      if (shown.current !== id) return;
      setProblem(
        more
          ? `The next approvals could not be read. ${errorMessage(error)}`
          : `The list could not be read again. ${errorMessage(error)}`,
      );
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setGrants(null);
    setNext(null);
    setSaid("");
    setProblem(null);
  }, [domain?.id]);
  useEffect(() => {
    void load(false);
  }, [domain?.id, props.version]);
  const heading = useRef<HTMLHeadingElement>(null);
  const revoke = useRevoke(props.onRevoked, hostname, heading);

  return (
    <div class="card stack">
      <h2 ref={heading} tabIndex={-1}>
        All connected apps{domain ? ` on ${domain.hostname}` : ""}
      </h2>
      {!domain ? (
        <p class="muted">Choose one domain in the sidebar to see the apps of every user on it.</p>
      ) : (
        <>
          <p class="muted">
            Every approval of every user on this domain, 100 at a time, in the order of the users. A
            revoke takes the access away at once.
          </p>
          {problem || revoke.problem ? (
            <p class="error-text" role="alert">
              {problem ?? revoke.problem}
            </p>
          ) : null}
          {grants === null ? (
            problem ? null : (
              <p class="muted">Loading…</p>
            )
          ) : grants.length === 0 ? (
            <p class="muted">No user approved an app on this domain.</p>
          ) : (
            <GrantTable
              label={`All connected apps on ${domain.hostname}`}
              grants={grants}
              hostname={hostname}
              owner
              onRevoke={revoke.ask}
            />
          )}
          {grants !== null && next !== null ? (
            <div class="cluster-sm">
              <button
                type="button"
                class="button"
                aria-disabled={busy ? "true" : undefined}
                onClick={() => void load(true)}
              >
                Show more approvals
              </button>
              <span class="small muted">
                {grants.length} shown, in the order of the users. There are more.
              </span>
            </div>
          ) : null}
          <p class="small muted" role="status">
            {said}
          </p>
        </>
      )}
      {revoke.dialog}
    </div>
  );
}
