// Questions and answers on the terminal. Hidden input for secrets and tokens.
// Tests pass their own `io` object with the same methods instead.

import { createInterface } from "node:readline";

export function createIo({
  input = process.stdin,
  output = process.stdout,
  errors = process.stderr,
} = {}) {
  let rl = null;
  let closed = false;
  let muted = false;
  const queue = [];
  const waiters = [];

  function ensure() {
    if (rl) return;
    rl = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    // While muted, the typed characters are not echoed (hidden input).
    const write = rl._writeToOutput?.bind(rl);
    if (write) {
      rl._writeToOutput = (s) => {
        if (!muted) write(s);
      };
    }
    rl.on("line", (line) => {
      const w = waiters.shift();
      if (w) w(line);
      else queue.push(line);
    });
    rl.on("close", () => {
      closed = true;
      while (waiters.length) waiters.shift()(null);
    });
  }

  async function line(prompt, hidden = false) {
    ensure();
    output.write(prompt);
    muted = hidden;
    const value = queue.length
      ? queue.shift()
      : closed
        ? null
        : await new Promise((resolve) => waiters.push(resolve));
    muted = false;
    if (hidden) output.write("\n");
    return value;
  }

  return {
    interactive: Boolean(input.isTTY),
    print: (text = "") => output.write(`${text}\n`),
    warn: (text) => errors.write(`${text}\n`),
    /** Returns the answer, or `fallback` for an empty answer. Null at end of input. */
    async ask(question, fallback = "") {
      const answer = await line(`${question} `);
      if (answer === null) return null;
      return answer.trim() || fallback;
    },
    async askHidden(question) {
      const answer = await line(`${question} `, true);
      return answer === null ? null : answer.trim();
    },
    async confirm(question, defaultYes = false) {
      const answer = await line(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `);
      if (answer === null) return false;
      const a = answer.trim().toLowerCase();
      if (!a) return defaultYes;
      return a === "y" || a === "yes";
    },
    /** The owner types `expected` to confirm. */
    async typed(expected) {
      const answer = await line(`To confirm, type ${expected}: `);
      return answer !== null && answer.trim() === expected;
    },
    close() {
      rl?.close();
    },
  };
}
