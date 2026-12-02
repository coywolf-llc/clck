import { deleteOldSalts } from "../db/salts";
import type { Job, StepCode } from "./job";

/**
 * Salts (docs/plan-phase-2.md, Task 4, step 2, Q46). The first click of a day makes that
 * day's salt and deletes older salts (src/clicks/salt.ts). The job deletes every salt of a
 * day before today too, for a day with no clicks. So hashes of two days cannot be joined.
 */
export async function deleteSalts(job: Job): Promise<StepCode> {
  await job.batch([deleteOldSalts(job.db, job.today)]);
  return "ok";
}
