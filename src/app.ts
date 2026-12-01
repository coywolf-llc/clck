import type { AppEnv } from "./env";
import { health } from "./routes/health";

/**
 * The request router. Checks run in the order of spec section 5.
 * Later tasks add the host check, the admin, the APIs, the root, and redirects.
 */
export async function handleRequest(
  request: Request,
  _env: AppEnv,
  _ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  // 1. Health check: every host, no database read.
  if (url.pathname === "/_health" && (request.method === "GET" || request.method === "HEAD")) {
    return health(request);
  }

  return new Response("Not found", { status: 404 });
}
