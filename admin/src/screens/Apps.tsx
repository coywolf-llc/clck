import { useEffect, useState } from "preact/hooks";
import { apiFetch, errorMessage } from "../api/client";
import { PageHeading } from "../components/page";
import { useApp } from "../state";
import { AppRow, type AppView } from "./apps/AppRow";
import { DocumentApp } from "./apps/DocumentApp";
import { AllConnectedApps, ConnectedApps } from "./apps/Grants";
import { RegisterApp } from "./apps/RegisterApp";
import { Switches } from "./apps/Switches";

/**
 * Apps (docs/plan-phase-6.md, "Admin: the Apps screen", Task 13), cards in the style of
 * `Domains.dc.html`. Every user sees "Connected apps": the apps that the user approved. The
 * owner also sees "All connected apps" of the active domain, the app registry, and the
 * switches. The server checks every role again: a card that is not shown is a route that
 * answers `403`.
 */
export function Apps() {
  const { isOwner } = useApp();
  // A revoke in one grant card reloads both: the owner's own grant is in each.
  const [version, setVersion] = useState(0);
  const revoked = () => setVersion((v) => v + 1);
  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Apps" />
      <p class="muted">
        Apps and AI tools get access to one domain when a user approves them on an approval screen.
        No token is pasted. An app can do only what the user checked and the user's role allows.
      </p>
      <ConnectedApps version={version} onRevoked={revoked} />
      {isOwner ? (
        <>
          <AllConnectedApps version={version} onRevoked={revoked} />
          <Registry />
          <Switches />
        </>
      ) : null}
    </section>
  );
}

/** The app registry (the owner): the apps that may ask for an approval at all. */
function Registry() {
  const { toast } = useApp();
  const [apps, setApps] = useState<AppView[] | null>(null);
  const [max, setMax] = useState(50);
  const [problem, setProblem] = useState<string | null>(null);

  const load = async () => {
    try {
      const answer = await apiFetch<{ apps: AppView[]; max: number }>("/oauth/apps");
      setApps(answer.apps);
      setMax(answer.max);
      setProblem(null);
    } catch (error) {
      setProblem(errorMessage(error));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const full = apps !== null && apps.length >= max;

  return (
    <div class="card stack">
      <h2>Apps</h2>
      <p class="muted">
        Only an app that is here can ask a user for an approval. An app is known in two ways: you
        register it and get its client ID, or you allow it by the address of its document. An app
        can never add itself.
      </p>
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      {apps === null ? (
        problem ? null : (
          <p class="muted">Loading…</p>
        )
      ) : apps.length === 0 ? (
        <p class="muted">No app yet.</p>
      ) : (
        <ul class="app-list">
          {apps.map((app) => (
            <AppRow key={app.id} app={app} onChanged={load} />
          ))}
        </ul>
      )}
      <RegisterApp full={full} onMade={load} />
      <DocumentApp
        full={full}
        onMade={async (name) => {
          toast(`Allowed ${name}.`);
          await load();
        }}
      />
    </div>
  );
}
