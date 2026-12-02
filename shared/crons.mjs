// The two Cron Triggers of the app (docs/plan-phase-4.md, Q99). `wrangler.jsonc` has both
// expressions. The `scheduled` handler (src/cron/index.ts) compares the expression of a run
// with these texts exactly, and `npm run deploy` (scripts/check-config.mjs) stops when
// `wrangler.jsonc` does not have both.
//
// This file is plain JavaScript, so the Worker and the Node scripts load the same values.
// `crons.d.mts` has its types.

/** The main run (the daily job of Phase 2 and Phase 3): rollup, pruning, webhooks. */
export const MAIN_CRON = "17 6 * * *";

/**
 * The checks run: the requests to other hosts (link health, Safe Browsing, Fathom), 30
 * minutes after the main run, in an invocation of its own.
 */
export const CHECKS_CRON = "47 6 * * *";

/** Both expressions, in the order of `wrangler.jsonc`. */
export const CRONS = Object.freeze([MAIN_CRON, CHECKS_CRON]);
