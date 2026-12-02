// Runs after `vite build`. The build must write only dist/admin/, so that no
// static file at the root of dist/ can take the place of a slug.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dist = new URL("../dist/", import.meta.url);
const top = readdirSync(dist);
const extra = top.filter((name) => name !== "admin");
if (extra.length > 0) {
  console.error(`dist/ must hold only admin/. Found: ${extra.join(", ")}`);
  process.exit(1);
}
if (!existsSync(new URL("admin/index.html", dist))) {
  console.error("dist/admin/index.html is missing.");
  process.exit(1);
}

// The YOURLS import runs in a module Web Worker. The admin CSP allows workers from the same
// origin only (`worker-src 'self'`). So the worker must be a file of /admin/assets/, never a
// worker made from a blob: or data: URL (an inline worker of Vite is one).
const assets = new URL("admin/assets/", dist);
const scripts = readdirSync(assets).filter((name) => name.endsWith(".js"));
const workers = scripts.filter((name) => /^import-worker-[A-Za-z0-9_-]+\.js$/.test(name));
if (workers.length !== 1) {
  console.error(`dist/admin/assets/ must hold one import-worker-*.js. Found: ${workers.length}.`);
  process.exit(1);
}
const problems = [];
let constructed = 0;
for (const name of scripts) {
  const code = readFileSync(new URL(name, assets), "utf8");
  for (const m of code.matchAll(/new\s+(?:Shared)?Worker\s*\(([^)]*\))/g)) {
    constructed += 1;
    const arg = m[1] ?? "";
    if (!/^new URL\(\s*[`'"]\/admin\/assets\/import-worker-[A-Za-z0-9_-]+\.js[`'"]/.test(arg)) {
      problems.push(
        `${name}: a worker that is not a file of /admin/assets/: ${m[0].slice(0, 120)}`,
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
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
