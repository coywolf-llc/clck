import { useEffect, useState } from "preact/hooks";
import { SWITCH_TEXT, type SwitchKey } from "../../../../shared/oauth";
import { apiFetch, errorMessage } from "../../api/client";
import { CopyButton } from "../../components/copy";
import { ConfirmDialog } from "../../components/dialog";
import { shortBase } from "../../links";
import { useApp } from "../../state";
import { AS_SWITCH, useChange } from "./shared";

/**
 * The owner's switches (docs/plan-phase-6.md, "The owner's switches", Q153): "Apps (OAuth)" for
 * the install, and for each domain the AI tools endpoint and its two write tools. All are off
 * after the update. Each change needs a fresh session and writes an audit row (the server).
 * A switch that opens more asks first, with its text. Each shows the address to paste into a
 * client when it is on.
 */

interface SwitchState {
  oauth: boolean;
  domains: { id: number; hostname: string; mcp: boolean; mcpCreate: boolean; mcpUpdate: boolean }[];
}

type DomainKey = "mcp" | "mcpCreate" | "mcpUpdate";
const DOMAIN_KEYS: { key: SwitchKey; field: DomainKey }[] = [
  { key: "mcp", field: "mcp" },
  { key: "mcp_create", field: "mcpCreate" },
  { key: "mcp_update", field: "mcpUpdate" },
];

/** An address to paste into a client, with a copy button. */
function PasteUrl(props: { label: string; url: string }) {
  return (
    <div class="cluster-sm paste-url">
      <span class="small">{props.label}</span>
      <code class="break">{props.url}</code>
      <CopyButton text={props.url} label="Copy" small />
    </div>
  );
}

function Switch(props: {
  id: string;
  label: string;
  text: string;
  on: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
  children?: preact.ComponentChildren;
}) {
  return (
    <div class="field switch-field">
      <label class="choice" for={props.id}>
        <input
          {...AS_SWITCH}
          id={props.id}
          type="checkbox"
          checked={props.on}
          aria-describedby={`${props.id}-text`}
          aria-disabled={props.disabled ? "true" : undefined}
          onClick={(e) => {
            // The state changes only when the server says so.
            e.preventDefault();
            if (!props.disabled) props.onChange(!props.on);
          }}
        />
        {props.label}
      </label>
      <p id={`${props.id}-text`} class="hint">
        {props.text}
      </p>
      {props.on ? props.children : null}
    </div>
  );
}

export function Switches() {
  const { me, toast } = useApp();
  const [state, setState] = useState<SwitchState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ key: SwitchKey; domainId: number | null; name: string } | null>(
    null,
  );
  const change = useChange();

  const load = async () => {
    try {
      setState(await apiFetch<SwitchState>("/oauth/settings"));
    } catch (error) {
      setProblem(errorMessage(error));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const set = async (key: SwitchKey, domainId: number | null, on: boolean, name: string) => {
    const done = await change.run(async () => {
      await apiFetch("/oauth/settings", {
        method: "PUT",
        body: domainId === null ? { key, on } : { key, on, domainId },
      });
    });
    if (done) {
      toast(`${name}: ${on ? "on" : "off"}.`);
      await load();
    }
  };

  /** Turning a switch on opens more, so it asks first. Off goes at once. */
  const flip = (key: SwitchKey, domainId: number | null, on: boolean, name: string) => {
    if (on) setAsk({ key, domainId, name });
    else void set(key, domainId, false, name);
  };

  return (
    <div class="card stack">
      <h2>Switches</h2>
      <p class="muted">
        Everything is off until you turn it on. Each change needs a sign-in in the last 15 minutes.
      </p>
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      {change.notes}
      {state === null ? (
        problem ? null : (
          <p class="muted">Loading…</p>
        )
      ) : (
        <>
          <Switch
            id="switch-oauth"
            label={SWITCH_TEXT.oauth.label}
            text={SWITCH_TEXT.oauth.text}
            on={state.oauth}
            disabled={change.busy}
            onChange={(on) => flip("oauth", null, on, SWITCH_TEXT.oauth.label)}
          >
            <PasteUrl label="Authorization server:" url={shortBase(me, me.primaryDomain)} />
          </Switch>
          {state.domains.map((d) => {
            const base = shortBase(me, d.hostname);
            return (
              <fieldset key={d.id} class="stack-sm switch-group">
                <legend>{d.hostname}</legend>
                {state.oauth ? (
                  <PasteUrl label="REST API for apps:" url={`${base}/api/v1`} />
                ) : (
                  <p class="small muted">Apps (OAuth) is off, so these switches do nothing now.</p>
                )}
                {DOMAIN_KEYS.map(({ key, field }) => (
                  <Switch
                    key={key}
                    id={`switch-${key}-${d.id}`}
                    label={SWITCH_TEXT[key].label}
                    text={SWITCH_TEXT[key].text}
                    on={d[field]}
                    disabled={change.busy}
                    onChange={(on) =>
                      flip(key, d.id, on, `${SWITCH_TEXT[key].label} on ${d.hostname}`)
                    }
                  >
                    {key === "mcp" ? (
                      <PasteUrl label="Paste into an AI tool:" url={`${base}/api/mcp`} />
                    ) : d.mcp ? (
                      <p class="small muted">The AI tools use the address of the endpoint above.</p>
                    ) : (
                      <p class="small muted">
                        It works when the AI tools endpoint of this domain is on.
                      </p>
                    )}
                  </Switch>
                ))}
              </fieldset>
            );
          })}
        </>
      )}
      <ConfirmDialog
        open={ask !== null}
        title={`Turn on ${ask?.name ?? ""}?`}
        confirmLabel="Turn on"
        onClose={() => setAsk(null)}
        onConfirm={() => {
          const a = ask;
          setAsk(null);
          if (a) void set(a.key, a.domainId, true, a.name);
        }}
      >
        <p>{ask ? SWITCH_TEXT[ask.key].text : ""}</p>
      </ConfirmDialog>
    </div>
  );
}
