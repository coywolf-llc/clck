/**
 * The navigation rule of the service worker of the admin (`/admin/sw.js`, scope `/admin/`).
 * admin/vite.config.ts gives this function to Workbox, and test/node/pwa-navigation.test.ts
 * tests it.
 *
 * The service worker answers a navigation that this function accepts with the network, and
 * only when the network fails (no connection) with the admin shell of its precache. So the
 * page always comes from the deployed Worker, with the Worker's headers. After a rollback to
 * an older version, the older shell loads with its own files.
 *
 * Every other request goes to the network without the service worker: the admin API, the
 * files of the build (the precache answers its own files only), and these navigations:
 *   - `/admin/api/*`, `/admin/assets/*`, `/admin/workers/*`, `/admin/sw.js`, and
 *     `/admin/manifest.webmanifest`: never the shell.
 *   - `/admin/oauth/authorize`: the approval screen of an app. It always comes from the
 *     network, so an older build never draws it.
 * The scope is `/admin/`, so a short link (`/<slug>`) and `/login` never reach the service
 * worker.
 *
 * Workbox writes the source of this function into sw.js. So it uses only its arguments and
 * literals: no import and no name from outside the function.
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
    /^\/admin\/(?!(?:api|assets|workers|oauth\/authorize)(?:\/|$)|(?:sw\.js|manifest\.webmanifest)$)/.test(
      url.pathname,
    )
  );
}
