// The `_headers` file of the build (dist/_headers). Cloudflare reads it from the assets
// directory at deploy time and adds these headers to the static files that it serves
// without the Worker. It is a configuration file: Cloudflare does not serve it as a file.
//
// Only /admin/assets/* is served without the Worker (`run_worker_first` in wrangler.jsonc).
// The admin shell (index.html) and the files of /admin/workers/ come from the Worker with
// their own headers (src/routes/admin-shell.ts): no rule here may match them.
//
// The rule adds `X-Content-Type-Options: nosniff`, which the HTML of the Worker already has.
//
// No long `Cache-Control` here, though Vite puts a hash of the content in every file name of
// this folder. Cloudflare answers every request that matches the `!/admin/assets/*` pattern
// from the assets and never runs the Worker, also for a file that is not there: it sends a
// `404` itself, and it adds the headers of this rule to that `404` (seen with `wrangler dev`;
// Cloudflare's routing diagram and the billing page say the same about negative patterns).
// While a deploy goes live, a browser can get the new shell and then a `404` for one of its
// new files from the old version. With `immutable` it would keep that `404` for a year and
// show a blank admin until a hard reload. Cloudflare's default
// (`max-age=0, must-revalidate` with an ETag) costs one small `304` per file and visit, and
// never keeps a `404`.
//
// admin/vite.config.ts writes the file, and scripts/check-build.mjs checks that the build
// has exactly this text.
export const ASSET_HEADERS_FILE = "_headers";

export const ASSET_HEADERS = `/admin/assets/*
  X-Content-Type-Options: nosniff
`;
