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
    child.on("error", reject);
    if (!inherit) {
      child.stdout?.on("data", (d) => {
        stdout += d;
      });
      child.stderr?.on("data", (d) => {
        stderr += d;
      });
      child.stdin?.end(input ?? "");
    }
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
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

/** Secret names of the Worker. An empty list when the Worker does not exist yet. */
export async function secretNames(options) {
  const res = await runWrangler(["secret", "list", "--format", "json"], options);
  const text = res.stdout;
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (res.code === 0 && start !== -1 && end > start) {
    return JSON.parse(text.slice(start, end + 1)).map((s) => s.name);
  }
  if (/not found|does not exist|10007/i.test(`${res.stdout}\n${res.stderr}`)) return [];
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
