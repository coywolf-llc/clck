import { useState } from "preact/hooks";
import {
  checkExpiresAt,
  checkMaxClicks,
  LINK_PASSWORD_DAY_MAX,
  LinkRuleError,
  MAX_CLICKS_LIMIT,
  PASSWORD_MAX,
  PASSWORD_MIN,
  passwordProblem,
} from "../../../shared/link-rules";
import { checkTargeting, type Targeting } from "../../../shared/targeting";
import { type ApiError, apiFetch, errorMessage } from "../api/client";
import { focusSoon } from "../focus";
import {
  browserTimeZone,
  type InactiveReason,
  type LinkItem,
  localInputValue,
  type PasswordLock,
  utcFromLocalInput,
} from "../links";
import { dateTime, dateTimeYear, formatNumber } from "../reports";
import { codeInputProps, type Problem } from "./forms";
import {
  draftFromTargeting,
  EMPTY_TARGETING,
  type TargetingDraft,
  TargetingEditor,
  targetingFieldId,
  targetingIds,
  targetingInput,
  targetingMessage,
} from "./targeting-editor";

/**
 * The "Redirect rules" card of the link form (Create.dc.html, docs/plan-phase-4.md, Task 6):
 * the status code, the query string, the expiry ("Never", "On a date", "After a number of
 * clicks"), the password, the preview page, path passthrough, and targeting. The values are
 * checked with shared/link-rules.ts and shared/targeting.ts, the checks of the server.
 */

/** "Expires": one choice, as in the mockup. A link from the API can have both (Q100). */
export type ExpiryMode = "never" | "date" | "clicks" | "both";

/** The password of the link after the save: none, the stored one, or a new one. */
export type PasswordMode = "none" | "keep" | "new";

export interface RulesDraft {
  status: number;
  queryMode: "pass" | "drop";
  expiry: ExpiryMode;
  /** The value of `<input type="datetime-local">`, in the time zone of the browser. */
  expiresAt: string;
  /** As typed. */
  maxClicks: string;
  password: PasswordMode;
  /** Only for `password: "new"`. Never filled from the server: no answer has the password. */
  newPassword: string;
  preview: boolean;
  pathPassthrough: boolean;
  targeting: TargetingDraft;
}

/** The rules of the stored link (an edit). A field that did not change is not sent. */
export interface RulesOriginal {
  expiresAt: string | null;
  maxClicks: number | null;
  countedClicks: number;
  hasPassword: boolean;
  preview: boolean;
  pathPassthrough: boolean;
  targeting: Targeting | null;
  inactiveReason: InactiveReason | null;
}

const STATUS_CHOICES: [number, string][] = [
  [301, "Permanent"],
  [302, "Temporary"],
  [307, "Temporary, keeps the request method"],
  [308, "Permanent, keeps the request method"],
];

const LIMIT_NOTE =
  "Small limits are approximate: requests at the same moment can pass the limit. Bots and link previews do not get the destination of a link with a click limit. When the click limit of the day or the write budget is reached, this link stops until 00:00 UTC.";

const FREE_PLAN_NOTE =
  "On the Workers Free plan, Cloudflare can refuse some password checks because of CPU time. A visitor then sees an error and can try again. We recommend the Workers Paid plan for links with a password.";

/** The rules of a new link. */
export function newRules(defaultStatus: number): RulesDraft {
  return {
    status: defaultStatus,
    queryMode: "pass",
    expiry: "never",
    expiresAt: "",
    maxClicks: "",
    password: "none",
    newPassword: "",
    preview: false,
    pathPassthrough: false,
    targeting: EMPTY_TARGETING,
  };
}

/**
 * The rules of a stored link, and what it had. An answer without the Phase 4 fields reads
 * as a link without rules.
 */
