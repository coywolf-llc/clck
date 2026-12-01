# Prompt: plan and build CLCK

Paste this into Claude Code in the root of the `clck` repository. Start in plan mode.

---

You are building CLCK, a self-hosted URL shortener for Cloudflare Workers. It is open source. Each person installs it in their own Cloudflare account.

## Read first

1. Run `git pull`.
2. Read `CLAUDE.md`, `AGENTS.md`, `docs/spec.md`, and `docs/setup.md` in full.
3. Read every file in `docs/design/`. They are mockups of the admin screens.
4. Read `.claude/skills/deploy-to-cloudflare/SKILL.md`. Do not run it.

`docs/spec.md` is the source of truth. `AGENTS.md` has rules that apply to all code. Privacy rules are not optional: never store, log, or send an IP address.

## Task 1: Plan (stop after this)

Write `docs/plan.md`. It must contain:

1. The directory and file layout for the whole project.
2. The full D1 schema for Phase 1 as SQL, with indexes.
3. The route table for Phase 1, in the order of section 5 of the spec.
4. The Phase 1 work, split into tasks that each end in one commit. For each task: files, what it does, and the tests it adds.
5. The packages you will use, with the reason for each.
6. Risks and open questions. Include anything in the spec that is unclear, contradicts itself, or does not fit the Workers Free plan limits.

Then stop. Show me the plan. Do not write application code until I approve it.

## Task 2: Build Phase 1 (after I approve the plan)

- Work on a branch named `phase-1`.
- Do the tasks in the order of the plan. Make one commit for each task.
- Write tests with each task, not at the end. Use Vitest with `@cloudflare/vitest-pool-workers` and a local D1 database.
- Run `npm run typecheck` and `npm test` before each commit. Do not commit if either fails.
- Use `wrangler dev` with the local D1 database for manual checks. Use `localhost` hostnames mapped to test domains for the multi-domain tests.
- Do not deploy. Do not run `wrangler login`, `wrangler secret`, `wrangler d1 create`, or any command with `--remote`.
- If you find a problem in the spec, stop and ask. Do not decide on your own.
- Keep `docs/setup.md`, `README.md`, and the `deploy-to-cloudflare` skill correct. Update them in the same commit when a change affects them.

## Phase 1 is done when

- Every item in "Phase 1" of `docs/spec.md` works in `wrangler dev`.
- The tests listed in section 17 of the spec that apply to Phase 1 exist and pass.
- `npm run deploy` would work on a clean Cloudflare account. Check this by reading the scripts and config, not by running it.
- You give me a short report: what was built, what was not, test results, and the open questions for Phase 2.

Then stop. I will review it and start Phase 2 in a new session with the same steps.
