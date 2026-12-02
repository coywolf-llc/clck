import { useState } from "preact/hooks";
import {
  ADVISORY_URL,
  THREAT_LEARN_MORE,
  THREAT_TEXT,
  type ThreatType,
  threatName,
} from "../../../shared/safe-browsing";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import {
  CHECKS_RUN_TIME,
  type CheckBadge,
  type ChecksOn,
  flagStale,
  type HealthResult,
  healthBadge,
  pendingTooLong,
  type SafetyResult,
  safetyBadge,
} from "../links";
import { dateTime } from "../reports";

/**
 * The stored checks of a destination (docs/plan-phase-4.md, Task 10, Create.dc.html): the last
 * link health check and the Safe Browsing result, with their times, and "Check on the next
 * run". Nothing here asks a destination or Google: the form shows what the checks run stored,
 * and the button only queues the link (Q113). Each badge says its result in words.
 */

const TONE_CLASS: Record<CheckBadge["tone"], string> = {
  neutral: "badge",
  ok: "badge ok",
  warn: "badge warn",
  danger: "badge danger",
};

function Badge(props: { badge: CheckBadge }) {
  return <li class={TONE_CLASS[props.badge.tone]}>{props.badge.text}</li>;
}

/** Google's line and its links, as Google's rules for a Safe Browsing warning ask. */
export function GoogleAdvisory(props: { threat: ThreatType | null }) {
  return (
    <p class="small">
      <a href={ADVISORY_URL} target="_blank" rel="noopener noreferrer">
        Advisory provided by Google
      </a>
      {props.threat ? (
        <>
          {" · "}
          <a href={THREAT_LEARN_MORE[props.threat]} target="_blank" rel="noopener noreferrer">
            Learn more about {THREAT_TEXT[props.threat]}
          </a>
        </>
      ) : null}
    </p>
  );
}

/**
 * The red warning of a flagged link (Q116), for every member of the domain: what Google lists,
 * what visitors see, and Google's line. Never "unsafe" without "may be".
 */
export function FlaggedWarning(props: { safety: SafetyResult | undefined; keySet: boolean }) {
  if (props.safety?.status !== "flagged") return null;
  if (flagStale(props.safety)) return <StaleFlagNote safety={props.safety} keySet={props.keySet} />;
  const threat = threatName(props.safety.threat);
  return (
    <div class="note danger stack-sm">
      <p>
        <strong>This link may be unsafe.</strong> Google Safe Browsing lists a destination of it as
        suspected {threat ? THREAT_TEXT[threat] : "harmful"}.{" "}
        {props.keySet
          ? "Visitors see a warning page before the destination, and can continue. Google allows the warning only for a time after each check (its answer has a limit): after that, visitors see a page that only says that the link was not checked recently, until the next check."
          : "No Safe Browsing key is set now, so visitors are redirected as before."}
      </p>
      <p>
        Change the destination, or wait until Google no longer lists it and the next checks run (
        {CHECKS_RUN_TIME}) checks the link again. Safe Browsing can be wrong.
      </p>
      <GoogleAdvisory threat={threat} />
    </div>
  );
}

/**
 * The note of a flagged link once Google's answer is no longer valid (follow-up 1 of the Phase 4
 * review): the date of the last check, and that a new check is due. Google allows its warning
 * only while its answer is valid, so this note has no threat type, no "may be unsafe", and no
 * line or link of Google. It is not red: it states no risk.
 */
function StaleFlagNote(props: { safety: SafetyResult; keySet: boolean }) {
  const at = props.safety.checked_at;
  return (
    <div class="note warn stack-sm">
      <p>
        <strong>
          {at ? `Flagged at the last check on ${dateTime(at)}.` : "Flagged at the last check."}
        </strong>{" "}
        A new check is due.{" "}
        {props.keySet
          ? `The next checks run (${CHECKS_RUN_TIME}) checks the link again. Until then, visitors see a page that says that the link was not checked recently, and can continue.`
          : "No Safe Browsing key is set now, so the link is not checked again, and visitors are redirected as before."}
      </p>
    </div>
  );
}

/**
 * The note of a save that Safe Browsing refused (422 `unsafe_destination`): the message is at
 * the field, and this line has Google's links.
 */
export function SafetyRefusal(props: { threat: string | null }) {
  const threat = threatName(props.threat);
  return (
    <div class="note danger stack-sm">
      <p>
        <strong>Not saved.</strong> Google Safe Browsing lists a destination of this link as
        suspected {threat ? THREAT_TEXT[threat] : "harmful"}. A link to it cannot be saved, for any
        role. The error above names the field. If you think that Google is wrong, see its advisory.
      </p>
      <GoogleAdvisory threat={threat} />
    </div>
  );
}

