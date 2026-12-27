# ting-router agent guide

## Tech stack

- **Runtime**: Node.js 24 LTS (`>= 24.12.0`), ESM (`"type": "module"`), built-in `node:sqlite`, native TypeScript execution for `server/` and `tests/`.
- **Web console**: Next.js 16 App Router (`assetPrefix: "."`, no build-time `basePath`), React 19, TypeScript, Tailwind CSS 4.
- **Server & networking**: Custom `node:http` boundary (`server/main.ts`), `undici`, `socks`, `eventsource-parser`, `oauth4webapi`.
- **Storage**: Two SQLite databases (`ting.db` for control plane, `history.db` on worker threads for usage/details/logs) plus a separate AES-256-GCM key file (`provider.key` / `TING_KEY_FILE`).
- **Testing & QA**: `node:test`, ESLint (`--max-warnings 0`), `tsc --noEmit`, `playwright-core`, `openssl`, plus `openai` and `@anthropic-ai/sdk` devDependencies.

## Development principles

- **Language & repository hygiene**: Use English for repository code, identifiers, comments, docs, tests, commit messages, and agent prompts. User chat and local unversioned planning notes may be in Chinese. Keep `.env`, `data/`, planning notes, briefs, logs, and credentials out of Git and release inputs.
- **Clean-room design**: Study 9router and CLIProxyAPI for observable behavior and protocol compatibility only. Design layout, filenames, types, functions, tests, and UI assets independently; do not copy and rename their code (except protocol-mandated fields and framework conventions). Credit both projects in `README.md`; never vendor or depend on them.
- **Git & operational safety**: Keep concurrent writers in separate worktrees. Commit only reviewed changes when authorized; never push, merge, deploy, or restart a live service without explicit approval.
- **Runtime prefix & single-build contract**: Public URL and mount prefix are runtime state (never Next.js `basePath`). Verify root and prefixed mounts with the same build. Keep every console page exactly one path segment below the mount root.
- **UI design system & visual QA**: Follow [DESIGN.md](DESIGN.md) — **Atlassian Design System (ADS)** 8px `rem`-native spacing scale (`space.0`–`space.1000`) and responsive main-content grid (`1296px` wide / `864px` narrow) paired with the **Style A (Crisp Light) + Style C (Developer Dark)** dual-theme tokens locked in `shared/design-tokens.ts` and `app/globals.css`. Self-host `Inter Variable` and `JetBrains Mono Variable` (`@fontsource-variable/*`, CSS-relative under `assetPrefix: "."`), use `lucide-react` icons (`aria-hidden="true"`), keep theme init read-only with a nonce (`ThemeToggle` writes `localStorage["ting-theme"]` only on click), and follow shared IA patterns (`PageHeader`, modal `Dialog` create flows, `Badge`, `SegmentedNav`, `EmptyState`, `CopyButton`, `console*` tokens on always-dark blocks). Never mix competing design systems, use raw palette or off-scale classes, or add inline styles. For every new or modified frontend page, activate `.agents/skills/frontend-design/SKILL.md` and run `visual-check.ts` Light + Dark screenshot inspection across desktop and mobile before handoff.
- **Security & egress boundaries**: Default to `127.0.0.1:9175`; preserve admin-password and API-key separation, the atomic first setup (published initial password, mandatory replacement, no token), browser `Origin` checks, and `/setup` recovery. Route **all** outbound provider and vendor traffic through `server/egress.ts` (honor the SOCKS5/HTTPS proxy with no direct fallback, never follow redirects, never disable TLS verification). Keep credentials out of logs, API responses, and fixtures.
- **Protocol, Combo & Context Modifier invariants**: Preserve OpenAI (`/v1/chat/completions`, `/v1/responses`) and Anthropic (`/v1/messages`) wire behavior and refuse unsupported features explicitly instead of dropping them silently. Combos try candidates strictly in order and must never switch models after valid output begins. Pin Context Modifier revisions per `(key_id, combo_id, downstream_id)` from raw downstream requests; keep session identity distinct from request IDs and upstream account state.
- **OAuth authorization flow priority**:
  1. Prefer **Device Code / copy-code** flows whenever a vendor supports them (for example, `codex`, `github-copilot`, `xai`).
  2. Otherwise use the vendor's official `localhost` / `127.0.0.1` redirect URI and let the admin paste the full callback URL into the authorization dialog; parse it locally without fetching it, then exchange and encrypt tokens server-side (optional local loopback listeners bind `127.0.0.1` on demand only when explicitly chosen).
  3. **Avoid `<public URL>/oauth-callback` (`BasePath` callbacks)** for vendor sign-in so runtime `PublicUrl` / `BasePath` changes and remote HTTPS reverse proxies never break OAuth (keep `CALLBACK_PATH` only for legacy/test adapters). Preserve the unlicensed subscription risk notice on unofficial routes; Google AI Ultra is the only one that does not show it.
- **Storage, accounting & truthfulness**: Use indexed `STRICT` columns for core queries and validated JSON for extensible fields; never edit released migrations; preserve backup/restore compatibility. For local deployment, read `.env` at the repo root and keep mutable state under `./data` (outside release directories). Detail logging is opt-in (off by default). Report missing usage, costs, quotas, and unverified capabilities as unknown or unavailable, never as zero or supported.

## Verification

- Start with a focused failing regression test for behavior changes.
- Run `npm run check` on Node 24 before handoff (lint, typecheck, unit/integration tests, tool check, production build, and runtime tests) using temporary directories, loopback fixtures, and synthetic credentials.
- Exercise changed operator commands in isolation before recommending them. Automated tests parse and execute documented snippets in `README.md` and `docs/deployment.md`, so re-run the relevant tests after doc edits.
- Report what actually ran and what was skipped.

## Documentation index

- [docs/architecture.md](docs/architecture.md) — module ownership, scope boundaries, SQLite schema rules, CI, and doc-coupled tests
- [DESIGN.md](DESIGN.md) — ADS layout/spacing foundation, Style A/C dual-theme tokens, typography, IA patterns, and prohibitions
- [.agents/skills/frontend-design/SKILL.md](.agents/skills/frontend-design/SKILL.md) — reusable frontend design & Playwright screenshot QA workflow
- [docs/providers.md](docs/providers.md) — API providers, protocol compatibility, egress proxy, credential guard, and limits
- [docs/combos.md](docs/combos.md) — ordered fallback Combos, account-bound input refusal, Context Modifier revisions, and session recognition
- [docs/accounts.md](docs/accounts.md) — OAuth vendor adapters, authorization flows, transport guarantees, and Quota Tracker
- [docs/usage.md](docs/usage.md) — usage/attempt accounting, pricing versions, opt-in detail logs, console log, and history storage
- [docs/deployment.md](docs/deployment.md) — systemd installation, upgrades, rollbacks, history volume, and tested runbook blocks
- [README.md](README.md) — human-facing overview, features, `sop.sh` operation, reverse-proxy setup, SDK examples, and backup/restore
