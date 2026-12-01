import { accountRoutes } from "./account";
import { authRoutes } from "./auth";
import { passwordRoutes } from "./auth-password";
import { recoveryRoutes } from "./auth-recovery";
import { cloudflareRoutes } from "./cloudflare";
import { createAdminApi } from "./index";
import { manageRoutes } from "./manage";
import { setupRoutes } from "./setup";

/** The admin API with all of its routes. */
export const adminApi = createAdminApi();
setupRoutes(adminApi);
authRoutes(adminApi);
passwordRoutes(adminApi);
recoveryRoutes(adminApi);
accountRoutes(adminApi);
manageRoutes(adminApi);
cloudflareRoutes(adminApi);