export function rulesFromLink(link: LinkItem): { draft: RulesDraft; original: RulesOriginal } {
  const expiresAt = link.expires_at || null;
  const maxClicks = typeof link.max_clicks === "number" ? link.max_clicks : null;
  const original: RulesOriginal = {
    expiresAt,
    maxClicks,
    countedClicks: link.counted_clicks ?? 0,
    hasPassword: link.has_password === true,
    preview: link.preview === true,
    pathPassthrough: link.path_passthrough === true,
    targeting: link.targeting ?? null,
    inactiveReason: link.inactive_reason ?? null,
  };
  const expiry: ExpiryMode =
    expiresAt && maxClicks !== null
      ? "both"
      : expiresAt
        ? "date"
        : maxClicks !== null
          ? "clicks"
          : "never";
  return {
    draft: {
      status: link.status_code,
      queryMode: link.query_mode,
      expiry,
      expiresAt: expiresAt ? localInputValue(expiresAt) : "",
      maxClicks: maxClicks === null ? "" : String(maxClicks),
      password: original.hasPassword ? "keep" : "none",
      newPassword: "",
      preview: original.preview,
      pathPassthrough: original.pathPassthrough,
      targeting: draftFromTargeting(original.targeting),
    },
    original,
  };
}

const dateOn = (d: RulesDraft) => d.expiry === "date" || d.expiry === "both";
const clicksOn = (d: RulesDraft) => d.expiry === "clicks" || d.expiry === "both";

/**
 * The rule fields of the request body, and the problems of the form, by field ID. A new link
 * sends a rule only when it is set. An edit sends a rule only when it changed, and `null`
 * for a rule that is removed. The status code and the query mode are always sent.
 */
export function rulesBody(
  draft: RulesDraft,
  original: RulesOriginal | null,
  now: number,
): { body: Record<string, unknown>; problems: Problem[] } {
  const body: Record<string, unknown> = {
    status_code: draft.status,
    query_mode: draft.queryMode,
  };
  const problems: Problem[] = [];

  if (dateOn(draft)) {
    const typed = draft.expiresAt.trim();
    const unchanged = original?.expiresAt && localInputValue(original.expiresAt) === typed;
    if (!unchanged) {
      const iso = typed === "" ? null : utcFromLocalInput(typed);
      if (typed === "") {
        problems.push({
          field: "expires-at",
          message: "Choose the date and time when the link expires.",
        });
      } else if (iso === null) {
        problems.push({
          field: "expires-at",
          message: "Type a date and a time, for example 2027-01-31 23:59.",
        });
      } else {
        try {
          checkExpiresAt(iso, now);
          // UTC with "Z": the server stores UTC milliseconds.
          body.expires_at = iso;
        } catch (e) {
          if (!(e instanceof LinkRuleError)) throw e;
          problems.push({ field: "expires-at", message: e.message });
        }
      }
    }
  } else if (original?.expiresAt) {
    body.expires_at = null;
  }

  if (clicksOn(draft)) {
    // "1,000" and "1 000" are 1000.
    const typed = draft.maxClicks.replace(/[\s,]/g, "");
    const limitText = `The click limit is a whole number from 1 to ${formatNumber(MAX_CLICKS_LIMIT)}.`;
    if (typed === "") {
      problems.push({ field: "max-clicks", message: "Type the click limit." });
    } else if (!/^\d{1,10}$/.test(typed)) {
      problems.push({ field: "max-clicks", message: limitText });
    } else {
      try {
        const n = checkMaxClicks(Number(typed));
        if (n !== original?.maxClicks) body.max_clicks = n;
      } catch (e) {
        if (!(e instanceof LinkRuleError)) throw e;
        problems.push({ field: "max-clicks", message: e.message });
      }
    }
  } else if (original && original.maxClicks !== null) {
    body.max_clicks = null;
  }

  if (draft.password === "new") {
    const problem = passwordProblem(draft.newPassword);
    if (problem) problems.push({ field: "link-password", message: `Link password: ${problem}` });
    else body.password = draft.newPassword;
  } else if (draft.password === "none" && original?.hasPassword) {
    body.password = null;
  }

  if (draft.preview !== (original?.preview ?? false)) body.preview = draft.preview;
  if (draft.pathPassthrough !== (original?.pathPassthrough ?? false)) {
    body.path_passthrough = draft.pathPassthrough;
  }

  const checked = checkTargeting(targetingInput(draft.targeting));
  if (!checked.ok) {
    problems.push({
      field: targetingFieldId(checked.field, draft.targeting),
      message: targetingMessage(checked.field, checked.message),
    });
  } else if (JSON.stringify(checked.targeting) !== JSON.stringify(original?.targeting ?? null)) {
    body.targeting = checked.targeting;
  }

  return { body, problems };
}

