/** The kept admin shell: the address of index.html in the precache of the service worker. */
export const SHELL_URL = "/admin/index.html";

/**
 * The navigation rule of the service worker of the admin (`/admin/sw.js`, scope `/admin/`).
 * admin/src/pwa/sw.ts uses it, and test/node/pwa-navigation.test.ts tests it.
 *
 * The service worker answers a navigation that this function accepts with the network, and
 * only when the network fails (no connection) with the admin shell of its precache. So the
 * page always comes from the deployed Worker, with the Worker's headers. After a rollback to
 * an older version, the older shell loads with its own files.
 *
 * The precache answers only the exact address of a file of the build. Every other request
 * goes to the network: the admin API, and these navigations, which never get the kept shell:
 *   - `/admin/api/*`, `/admin/assets/*`, `/admin/workers/*`, `/admin/sw.js`, and
 *     `/admin/manifest.webmanifest`: never the shell.
 *   - `/admin/oauth/authorize`: the approval screen of an app. It always comes from the
 *     network, so an older build never draws it.
 *   - `/admin/share`: the share target ("Share to CLCK"). Its answer says whether the browser
 *     itself started the share (src/routes/admin-shell.ts), so it must come from the network,
 *     and a link cannot be made offline anyway.
 * The scope is `/admin/`, so a short link (`/<slug>`) and `/login` never reach the service
 * worker.
 */
export function isShellNavigation({
  request,
  url,
  sameOrigin,
}: {
  request: Request;
  url: URL;
  sameOrigin: boolean;
}): boolean {
  return (
    sameOrigin &&
    request.mode === "navigate" &&
    /^\/admin\/(?!(?:api|assets|workers|oauth\/authorize|share)(?:\/|$)|(?:sw\.js|manifest\.webmanifest)$)/.test(
      url.pathname,
    )
  );
}
