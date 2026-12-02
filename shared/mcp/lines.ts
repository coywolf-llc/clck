/**
 * Newline-delimited JSON-RPC, the framing of the stdio transport (docs/plan-phase-5.md,
 * section 3, Q145). One message on each line, UTF-8. A line of more than 1 MB is not read:
 * its bytes are dropped up to the next newline, and the sender gets one parse error.
 *
 * No runtime API: chunks are bytes, so the same reader works on any byte stream.
 */

import { isObject } from "./check.ts";
import { type Message, parseErrorMessage, parseMessage } from "./protocol.ts";
import { escapeJsonText, preEncoded } from "./text.ts";
import { redact } from "./tools.ts";

/** The longest line that is read, in bytes, without its newline. */
export const MAX_LINE_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

/** What the reader gives for each line: a parsed message, or the error to send. */
export type LineEvent = { ok: true; value: unknown } | { ok: false; error: Message };

export interface LineReader {
  push(chunk: Uint8Array): void;
  /** The end of the stream: a last line without a newline is read too. */
  end(): void;
}

export function createLineReader(
  onLine: (event: LineEvent) => void,
  maxBytes = MAX_LINE_BYTES,
): LineReader {
  let parts: Uint8Array[] = [];
  let size = 0;
  /** True while the bytes of a line that was too long are dropped. */
  let dropping = false;

  function emit(bytes: Uint8Array): void {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      onLine({ ok: false, error: parseErrorMessage("Parse error: the message is not UTF-8.") });
      return;
    }
    // A line with only spaces is not a message. It gets no answer.
    if (text.trim() === "") return;
    const parsed = parseMessage(text);
    onLine(parsed.ok ? { ok: true, value: parsed.value } : { ok: false, error: parsed.error });
  }

  function take(bytes: Uint8Array): void {
    if (dropping) return;
    if (size + bytes.length > maxBytes) {
      parts = [];
      size = 0;
      dropping = true;
      onLine({
        ok: false,
        error: parseErrorMessage("Parse error: the message is longer than 1 MB."),
      });
      return;
    }
    parts.push(bytes);
    size += bytes.length;
  }

  function finishLine(): void {
    if (!dropping) {
      const line = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        line.set(p, at);
        at += p.length;
      }
      emit(line);
    }
    parts = [];
    size = 0;
    dropping = false;
  }

  return {
    push(chunk) {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(NEWLINE, start);
        if (nl === -1) {
          if (start < chunk.length) take(chunk.subarray(start));
          return;
        }
        take(chunk.subarray(start, nl));
        finishLine();
        start = nl + 1;
      }
    },
    end() {
      if (size > 0 || dropping) finishLine();
    },
  };
}

/**
 * One line to write: the message as JSON, with no newline in it, without the secrets, and
 * with every control, bidirectional, invisible, and line-separator character as a `\u` escape
 * (Q146). The newline is added by the transport.
 */
export function encodeMessage(message: Message, secrets: readonly string[] = []): string {
  const spliced = toolResultLine(message, secrets);
  if (spliced !== null) return redact(spliced, secrets);
  return escapeJsonText(redact(JSON.stringify(message), secrets));
}

/**
 * The line of a tool result whose structured content `shapeProjected` made, or null for any
 * other message. The result's JSON and its text block are the texts that the shape made one
 * time (escaped, without the secrets of the tool host, and measured): they are put in as they
 * are. Only the rest of the message (the ID, `resultType`, `_meta`) is stringified and escaped
 * here. `encodeMessage` takes the secrets out of the whole line again after.
 *
 * The text block holds no character that the escape changes: `json` has none, and its string
 * form only adds quotes and backslashes. The fields of `result` keep their values; only their
 * order differs (`content` and `structuredContent` come last).
 */
function toolResultLine(message: Message, secrets: readonly string[]): string | null {
  const result = message.result;
  if (!isObject(result)) return null;
  const pre = preEncoded(result.structuredContent);
  if (!pre) return null;
  const content = result.content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block = content[0];
  if (!isObject(block) || Object.keys(block).length !== 2) return null;
  if (block.type !== "text" || block.text !== pre.json) return null;
  const { result: _result, ...envelope } = message;
  const { content: _content, structuredContent: _structured, ...rest } = result;
  const head = escapeJsonText(redact(JSON.stringify(envelope), secrets));
  const others = escapeJsonText(redact(JSON.stringify(rest), secrets));
  const fields = `"content":[{"type":"text","text":${pre.text}}],"structuredContent":${pre.json}`;
  const body = others === "{}" ? `{${fields}}` : `${others.slice(0, -1)},${fields}}`;
  return head === "{}" ? `{"result":${body}}` : `${head.slice(0, -1)},"result":${body}}`;
}