/** The message of a refused save at its field, without Google's line (it is a link below). */
export function refusalText(message: string): string {
  return message.replace(/\s*Advisory provided by Google\.?$/, "");
}

/** The note of a link that an app made or moved (Q182), until a person saves it. */
export const APP_HOLD_TEXT = "Made by an app. Not checked until you save it.";

export interface DestinationCheckProps {
  /** The link that exists, or null for a new link. */
  link: {
    id: number;
    /** The saved destination, as this page shows it. "Check on the next run" sends it. */
    destination: string;
    health?: HealthResult;
    safety?: SafetyResult;
    /** An app made the link or changed its destination (Q182). */
    app_hold?: boolean;
  } | null;
  domainId: number;
  on: ChecksOn;
  /** An editor can queue the link. */
  canQueue: boolean;
  /** The destination in the form differs from the saved one: the results are for the old one. */
  changed?: boolean;
  /**
   * The server refused "Check on the next run" because the link has another destination now
   * (an app or another person changed it): the screen reads the link again.
   */
  onStale?: () => void;
}

/**
 * The checks of a destination under its field and in link analytics. A new link gets a line on
 * when it is checked. A link that exists gets its badges, their times, and "Check on the next
 * run", whose result is said in a status region that is always there.
 */
export function DestinationCheck(props: DestinationCheckProps) {
  const { link, on } = props;
  const [queued, setQueued] = useState<string>("");
  const [busy, setBusy] = useState(false);
  // "Check on the next run" ends the hold of an app's link (the server clears it).
  const [released, setReleased] = useState(false);
  if (!on.health && !on.safety) return null;

  if (!link) {
    const parts: string[] = [];
    if (on.safety) parts.push("Safe Browsing checks the destination when you save.");
    if (on.health) {
      parts.push(
        on.safety
          ? `Link health checks it in the next checks run (${CHECKS_RUN_TIME}).`
          : `Checked in the next checks run (${CHECKS_RUN_TIME}).`,
      );
    }
    return <p class="hint">{parts.join(" ")}</p>;
  }

  const badges: CheckBadge[] = [];
  const times: string[] = [];
  if (on.health) {
    badges.push(healthBadge(link.health));
    const at = link.health?.checked_at;
    if (at) times.push(`Link health checked ${dateTime(at)}.`);
  }
  if (on.safety) {
    badges.push(safetyBadge(link.safety));
    const s = link.safety;
    if (s?.status === "pending") {
      if (pendingTooLong(s)) {
        times.push(
          "Safe Browsing: waiting for more than 24 hours. Visitors see a page before the destination until it is checked.",
        );
      }
    } else {
      const at = s?.checked_at;
      if (at) times.push(`Safe Browsing checked ${dateTime(at)}.`);
    }
  }

  const queue = async () => {
    if (busy) return;
    setBusy(true);
    setQueued("");
    try {
      // The destination that this page shows: the server queues the link, and ends the hold of
      // an app's link, only while the link still has it.
      await apiFetch(`/domains/${props.domainId}/links/${link.id}/check`, {
        method: "POST",
        body: { destination: link.destination },
      });
      setQueued(`Queued for the next run (${CHECKS_RUN_TIME}).`);
      setReleased(true);
    } catch (error) {
      if (error instanceof ApiError && error.code === "destination_changed") {
        setQueued(
          "Not queued. The destination of this link changed after this page was loaded. The page now shows the link as it is. Read the destination, then click again.",
        );
        props.onStale?.();
      } else {
        setQueued(`Not queued. ${errorMessage(error)}`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack-sm destination-check">
      <ul class="tags" aria-label="Destination checks">
        {badges.map((b) => (
          <Badge key={b.text} badge={b} />
        ))}
      </ul>
      {times.length > 0 ? <p class="small muted">{times.join(" ")}</p> : null}
      {on.health && link.app_hold && !released ? (
        <p class="small">
          <strong>{APP_HOLD_TEXT}</strong> Link health sends no request to a destination that an app
          chose until a person saves the link or clicks "Check on the next run".
        </p>
      ) : null}
      {props.changed ? (
        <p class="small muted">
          These results are for the saved destination. A new destination is checked after you save.
        </p>
      ) : null}
      {props.canQueue ? (
        <div class="cluster-sm">
          <button
            type="button"
            class="button small"
            aria-disabled={busy ? "true" : undefined}
            onClick={queue}
          >
            Check on the next run
          </button>
        </div>
      ) : null}
      {/* Always in the page, so a screen reader reads the result when it changes. */}
      <p class="small" role="status">
        {queued}
      </p>
    </div>
  );
}
