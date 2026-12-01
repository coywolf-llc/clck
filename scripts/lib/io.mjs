// Questions and answers on the terminal. Hidden input for secrets and tokens.
// Tests pass their own `io` object with the same methods instead.

import { createInterface as nodeCreateInterface } from "node:readline";

export const NO_HIDDEN_INPUT =
  "This terminal cannot hide what you type, so the value is not read here. Pipe it through stdin instead, for example: npm run cf -- secrets set <NAME> --confirm <NAME> < file-with-the-value";

export function createIo({
  input = process.stdin,
  output = process.stdout,
  errors = process.stderr,
  createInterface = nodeCreateInterface,
} = {}) {
  let rl = null;
  let closed = false;
  let muted = false;
  // True when typed characters can be shown: the input and the output are a terminal.
  const terminal = Boolean(input.isTTY && output.isTTY);
  // True only when the echo can be turned off. It fails closed: see `line`.
  let canMute = false;
  const queue = [];
  const waiters = [];

  function ensure() {
    if (rl) return;
    rl = createInterface({ input, output, terminal });
    // While muted, the typed characters are not echoed (hidden input). readline has no
    // public way to do this, so it uses a private hook. If a later Node version drops
    // the hook, hidden input is refused on a terminal: a secret is never echoed.
    if (typeof rl._writeToOutput === "function") {
      const write = rl._writeToOutput.bind(rl);
      rl._writeToOutput = (s) => {
        if (!muted) write(s);
      };
      canMute = true;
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
    // Without a terminal (piped stdin), nothing is echoed, so reading is safe.
    if (hidden && terminal && !canMute) throw new Error(NO_HIDDEN_INPUT);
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
      // An empty name can never be confirmed.
      if (typeof expected !== "string" || expected.trim() === "") return false;
      const answer = await line(`To confirm, type ${expected}: `);
      return answer !== null && answer.trim() === expected;
    },
    close() {
      rl?.close();
    },
  };
}
