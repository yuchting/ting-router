# ting-router agent guide

- Use English for repository code, identifiers, comments, docs, tests, commit messages, and development-agent prompts. User chat and local planning notes may be in Chinese. Keep `DEV_TODO.md`, briefs, logs, credentials, and runtime data out of Git.
- Keep concurrent writers in separate worktrees. Commit only reviewed changes when authorized; do not push, merge, deploy, or restart a live service without approval.
- Study 9router and CLIProxyAPI for behavior and protocol compatibility only. Design the implementation, names, tests, and assets independently; do not copy and rename their code. Credit both projects in the README.

## Project invariants

- Next.js App Router, TypeScript, Tailwind CSS, Node.js 24 LTS (24.12+), and SQLite. Use indexed columns for core queries and validated JSON for extensible fields. Preserve migrations and backup/restore compatibility.
- Public URL and mount prefix are runtime settings. Verify root and prefixed deployments with the same build. Default to `127.0.0.1:9175`; operators may opt into LAN binds or terminate TLS at their proxy. Preserve password and API-key authentication, one-time bootstrap, and browser-origin checks. Keep outbound TLS and proxy rules separate from inbound HTTP policy.
- Preserve OpenAI and Anthropic wire behavior. Combo candidates run in order and must not switch after output is sent. Pin Context Modifier revisions per downstream session; keep session identity distinct from request IDs and upstream account state.
- Keep credentials out of logs, API responses, and test fixtures. Detail logging is opt-in. Report missing usage, costs, quotas, and unverified provider capabilities as unknown, not zero or supported.

- For local deployment, read `.env` at the repository root and keep databases, releases, backups, logs, PID files, and locks under `./data` by default. Exclude `.env` and `data/` from Git and release inputs. Keep mutable state outside individual release directories.

## Verification

- Start with a focused failing regression for a behavior change. Run `npm run check` on Node 24 before handoff; it includes lint, type checks, unit/integration tests, a production build, and runtime tests. Use temporary data, local fixtures, and synthetic credentials. Report what actually ran and what was skipped.
- See [README.md](README.md) for local operation and [docs/deployment.md](docs/deployment.md) for deployment, backup, and rollback. Exercise changed operator commands in isolation before recommending them.
