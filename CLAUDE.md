@AGENTS.md
@docs/spec.md

## Working in this repo

- Before you start, run `git pull` to get the latest version.
- `docs/spec.md` is the source of truth for what to build. If code and spec disagree, ask before you change either.
- `docs/design/*.dc.html` are design references, not code. Match their layout and content. Build the real UI with the stack in the spec.
- Build one phase at a time. Do not start the next phase without approval.
- Never deploy, set secrets, or change a Cloudflare account unless the user asks. For that, use the `deploy-to-cloudflare` skill.
- Run `npm test` and `npm run typecheck` before each commit.
