import { accountRoutes } from "./account";
import { authRoutes } from "./auth";
import { inviteRoutes } from "./auth-invite";
import { passwordRoutes } from "./auth-password";
import { recoveryRoutes } from "./auth-recovery";
import { bioRoutes } from "./bio";
import { cloudflareRoutes } from "./cloudflare";
import { fathomRoutes } from "./fathom";
import { importRoutes } from "./import";
import { createAdminApi } from "./index";
import { manageRoutes } from "./manage";
import { oauthRoutes } from "./oauth";
import { reportRoutes } from "./reports";
import { setupRoutes } from "./setup";
import { templateRoutes } from "./templates";
import { updateRoutes } from "./update";
import { userRoutes } from "./users";
import { webhookRoutes } from "./webhooks";

/** The admin API with all of its routes. */
export const adminApi = createAdminApi();
setupRoutes(adminApi);
authRoutes(adminApi);
passwordRoutes(adminApi);
recoveryRoutes(adminApi);
inviteRoutes(adminApi);
accountRoutes(adminApi);
manageRoutes(adminApi);
// After manageRoutes(): its middleware checks the session and the domain of every
// /domains/:domainId route, the report routes too.
reportRoutes(adminApi);
cloudflareRoutes(adminApi);
// The Fathom site and event lists of the owner (Q121).
fathomRoutes(adminApi);
userRoutes(adminApi);
// After manageRoutes(): the import routes are under /domains/:domainId.
importRoutes(adminApi);
// After manageRoutes(): UTM templates and channels are under /domains/:domainId.
templateRoutes(adminApi);
// After manageRoutes(): webhooks are under /domains/:domainId (owner only).
webhookRoutes(adminApi);
// After manageRoutes(): the link-in-bio page is under /domains/:domainId (Q124).
bioRoutes(adminApi);
// Phase 6: the app registry and the switches (owner only), under /oauth.
oauthRoutes(adminApi);
// The switch of the update check (owner only).
updateRoutes(adminApi);
