import type { ApiClient } from "../../shared/mcp/api";
import type { ToolContext } from "./http";

/**
 * The executor of the MCP tools in the Worker (docs/plan-phase-6.md, "Tools", Task 11). Task 10
 * builds the transport only: every tool answers that it is not built yet.
 */
export function toolClient(_context: ToolContext): ApiClient {
  return {
    async request() {
      return {
        status: 501,
        body: {
          error: { code: "not_built", message: "The tools of this endpoint are not built yet." },
        },
      };
    },
  };
}
