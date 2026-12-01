import { authRoutes } from "./auth";
import { createAdminApi } from "./index";
import { setupRoutes } from "./setup";

/** The admin API with all of its routes. */
export const adminApi = createAdminApi();
setupRoutes(adminApi);
authRoutes(adminApi);
