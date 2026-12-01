import { accountRoutes } from "./account";
import { authRoutes } from "./auth";
import { passwordRoutes } from "./auth-password";
import { createAdminApi } from "./index";
import { setupRoutes } from "./setup";

/** The admin API with all of its routes. */
export const adminApi = createAdminApi();
setupRoutes(adminApi);
authRoutes(adminApi);
passwordRoutes(adminApi);
accountRoutes(adminApi);
