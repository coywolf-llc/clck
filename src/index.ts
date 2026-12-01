import { handleRequest } from "./app";
import { runScheduled } from "./cron";
import type { AppEnv } from "./env";

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
  scheduled: (controller, env, ctx) => runScheduled(controller, env, ctx),
} satisfies ExportedHandler<AppEnv>;
