/**
 * The service worker of the installed app (`/admin/sw.js`, scope `/admin/`, docs/spec.md
 * section 12, "Install the admin as an app"). vite-plugin-pwa builds it into one file
 * (`strategies: "injectManifest"`, admin/vite.config.ts) and puts the list of the build files
 * in place of `self.__WB_MANIFEST`. scripts/check-build.mjs checks the output.
 *
 * The order of the routes is the rule: Workbox answers a request with the first route that
 * matches it. So the navigation routes come before the precache route, and the precache never
 * answers a navigation.
 */
import { clientsClaim } from "workbox-core";
import { enable as enableNavigationPreload } from "workbox-navigation-preload";
import {
  cleanupOutdatedCaches,
  type PrecacheEntry,
  PrecacheFallbackPlugin,
  precacheAndRoute,
} from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { NetworkOnly } from "workbox-strategies";
import { isShellNavigation, SHELL_URL } from "./navigation";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
};

// A new service worker waits until the page asks for it: "Update" (UpdatePrompt.tsx). This is
// the only call of skipWaiting().
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();
});

// The first service worker takes the open tabs at once, so the app works offline after the
// first visit. A later one takes them only after "Update", or when no tab uses the old one.
clientsClaim();

// The network request of a navigation starts while the service worker starts.
enableNavigationPreload();

// A screen of the admin: the network, and the kept shell only when the network fails (no
// connection). So the page and its headers come from the deployed Worker, and after a
// rollback the older shell loads with its own files.
registerRoute(
  isShellNavigation,
  new NetworkOnly({ plugins: [new PrecacheFallbackPlugin({ fallbackURL: SHELL_URL })] }),
);

// Every other navigation of the scope (the approval screen of an app, the share screen, the
// API, a file): the network only, never the kept shell. A route of Workbox matches `GET` only,
// so the form `POST` of a share (`/admin/share`) always goes to the network without a route.
registerRoute(
  ({ request, sameOrigin }) => sameOrigin && request.mode === "navigate",
  new NetworkOnly(),
);

// The files of the build, from the cache. Only the exact address of a file matches: no
// `/admin/` for index.html (the update check of UpdatePrompt.tsx reads `/admin/` from the
// network) and no address without `.html`.
precacheAndRoute(self.__WB_MANIFEST, { directoryIndex: "", cleanURLs: false });

// The precache of an older Workbox version.
cleanupOutdatedCaches();
