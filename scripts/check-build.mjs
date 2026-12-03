// Runs after `vite build`. The build must write only dist/admin/ and the `_headers` file, so
// that no static file at the root of dist/ can take the place of a slug. (`_headers` is a
// configuration file of Cloudflare's static assets, never served as a file.)
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ASSET_HEADERS, ASSET_HEADERS_FILE } from "./lib/asset-headers.mjs";

/**
 * The problems of a build in `dist` (a URL of the folder, with a slash at its end). An empty
 * list means that the build is good.
 */
export function buildProblems(dist) {
  if (!existsSync(dist)) return ["dist/ is missing."];
  const top = readdirSync(dist);
  const extra = top.filter((name) => name !== "admin" && name !== ASSET_HEADERS_FILE);
  if (extra.length > 0) {
    return [`dist/ must hold only admin/ and ${ASSET_HEADERS_FILE}. Found: ${extra.join(", ")}`];
  }
  if (!existsSync(new URL("admin/index.html", dist))) {
    return ["dist/admin/index.html is missing."];
  }
  const problems = [];

  // The headers of the hashed files (scripts/lib/asset-headers.mjs): exactly the one
  // rule for /admin/assets/*. Another rule could give the admin shell, a worker file, or a
  // redirect a header that our code did not choose.
  const headersFile = new URL(ASSET_HEADERS_FILE, dist);
  if (!existsSync(headersFile)) {
    problems.push(`dist/${ASSET_HEADERS_FILE} is missing.`);
  } else if (readFileSync(headersFile, "utf8") !== ASSET_HEADERS) {
    problems.push(
      `dist/${ASSET_HEADERS_FILE} must be exactly the text of scripts/lib/asset-headers.mjs.`,
    );
  }

  // The YOURLS import runs in a module Web Worker. The admin CSP allows workers from the same
  // origin only (`worker-src 'self'`). So the worker must be a file, never a worker made from
  // a blob: or data: URL (an inline worker of Vite is one).
  //
  // A worker takes its CSP from the response of its own file. Files of /admin/assets/ are
  // served without the Worker (`run_worker_first` in wrangler.jsonc), so they get no header
  // from our code. The worker file is in /admin/workers/, which the Worker serves with
  // `Content-Security-Policy: default-src 'none'` (src/routes/admin-shell.ts).
  const assets = new URL("admin/assets/", dist);
  const workersDir = new URL("admin/workers/", dist);

  const adminTop = readdirSync(new URL("admin/", dist)).sort();
  if (adminTop.join(",") !== "assets,index.html,workers") {
    problems.push(
      `dist/admin/ must hold assets/, index.html, and workers/. Found: ${adminTop.join(", ")}`,
    );
  }
  const workers = existsSync(workersDir) ? readdirSync(workersDir) : [];
  if (workers.length !== 1 || !WORKER_NAME.test(workers[0] ?? "")) {
    problems.push(
      `dist/admin/workers/ must hold one import-worker-*.js and nothing else. Found: ${workers.join(", ") || "nothing"}.`,
    );
  }
  const scripts = readdirSync(assets).filter((name) => name.endsWith(".js"));
  // A worker file in assets/ would be served with no CSP.
  for (const name of readdirSync(assets)) {
    if (/worker/i.test(name))
      problems.push(`dist/admin/assets/${name}: a worker file outside workers/.`);
  }

  let constructed = 0;
  for (const name of scripts) {
    const code = readFileSync(new URL(name, assets), "utf8");
    for (const m of code.matchAll(/new\s+(?:Shared)?Worker\s*\(([^)]*\))/g)) {
      constructed += 1;
      const arg = m[1] ?? "";
      const file =
        /^new URL\(\s*[`'"]\/admin\/workers\/(import-worker-[A-Za-z0-9_-]+\.js)[`'"]/.exec(arg);
      if (!file || file[1] !== workers[0]) {
        problems.push(
          `${name}: a worker that is not the file of /admin/workers/: ${m[0].slice(0, 120)}`,
        );
      }
    }
    if (/data:(?:application|text)\/javascript/.test(code)) {
      problems.push(`${name}: a script as a data: URL`);
    }
    if (/new\s+(?:Shared)?Worker\s*\(\s*(?:URL\.createObjectURL|[`'"](?:blob|data):)/.test(code)) {
      problems.push(`${name}: a worker from a blob: or data: URL`);
    }
  }
  if (constructed === 0) problems.push("No `new Worker(new URL(…))` was found in the admin build.");

  // The worker file runs with `default-src 'none'`: it can load nothing and send nothing. So
  // it must be one file that needs none of that, or the import would fail in the browser.
  for (const name of workers.filter((n) => WORKER_NAME.test(n))) {
    for (const problem of workerCodeProblems(readFileSync(new URL(name, workersDir), "utf8"))) {
      problems.push(`dist/admin/workers/${name}: ${problem}`);
    }
  }
  return problems;
}

const WORKER_NAME = /^import-worker-[A-Za-z0-9_-]+\.js$/;

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const problems = buildProblems(new URL("../dist/", import.meta.url));
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
}

/** What a worker file must not use under `default-src 'none'`. */
function workerCodeProblems(code) {
  const banned = [
    [
      /\bimport\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+|[\w$]+)\s*(?:,\s*\{[^}]*\})?\s*from\s*["'`]/,
      "a static import (another file)",
    ],
    [/\bimport\s*["'`]\.{0,2}\//, "a static import (another file)"],
    [/\bimport\s*\(/, "a dynamic import"],
    [/\bimportScripts\s*\(/, "importScripts()"],
    [/\bfetch\s*\(/, "fetch()"],
    [/\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/, "a network API"],
    [/\bnew\s+(?:Shared)?Worker\b/, "a nested worker"],
    [/\beval\s*\(|\bnew\s+Function\b/, "eval or new Function"],
    [/\bWebAssembly\b/, "WebAssembly"],
  ];
  return banned.filter(([pattern]) => pattern.test(code)).map(([, what]) => `uses ${what}`);
}