/**
 * The form field of an error answer that names the place of a rule (`field` of the answer),
 * with its message, or null when the error is not about a rule.
 */
export function rulesErrorProblem(error: ApiError, draft: RulesDraft): Problem | null {
  const f = error.field;
  if (!f) return null;
  if (f === "expires_at") {
    return { field: dateOn(draft) ? "expires-at" : null, message: error.message };
  }
  if (f === "max_clicks") {
    return { field: clicksOn(draft) ? "max-clicks" : null, message: error.message };
  }
  if (f === "password") {
    return {
      field: draft.password === "new" ? "link-password" : "rule-password",
      message: error.message,
    };
  }
  if (f === "targeting" || f.startsWith("targeting.")) {
    return {
      field: targetingFieldId(f, draft.targeting),
      message: targetingMessage(f, error.message),
    };
  }
  return null;
}

/** The IDs that `aria-describedby` names, without the empty ones. */
function described(...ids: (string | null | false | undefined)[]): string | undefined {
  const list = ids.filter(Boolean).join(" ");
  return list === "" ? undefined : list;
}

function ErrorText(props: { id: string; text: string | undefined }) {
  if (!props.text) return null;
  return (
    <p id={props.id} class="error-text">
      <span class="visually-hidden">Error: </span>
      {props.text}
    </p>
  );
}

