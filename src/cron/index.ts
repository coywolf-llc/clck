import type { AppEnv } from "../env";

/**
 * The daily Cron Trigger. Phase 1 has no jobs. The handler exists because a
 * trigger without a `scheduled` handler fails every day.
 */
export async function runScheduled(
  _controller: ScheduledController,
  _env: AppEnv,
  _ctx: ExecutionContext,
): Promise<void> {}
