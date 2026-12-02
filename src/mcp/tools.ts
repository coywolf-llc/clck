import type { ApiAnswer, ApiClient, ApiRequest, ToolCall } from "../../shared/mcp/api";
import { readConfig } from "../config";
import { createLinks } from "../links/create-many";
import { type Actor, changeLink, getLink, searchLinks, toView } from "../links/service";
import { templatesAndChannels } from "../links/templates";
import { errorResponse } from "../routes/admin-api/index";
import { createdAnswer } from "../routes/api-v1/index";
import { domainStatsAnswer, linkStatsAnswer } from "../routes/api-v1/stats";
import { requestSafety } from "../safety/service";
import { deliverAfterResponse } from "../webhooks/deliver";
import type { ToolContext } from "./http";

/**
 * The executor of the MCP tools in the Worker (docs/plan-phase-6.md, "Tools", Q168, Task 11).
 * The tools, their schemas, the argument check, the `update_link` body, the escape, and the
 * cuts are the core's (shared/mcp/tools.ts). This file only runs, for a call that passed the
 * core and the counted check of the token, the service of the REST route of the same tool,
 * with the same values, and gives its answer in the form of the REST route. No request is sent
 * to the REST API, and no request goes to another host.
 *
 * - The tool is picked by `call.tool`, the link ID comes from `call.args.id` (an integer of at
 *   least 1, checked by the core), and every other value from the request that the core built:
 *   so the limits of a list (50, and 20 with `q`) and the three fields of `update_link` hold
 *   here as they hold for the script.
 * - A write is the write of an app (`Actor.app`): a link that `create_link` makes has
 *   `created_by` of the grant's user and `app_hold` (Q175, Q182), so the checks run sends no
 *   request to its destination until a person saves it. `update_link` changes only the title,
 *   the note, and the tags, so it never moves a destination.
 * - No link password hash runs: neither tool takes `password`, and no hash function is given,
 *   so a password could never be hashed here.
 * - Safe Browsing (hash prefixes only), the write budget, and the webhook events are those of
 *   `POST /links` and `PATCH /links/{id}`.
 * - An error of a service is the REST answer of that error (`errorResponse()`): its status,
 *   its code, its message, and its field. The core turns it into a tool error.
 */

const ok = (body: unknown): ApiAnswer => ({ status: 200, body });

const noLink = (): ApiAnswer => ({
  status: 404,
  body: { error: { code: "not_found", message: "There is no such link on this domain." } },
});

/** The REST answer of an error that a service threw. */
async function errorAnswer(err: unknown): Promise<ApiAnswer> {
  const res = errorResponse(err);
  return { status: res.status, body: await res.json() };
}

/** Runs one tool call with the services, as its REST route does. */
async function run(t: ToolContext, call: ToolCall, request: ApiRequest): Promise<ApiAnswer> {
  const q = request.query ?? {};
  const id = Number(call.args.id);
  // A write of an app: the grant's user, the source `api`, and the hold (Q175, Q182).
  const actor: Actor = { userId: t.userId, source: "api", ua: t.ua, app: true };
  switch (call.tool) {
    case "list_links": {
      const page = await searchLinks(t.db, t.domain.id, {
        q: q.q,
        tag: q.tag,
        source: q.source,
        campaign: q.campaign,
        state: q.state,
        health: q.health,
        cursor: q.cursor,
        limit: q.limit ? Number(q.limit) : undefined,
      });
      return ok({
        links: page.links.map((l) => toView(l.link, l.tags, t.origin)),
        next_cursor: page.nextCursor,
      });
    }
    case "get_link": {
      const found = await getLink(t.db, t.domain.id, id);
      return found ? ok({ link: toView(found.link, found.tags, t.origin) }) : noLink();
    }
    case "get_link_stats": {
      const answer = await linkStatsAnswer(
        t.db,
        t.domain,
        id,
        { from: q.from, to: q.to },
        t.origin,
        t.now,
      );
      return answer ? ok(answer) : noLink();
    }
    case "get_domain_stats":
      return ok(await domainStatsAnswer(t.db, t.domain, { from: q.from, to: q.to }, t.now));
    case "list_utm_templates":
      return ok(await templatesAndChannels(t.db, t.domain.id));
    case "create_link": {
      const result = await createLinks(t.db, t.domain, { ...request.body }, actor, {
        config: readConfig(t.env),
        safety: requestSafety(t.env),
      });
      deliverAfterResponse(t.ctx, t.env, t.domain.id, result.outbox);
      const answer = createdAnswer(result, t.origin);
      return { status: answer.status, body: answer.body };
    }
    case "update_link": {
      // The body is the core's: only `title`, `note`, and `tags` (UPDATE_FIELDS).
      const changed = await changeLink(
        t.db,
        t.domain,
        id,
        { ...request.body },
        actor,
        undefined,
        requestSafety(t.env),
      );
      deliverAfterResponse(t.ctx, t.env, t.domain.id, changed.outbox);
      return ok({ link: toView(changed.link, changed.tags, t.origin) });
    }
    default:
      return { status: 404, body: { error: { code: "not_found", message: "Not found." } } };
  }
}

/** The API client of the core for one caller: the services of the Worker. */
export function toolClient(t: ToolContext): ApiClient {
  return {
    async request(request, _signal, call) {
      if (!call) return errorAnswer(new Error("A tool call has no name."));
      try {
        return await run(t, call, request);
      } catch (err) {
        return errorAnswer(err);
      }
    },
  };
}