export function RedirectRules(props: {
  draft: RulesDraft;
  onChange: (patch: Partial<RulesDraft>) => void;
  /** The stored rules of a link that is edited, or null for a new link. */
  original: RulesOriginal | null;
  /** Errors by field ID. */
  errors: Record<string, string>;
  /** The Free plan values: the note on the CPU time of a password check. */
  freePlan: boolean;
  /** Says a change of a list in the polite status region of the page. */
  announce: (text: string) => void;
  /** An edit of a link with a password: its lock, and "Unlock now". */
  lock?: LockProps | null;
}) {
  const { draft, onChange, original, errors } = props;
  const expiryModes: [ExpiryMode, string][] = [
    ["never", "Never"],
    ["date", "On a date"],
    ["clicks", "After a number of clicks"],
  ];
  if (draft.expiry === "both" || (original?.expiresAt && original.maxClicks !== null)) {
    expiryModes.push(["both", "On a date or after a number of clicks"]);
  }

  return (
    <div class="card stack">
      <h2 id="rules-title">Redirect rules</h2>
      <fieldset aria-describedby="status-hint">
        <legend>Status code</legend>
        <p id="status-hint" class="hint status-hint">
          Browsers keep a 301 or 308 redirect for up to 90 seconds. Use 302 for a link whose rules
          change often.
        </p>
        <div class="choice-grid">
          {STATUS_CHOICES.map(([code, name]) => (
            <label class="choice-card" key={code}>
              <input
                type="radio"
                name="status"
                checked={draft.status === code}
                onChange={() => onChange({ status: code })}
              />
              <span class="choice-card-text">
                <span class="choice-card-name">{code}</span>
                <span class="small">{name}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend>Query string</legend>
        <div class="choices">
          <label class="choice">
            <input
              type="radio"
              name="query"
              checked={draft.queryMode === "pass"}
              onChange={() => onChange({ queryMode: "pass" })}
            />
            Pass through, link UTMs win
          </label>
          <label class="choice">
            <input
              type="radio"
              name="query"
              checked={draft.queryMode === "drop"}
              onChange={() => onChange({ queryMode: "drop" })}
            />
            Drop
          </label>
        </div>
      </fieldset>

      <div class="stack-sm">
        <fieldset>
          <legend>Expires</legend>
          <div class="choices">
            {expiryModes.map(([mode, label]) => (
              <label class="choice" key={mode}>
                <input
                  type="radio"
                  name="expiry"
                  id={`expiry-${mode}`}
                  checked={draft.expiry === mode}
                  onChange={() => onChange({ expiry: mode })}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        {original?.inactiveReason === "expired" && original.expiresAt ? (
          <p class="note warn">
            This link expired on {dateTimeYear(original.expiresAt)}. Choose a later time, or choose
            Never, to make it work again.
          </p>
        ) : null}
        {dateOn(draft) ? (
          <ExpiryField
            value={draft.expiresAt}
            error={errors["expires-at"]}
            onInput={(v) => onChange({ expiresAt: v })}
          />
        ) : null}
        {clicksOn(draft) ? (
          <ClickLimitField
            value={draft.maxClicks}
            original={original}
            error={errors["max-clicks"]}
            onInput={(v) => onChange({ maxClicks: v })}
          />
        ) : null}
      </div>

      <div class="rule-toggles">
        <div class="stack-sm">
          <label class="choice">
            <input
              type="checkbox"
              id="rule-password"
              aria-describedby="rule-password-hint"
              checked={draft.password !== "none"}
              onChange={(e) => {
                const on = (e.currentTarget as HTMLInputElement).checked;
                if (!on) onChange({ password: "none", newPassword: "" });
                else if (original?.hasPassword) onChange({ password: "keep" });
                else {
                  onChange({ password: "new" });
                  focusSoon("link-password");
                }
              }}
            />
            Password
          </label>
          <span id="rule-password-hint" class="hint">
            Visitors type a password before the redirect.
          </span>
        </div>
        <div class="stack-sm">
          <label class="choice">
            <input
              type="checkbox"
              id="rule-preview"
              aria-describedby="rule-preview-hint"
              checked={draft.preview}
              onChange={(e) => onChange({ preview: (e.currentTarget as HTMLInputElement).checked })}
            />
            Preview page (~)
          </label>
          <span id="rule-preview-hint" class="hint">
            Visitors see the destination first, then select Continue. Any link shows this page when
            you add ~ to the end of its slug.
          </span>
        </div>
        <div class="stack-sm">
          <label class="choice">
            <input
              type="checkbox"
              id="rule-passthrough"
              aria-describedby="rule-passthrough-hint"
              checked={draft.pathPassthrough}
              onChange={(e) =>
                onChange({ pathPassthrough: (e.currentTarget as HTMLInputElement).checked })
              }
            />
            Path passthrough
          </label>
          <span id="rule-passthrough-hint" class="hint">
            The rest of the path goes to the end of the destination: /gh/clck/issues goes to the
            destination of /gh, then /clck/issues.
          </span>
        </div>
      </div>

      <PasswordPart
        draft={draft}
        onChange={onChange}
        original={original}
        error={errors["link-password"]}
        freePlan={props.freePlan}
        lock={props.lock ?? null}
      />

      <TargetingEditor
        value={draft.targeting}
        onChange={(targeting) => onChange({ targeting })}
        errors={errors}
        storedIds={targetingIds(original?.targeting)}
        announce={props.announce}
      />
    </div>
  );
}

/** "Expires on": a date and a time in the time zone of the browser, sent in UTC. */
function ExpiryField(props: {
  value: string;
  error: string | undefined;
  onInput: (value: string) => void;
}) {
  const zone = browserTimeZone();
  const iso = props.value.trim() === "" ? null : utcFromLocalInput(props.value);
  return (
    <div class="field">
      <label for="expires-at">Expires on</label>
      <span id="expires-at-hint" class="hint">
        The date and time in your time zone{zone ? ` (${zone})` : ""}. The link stops working at
        this time.
      </span>
      <input
        id="expires-at"
        class="input input-date"
        type="datetime-local"
        step={60}
        aria-describedby={described(
          "expires-at-hint",
          iso && "expires-at-utc",
          props.error && "expires-at-error",
        )}
        aria-invalid={props.error ? "true" : "false"}
        value={props.value}
        onInput={(e) => props.onInput((e.currentTarget as HTMLInputElement).value)}
      />
      {iso ? (
        <p id="expires-at-utc" class="hint">
          In UTC: {dateTimeYear(iso)}. CLCK saves the time in UTC.
        </p>
      ) : null}
      <ErrorText id="expires-at-error" text={props.error} />
    </div>
  );
}

/** "Click limit", with the count so far and the note on small limits (Q100). */
function ClickLimitField(props: {
  value: string;
  original: RulesOriginal | null;
  error: string | undefined;
  onInput: (value: string) => void;
}) {
  const o = props.original;
  const counted =
    o && o.maxClicks !== null
      ? `${formatNumber(o.countedClicks)} of ${formatNumber(o.maxClicks)} clicks are counted. ${
          o.inactiveReason === "limit_reached"
            ? "The limit is reached: raise it to make the link work again."
            : "A new limit keeps this count."
        }`
      : "The count starts at 0 when you save.";
  return (
    <div class="field">
      <label for="max-clicks">Click limit</label>
      <span id="max-clicks-hint" class="hint">
        A whole number from 1 to {formatNumber(MAX_CLICKS_LIMIT)}. Bot clicks and your own clicks
        while you are signed in do not count.
      </span>
      <input
        id="max-clicks"
        {...codeInputProps}
        class="input input-short"
        type="text"
        inputmode="numeric"
        maxLength={13}
        autocomplete="off"
        aria-describedby={described(
          "max-clicks-hint",
          "max-clicks-count",
          "max-clicks-note",
          props.error && "max-clicks-error",
        )}
        aria-invalid={props.error ? "true" : "false"}
        value={props.value}
        onInput={(e) => props.onInput((e.currentTarget as HTMLInputElement).value)}
      />
      <p id="max-clicks-count" class="hint">
        {counted}
      </p>
      <ErrorText id="max-clicks-error" text={props.error} />
      <p id="max-clicks-note" class="note small">
        {LIMIT_NOTE}
      </p>
    </div>
  );
}

/** The password of the link: a new one, "A password is set" with Change and Remove, or none. */
function PasswordPart(props: {
  draft: RulesDraft;
  onChange: (patch: Partial<RulesDraft>) => void;
  original: RulesOriginal | null;
  error: string | undefined;
  freePlan: boolean;
  lock: LockProps | null;
}) {
  const { draft, onChange, original } = props;
  const had = original?.hasPassword === true;
  if (draft.password === "none") {
    return had ? (
      <p class="note warn">
        The password is removed when you save. Anyone with the short link can then open it.
      </p>
    ) : null;
  }
  return (
    <div class="rule-detail stack-sm">
      {draft.password === "keep" ? (
        <>
          <p>A password is set. It is never shown.</p>
          <div class="cluster-sm">
            <button
              type="button"
              class="button small"
              onClick={() => {
                onChange({ password: "new", newPassword: "" });
                focusSoon("link-password");
              }}
            >
              Change password
            </button>
            <button
              type="button"
              class="button small danger"
              onClick={() => {
                onChange({ password: "none", newPassword: "" });
                focusSoon("rule-password");
              }}
            >
              Remove password
            </button>
          </div>
        </>
      ) : (
        <>
          <PasswordField
            value={draft.newPassword}
            error={props.error}
            onInput={(v) => onChange({ newPassword: v })}
          />
          {had ? (
            <div>
              <button
                type="button"
                class="button small"
                onClick={() => {
                  onChange({ password: "keep", newPassword: "" });
                  focusSoon("rule-password");
                }}
              >
                Keep the current password
              </button>
            </div>
          ) : null}
        </>
      )}
      {props.freePlan ? <p class="note warn small">{FREE_PLAN_NOTE}</p> : null}
      {props.lock ? <PasswordLockNote {...props.lock} canEdit /> : null}
    </div>
  );
}

/**
 * A new link password, with "Show". `autocomplete="new-password"`: a password manager may
 * offer to make one. The value is never filled from the server and never shown again after
 * the save.
 */
function PasswordField(props: {
  value: string;
  error: string | undefined;
  onInput: (value: string) => void;
}) {
  const [shown, setShown] = useState(false);
  const field = {
    id: "link-password",
    name: "link-password",
    class: "input password-input",
    autocomplete: "new-password",
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: false,
    maxLength: PASSWORD_MAX,
    "aria-describedby": described("link-password-hint", props.error && "link-password-error"),
    "aria-invalid": props.error ? "true" : "false",
    value: props.value,
    onInput: (e: Event) => props.onInput((e.currentTarget as HTMLInputElement).value),
  } as const;
  return (
    <div class="field">
      <label for="link-password">Link password</label>
      <span id="link-password-hint" class="hint">
        At least {PASSWORD_MIN} characters. Give it to your visitors yourself. It is never shown
        again after you save.
      </span>
      <div class="password-row">
        {/* The same input in both states: Preact changes its type, so the value and the
            caret stay. */}
        {shown ? <input type="text" {...field} /> : <input type="password" {...field} />}
        <button
          type="button"
          class="button"
          aria-pressed={shown ? "true" : "false"}
          aria-controls="link-password"
          onClick={() => setShown(!shown)}
        >
          Show<span class="visually-hidden"> password</span>
        </button>
      </div>
      <ErrorText id="link-password-error" text={props.error} />
    </div>
  );
}

export interface LockProps {
  domainId: number;
  linkId: number;
  lock: PasswordLock | null | undefined;
  onUnlocked: (lock: PasswordLock | null) => void;
}

/**
 * The lock of a link password (Q103): "locked until …" with "Unlock now" for editors, or the
 * wrong passwords in a row. Nothing for a link without wrong passwords.
 */
export function PasswordLockNote(props: LockProps & { canEdit: boolean }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const lock = props.lock;

  const unlock = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const res = await apiFetch<{ password_lock: PasswordLock | null }>(
        `/domains/${props.domainId}/links/${props.linkId}/unlock`,
        { method: "POST" },
      );
      props.onUnlocked(res.password_lock ?? null);
      setDone(true);
      focusSoon("lock-done");
    } catch (error) {
      setFailed(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (done && !lock?.locked_until) {
    return (
      <p id="lock-done" class="note ok" tabIndex={-1}>
        The password form is unlocked. Visitors can type the password again.
      </p>
    );
  }
  if (!lock) return null;
  if (lock.locked_until) {
    return (
      <div class="note warn stack-sm">
        {lock.daily_limit ? (
          <p>
            <strong>The password form is locked</strong> until {dateTime(lock.locked_until)}, after{" "}
            {formatNumber(LINK_PASSWORD_DAY_MAX)} tries since 00:00 UTC that were not the right
            password. Visitors who typed the right password in the last 24 hours can still open the
            link.
          </p>
        ) : (
          <p>
            <strong>The password form is locked</strong> until {dateTime(lock.locked_until)}, after{" "}
            {formatNumber(lock.fails)} wrong passwords in a row. Visitors who typed the right
            password in the last 24 hours can still open the link.
          </p>
        )}
        {props.canEdit ? (
          <div>
            <button
              type="button"
              class="button small"
              aria-disabled={busy ? "true" : undefined}
              onClick={unlock}
            >
              Unlock now
            </button>
          </div>
        ) : (
          <p>An editor of the domain can unlock it.</p>
        )}
        {failed ? (
          <p class="error-text" role="alert">
            {failed}
          </p>
        ) : null}
      </div>
    );
  }
  if (lock.fails > 0) {
    return (
      <p class="hint">
        {formatNumber(lock.fails)} wrong {lock.fails === 1 ? "password" : "passwords"} in a row.
        After 5, the password form locks for 15 minutes.
      </p>
    );
  }
  return null;
}
