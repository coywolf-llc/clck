// Runs at the start of `npm run deploy`. Stops with a clear message when
// wrangler.jsonc still has a placeholder value that would make the deploy fail.
import { readFileSync } from "node:fs";
import { parseJsonc } from "./jsonc.mjs";

export function checkConfig(config) {
  const problems = [];
  const db = config.d1_databases?.find((d) => d.binding === "DB");
  if (!db) {
    problems.push("wrangler.jsonc has no D1 database with the binding DB.");
  } else if (!db.database_id || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(db.database_id)) {
    problems.push(
      "d1_databases[0].database_id is still the placeholder. Run `npx wrangler d1 create clck` and copy the database_id into wrangler.jsonc. See docs/setup.md, steps 3 and 4.",
    );
  }
  if (config.observability?.enabled !== false) {
    problems.push("observability.enabled must be false. Request logs can contain IP addresses.");
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const problems = checkConfig(config);
  if (problems.length > 0) {
    console.error("The deploy stopped. Fix wrangler.jsonc first:\n");
    for (const p of problems) console.error(`- ${p}`);
    process.exit(1);
  }
}
