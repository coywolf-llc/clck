/** `/_health` answers on every host, before the host check, with no database read. */
export function health(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : "ok", {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
