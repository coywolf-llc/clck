// Runs wrangler with the owner's token in the child's environment. Secret values go to
// wrangler through stdin, never as an argument, so they do not show in a process list.

import { spawn as nodeSpawn } from "node:child_process";

const isWindows = process.platform === "win32";

/** Runs a command. Output is captured unless `inherit` is set. */
export function run(command, args, { spawn = nodeSpawn, env, input, inherit = false, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      shell: isWindows,
    });
    let stdout = "";
    let stderr = "";
    // True when stdin failed: the child exited (or closed stdin) before it read the input.
    let inputLost = false;
    child.on("error", reject);
    if (!inherit) {
      child.stdout?.on("data", (d) => {
        stdout += d;
      });
      child.stderr?.on("data", (d) => {
        stderr += d;
      });
      // A child that exits early closes the pipe, and the write fails (EPIPE). Without a
      // handler, that error would end this process with a stack trace instead of the
      // child's exit code and message, which still come with "close".
      child.stdin?.on("error", () => {
        inputLost = true;
      });
      child.stdin?.end(input ?? "");
    }
    child.on("close", (code) => {
      // Input that did not reach the child (a secret value) is a failure, whatever its code.
      const lost = inputLost && Boolean(input);
      resolve({ code: lost && !code ? 1 : (code ?? 1), stdout, stderr });
    });
  });
}

export function runWrangler(args, options = {}) {
  return run("npx", ["wrangler", ...args], options);
}

/** The env for a child process: the token and account for wrangler. */
export function childEnv(base, { token, accountId }) {
  const env = { ...base, CLOUDFLARE_API_TOKEN: token };
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  return env;
}

/**
 * True when wrangler's output says that this Worker does not exist: Cloudflare's code
 * 10007 (script not found) for a request to this script. A message that only contains
 * "not found" (a missing program, a missing file, another script) does not count.
 */
export function isScriptNotFound(output, worker) {
  if (typeof worker !== "string" || worker === "") return false;
  const code = /\bcode:\s*10007\b/.test(output) || /\bscript_not_found\b/.test(output);
  return code && output.includes(`/workers/scripts/${worker}/`);
}

/**
 * Secret names of the Worker (`options.worker`). An empty list only when Cloudflare says
 * that this Worker does not exist yet. Every other failure is an error: a caller must
 * never read "no secrets" from a failed command and then make new ones.
 */
export async function secretNames(options = {}) {
  const { worker, ...runOptions } = options;
  const res = await runWrangler(["secret", "list", "--format", "json"], runOptions);
  const text = res.stdout;
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (res.code === 0 && start !== -1 && end > start) {
    return JSON.parse(text.slice(start, end + 1)).map((s) => s.name);
  }
  if (res.code !== 0 && isScriptNotFound(`${res.stdout}\n${res.stderr}`, worker)) return [];
  throw new Error(`wrangler secret list failed:\n${res.stderr || res.stdout}`.trim());
}

/** Sets a secret. The value goes through stdin and is never printed. */
export async function putSecret(name, value, options) {
  const res = await runWrangler(["secret", "put", name], { ...options, input: value });
  if (res.code !== 0) {
    throw new Error(`wrangler secret put ${name} failed:\n${res.stderr || res.stdout}`.trim());
  }
}

export async function deleteSecret(name, options) {
  // wrangler answers its own "Are you sure?" with yes when stdin is not a terminal. The
  // tools ask the owner first.
  const res = await runWrangler(["secret", "delete", name], options);
  if (res.code !== 0) {
    throw new Error(`wrangler secret delete ${name} failed:\n${res.stderr || res.stdout}`.trim());
  }
}
