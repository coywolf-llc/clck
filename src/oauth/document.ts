import { type OutboundRuntime, outboundRuntime, sendOutbound } from "../outbound/fetch";
import {
  CLIENT_ID_URL_TEXT,
  type ClientDocument,
  type ClientIdUrlProblem,
  checkClientDocument,
  clientIdUrlProblem,
  DOCUMENT_TEXT,
  type DocumentProblem,
  MAX_DOCUMENT_BYTES,
} from "./clients";

/**
 * The read of a document app's Client ID Metadata Document (docs/plan-phase-6.md, Q155). The
 * one place that sends the kind `client_document`. Only the owner's routes call it, with a
 * fresh session, for a URL that the owner typed: never an authorization request, a visitor, or
 * the daily job, and the document is never read again by itself.
 *
 * - The URL passes `clientIdUrlProblem()` first: `https`, the default port, a public DNS name
 *   (never an IP address, a local name, or a hostname of this install), a path, no dot segment,
 *   no query, no fragment, no user info. Else nothing is sent.
 * - `sendOutbound()`: `GET`, the fixed headers of the kind, no cookie, no `Authorization`,
 *   `redirect: "manual"` (a redirect is an error and is not followed, as the draft says), a
 *   time limit of 5 seconds, and at most 5 KB of body.
 * - The answer must be `200`. Its body passes `checkClientDocument()`.
 * - The hash is the SHA-256 of the bytes as they were read: the owner allows exactly this copy.
 *
 * A failure is a fixed code. No body, no `Location`, and no error message of the other host is
 * kept or shown.
 */

/** The time limit of the read. */
export const DOCUMENT_TIMEOUT_MS = 5_000;

export type DocumentRead =
  | { ok: true; document: ClientDocument; hash: string }
  | { ok: false; code: "url"; problem: ClientIdUrlProblem; message: string }
  | { ok: false; code: "document"; problem: DocumentProblem; message: string }
  | {
      ok: false;
      code: "unreachable";
      reason: "timeout" | "network" | "limit" | "too_large" | "blocked" | "redirect" | "status";
      message: string;
    };

const UNREACHABLE: Record<Extract<DocumentRead, { code: "unreachable" }>["reason"], string> = {
  timeout: "The app's address did not answer in 5 seconds.",
  network: "The app's address could not be reached.",
  limit: "This request cannot reach another host now. Try again.",
  too_large: `The document has more than ${MAX_DOCUMENT_BYTES / 1024} KB.`,
  blocked: "The address cannot be read.",
  redirect:
    "The app's address answered with a redirect. A document is read only at its own address.",
  status: "The app's address did not answer with the document (HTTP 200).",
};

/** The SHA-256 (hex) of the bytes of a document. */
export async function documentHash(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads and checks the document at `url`. `installHosts` are the hostnames of this install. */
export async function readClientDocument(
  url: string,
  installHosts: readonly string[],
  runtime: OutboundRuntime = outboundRuntime,
): Promise<DocumentRead> {
  const problem = clientIdUrlProblem(url, installHosts);
  if (problem !== null) {
    return { ok: false, code: "url", problem, message: CLIENT_ID_URL_TEXT[problem] };
  }
  const answer = await sendOutbound(
    {
      kind: "client_document",
      url,
      timeoutMs: DOCUMENT_TIMEOUT_MS,
      maxBodyBytes: MAX_DOCUMENT_BYTES,
    },
    runtime,
  );
  if (!answer.ok) {
    return {
      ok: false,
      code: "unreachable",
      reason: answer.code,
      message: UNREACHABLE[answer.code],
    };
  }
  if (answer.status >= 300 && answer.status <= 399) {
    return { ok: false, code: "unreachable", reason: "redirect", message: UNREACHABLE.redirect };
  }
  if (answer.status !== 200 || answer.body === null) {
    return { ok: false, code: "unreachable", reason: "status", message: UNREACHABLE.status };
  }
  const checked = checkClientDocument(answer.body, url);
  if (!checked.ok) {
    return {
      ok: false,
      code: "document",
      problem: checked.problem,
      message: DOCUMENT_TEXT[checked.problem],
    };
  }
  return { ok: true, document: checked.document, hash: await documentHash(answer.body) };
}
