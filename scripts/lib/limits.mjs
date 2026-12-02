// The daily limits in wrangler.jsonc (D1_WRITE_BUDGET, MAX_CLICKS_PER_DAY,
// STORAGE_GUARD_MB): the values of each Workers plan, what the Worker makes of them, and
// the warnings of `npm run deploy` and `npm run cf -- vars set`.
//
// The rules are in src/budget.ts and src/config.ts. This file repeats five numbers,
// because the commands run as plain JavaScript. A test compares them with the Worker's
// (test/node/config.test.ts).

/** Rows kept for the admin and the APIs (src/budget.ts, `ADMIN_RESERVE_ROWS`). */
export const ADMIN_RESERVE_ROWS = 5000;

/** Rows that one recorded click can cost over its life (src/budget.ts, `ROWS_PER_CLICK`). */
export const ROWS_PER_CLICK = 11;

/**
 * The share of visitor password checks: 1 row in this many of the budget after the reserve
 * (src/budget.ts, `ATTEMPT_SHARE_DIVISOR`). The click limit of a day leaves it free.
 */
export const ATTEMPT_SHARE_DIVISOR = 40;

/**
 * The daily limits for each Workers plan (docs/setup.md, "Plan limits"). On the Free plan,
 * the D1 limits are for the whole account, and at a limit every redirect fails, so the app
 * stops its own writes before that. On the Paid plan, `0` means no limit.
 */
export const PLAN_VARS = {
  free: { D1_WRITE_BUDGET: "90000", MAX_CLICKS_PER_DAY: "7500", STORAGE_GUARD_MB: "400" },
  paid: { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0", STORAGE_GUARD_MB: "8000" },
};

export const PLAN_NAMES = { free: "Workers Free plan", paid: "Workers Paid plan" };

/**
 * The number that the Worker reads from a limit var (src/config.ts, `numberVar`): a whole
 * number from 0 to 1,000,000,000, or the Free plan default when the var is missing or not
 * valid.
 */
export function limitValue(vars, name) {
  const value = vars?.[name];
  let n = null;
  if (typeof value === "number" && Number.isSafeInteger(value)) n = value;
  else if (typeof value === "string" && /^\d{1,10}$/.test(value.trim())) n = Number(value.trim());
  return n !== null && n >= 0 && n <= 1_000_000_000 ? n : Number(PLAN_VARS.free[name]);
}

/**
 * `free` or `paid` when the three limit vars have the values of that plan, else `custom`.
 * A missing var has its Free plan default, as in src/config.ts.
 */
export function planOf(vars = {}) {
  for (const [plan, values] of Object.entries(PLAN_VARS)) {
    const same = Object.entries(values).every(
      ([name, value]) => String(vars?.[name] ?? PLAN_VARS.free[name]).trim() === value,
    );
    if (same) return plan;
  }
  return "custom";
}

/** The commands that set the limits of `plan`. */
export function planCommands(plan) {
  return [
    ...Object.entries(PLAN_VARS[plan]).map(
      ([name, value]) => `npm run cf -- vars set ${name} ${value} --no-deploy`,
    ),
    "npm run deploy",
  ];
}

/**
 * The clicks that the Worker records in one day (src/budget.ts, `effectiveMaxClicks` and
 * `clicksOff`). `limit` is 0 when there is no limit. `off` is true when the budget has no
 * room for one click, so no click is recorded.
 */
export function clickLimit(vars) {
  const budget = limitValue(vars, "D1_WRITE_BUDGET");
  const maxClicks = limitValue(vars, "MAX_CLICKS_PER_DAY");
  if (budget === 0) return { budget, maxClicks, limit: maxClicks, off: false };
  const share = Math.max(0, Math.floor((budget - ADMIN_RESERVE_ROWS) / ATTEMPT_SHARE_DIVISOR));
  const fit = Math.max(0, Math.floor((budget - ADMIN_RESERVE_ROWS - share) / ROWS_PER_CLICK));
  const limit = maxClicks === 0 ? fit : Math.min(maxClicks, fit);
  return { budget, maxClicks, limit, off: fit < 1 };
}

/** Warnings about limits that do not fit together. They do not stop a deploy. */
export function limitWarnings(vars) {
  const { budget, maxClicks, limit, off } = clickLimit(vars);
  if (budget === 0) return [];
  const least = ADMIN_RESERVE_ROWS + ROWS_PER_CLICK;
  if (off) {
    return [
      `vars.D1_WRITE_BUDGET (${budget}) leaves no room for clicks: ${ADMIN_RESERVE_ROWS} rows are kept for the admin and the APIs, and one click needs up to ${ROWS_PER_CLICK}. The Worker records no click. Redirects still work. Set D1_WRITE_BUDGET to ${least} or more, or to 0 for no limit (Workers Paid plan only).`,
    ];
  }
  if (maxClicks === 0 || maxClicks > limit) {
    const asked = maxClicks === 0 ? "0 (no limit)" : String(maxClicks);
    return [
      `vars.D1_WRITE_BUDGET (${budget}) pays for ${limit} clicks a day: one click needs up to ${ROWS_PER_CLICK} rows (the click, its rollup, and its delete), after ${ADMIN_RESERVE_ROWS} rows for the admin and the APIs and 1/${ATTEMPT_SHARE_DIVISOR} of the rest for link password checks. vars.MAX_CLICKS_PER_DAY is ${asked}, so the Worker records at most ${limit} clicks a day. To record more, raise D1_WRITE_BUDGET to ${ADMIN_RESERVE_ROWS} + about ${((ROWS_PER_CLICK * ATTEMPT_SHARE_DIVISOR) / (ATTEMPT_SHARE_DIVISOR - 1)).toFixed(1)} rows for each click.`,
    ];
  }
  return [];
}

/** One line with the limits that the next deploy uses, and the plan that they fit. */
export function limitsLine(vars) {
  const plan = planOf(vars);
  const values = Object.keys(PLAN_VARS.free)
    .map((name) => `${name}=${limitValue(vars, name)}`)
    .join(", ");
  if (plan === "paid") {
    return `Daily limits: ${values}. These are the values for the Workers Paid plan: no daily limit. Never use them on the Workers Free plan.`;
  }
  const what =
    plan === "free"
      ? "These are the limits for the Workers Free plan"
      : "These are your own limits";
  return `Daily limits: ${values}. ${what}. If this account is on the Workers Paid plan and you want no daily limit, see "Plan limits" in docs/setup.md.`;
}
