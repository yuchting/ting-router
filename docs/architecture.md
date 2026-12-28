# Architecture

This document describes the internal architecture, module ownership, storage conventions, and test structure of `ting-router`. For operator setup and day-to-day usage, see [README.md](../README.md) and the topic guides under `docs/`.

## Runtime and scope boundaries

- **Execution model**: Single-process Node.js 24 LTS (`>= 24.12.0`) `node:http` server (`server/main.ts`) wrapping a Next.js 16 App Router console (`app/`, `components/`), backed by local SQLite (`node:sqlite`). It is designed for one persistent local disk per instance, not Edge runtimes, ephemeral serverless filesystems, or multi-replica shared SQLite.
- **Combo scope**: Combos are ordered fallback (`Fallback — try in order`) with an optional per-Combo **Prefer matching protocol** switch (default off; stable partition preferring matching-protocol candidates in configured order). Nested Combos, round-robin/load balancing, Smart/Fusion routing, and vision or audio conversion adapters are out of scope. Native fields supported by same-protocol providers pass through unchanged.
- **Context Modifier scope**: The profile CRUD, immutable revision history, per-session binding, rule interface, audit hooks, and single-pass execution chain are implemented. This release ships no built-in compression strategies; RTK, Caveman, Ponytail, and REA are not ported.
- **System scope**: The console covers Settings, Pricing, and Console Log. SSO, global routing strategies, proxy pools, CLI tool managers, media providers, skills, and multi-tenant billing are out of scope.

## Directory and module ownership

| Area | Files | Responsibility |
| --- | --- | --- |
| Entrypoint & wiring | `server/main.ts`, `server/ting-server.ts`, `server/config.ts` | Loads `TING_*` environment settings, initializes services (`vendorAdapters = PRODUCTION_VENDORS` by default), and owns the direct and optional TLS-proxy HTTP listeners. |
| Mount boundary & recovery | `server/http-boundary.ts`, `shared/mount.ts`, `server/public-url.ts`, `server/transport.ts`, `server/recovery-page.ts` | Single parser (`shared/mount.ts`) for runtime public URLs and path prefixes. Normalizes incoming paths before Next.js, puts back a prefix that a proxy removed (`externalTarget()`: `X-Forwarded-Prefix` alone always means removed, `X-Ting-Original-Uri` gives the original spelling to check, and the received path is never used to guess), classifies transport policy, checks browser `Origin`, and serves plain-HTML `/setup` independently of the Next.js build. |
| Admin console UI | `server/next-renderer.ts`, `next.config.ts`, `shared/pages.ts`, `app/`, `components/` | Next.js App Router console built with `assetPrefix: "."` and **no** build-time `basePath`, so one build serves any mount prefix. Every page lives **exactly one path segment below the mount root**; use query parameters for detail views (for example, `providers?vendor=codex`) and navigate with `relativeHref()` / full page loads. The mount root only redirects, to `/login` or `/management`. Pages that were merged into others (`MOVED_PAGES`) redirect to their section below the same mount. `PageSections` (`components/page-sections.tsx`) is the only place that keeps such a section in view while panels load; panels report to it with `usePanelLoading()`. |
| Control-plane DB & CLI | `server/database.ts`, `server/backup.ts`, `server/content.ts`, `server/cli.ts` | Manages `ting.db` (`APPLICATION_ID = 0x54494e47`), the immutable `MIGRATIONS` array, strict startup/restore schema and content validation, and WAL-safe backup/restore CLI commands (`npm run admin`). |
| Auth & secrets | `server/access-state.ts`, `server/secret-store.ts`, `server/secrets.ts`, `server/admin-auth.ts`, `server/api-keys.ts`, `server/credential-guard.ts` | Encrypts provider/account/proxy credentials with AES-256-GCM using a separate key file (`provider.key` or `TING_KEY_FILE`), hashes admin passwords with scrypt (NFKC normalized), stores SHA-256 digests for sessions and API keys (the `bootstrap_token` table is unused and stays only for older releases), and guards outbound errors and answers against leaking provider credentials. `access-state.ts` owns the random `access_revision` in `settings`, renewed by every public URL change, password reset, and restore: setup, sign-in, and password change read it before their first `await` and compare it, together with the browser origin, in the transaction that commits. |
| Outbound egress | `server/egress.ts`, `server/upstream-url.ts`, `server/outbound-headers.ts` | The **only** module that opens outgoing network connections. Enforces public DNS pinning (exempting explicit `TING_PRIVATE_UPSTREAMS` origins when no proxy is active), single global SOCKS5/HTTPS proxy routing with no direct fallback, disabled redirects, mandatory TLS 1.2+ verification, and protocol-default plus per-provider header rules. `separate()` gives work that must leave nothing behind, such as the test of a draft, connections of its own, which `close()` ends. |
| API providers | `server/providers.ts`, `server/provider-client.ts`, `server/provider-probe.ts`, `server/draft-tests.ts`, `server/provider-api.ts` | Provider CRUD, credential-to-origin binding, model replacement with a check against stale lists, model discovery and untrusted-name filtering, tests of unsaved drafts with a limit of their own, and live model test probes. |
| OAuth accounts & quotas | `server/accounts/` (`providers.ts`, `vendor.ts`, `oauth-client.ts`, `authorizations.ts`, `accounts.ts`, `refresh-models.ts`, `quota.ts`, `dpop.ts`, `loopback-listener.ts`, `chatgpt.ts`, `callback-page.ts`, `stored.ts`, `vendors.ts`) | Implements `PRODUCTION_VENDORS` across 7 vendor routes, flow priority (`device` > `paste` > `callback`, avoiding `<public URL>/oauth-callback` callbacks), DPoP support, single-flight plus SQLite-leased token renewal (`renewing_until`), encrypted credential blobs, additive model refreshes for each account, and on-demand rate-limited quota polling. `vendors.ts` retains reference notes for restricted or test-only setups. |
| Inference gateway | `server/inference/` (`gateway.ts`, `openai-chat.ts`, `openai-responses.ts`, `anthropic-messages.ts`, `core.ts`, `combo.ts`, `account-state.ts`, `downstream-session.ts`, `budget.ts`, `usage.ts`, `sse.ts`, `errors.ts`, `vendor-routes.ts`, `vendor-catalogs.ts`, `claude-oauth.ts`, `google-cloudcode.ts`, `google-interactions.ts`, `chatgpt-plan.ts`) | Handles same-protocol passthrough, the explicit cross-protocol translation subset via `core.ts`, ordered fallback in `combo.ts`, shared memory admission budgeting in `budget.ts`, account-bound input rejection, vendor inference routes, and provider-native usage extraction. |
| Combos, modifiers & pricing | `server/combos.ts`, `server/modifiers.ts`, `server/modifier-rules.ts`, `server/session-bindings.ts`, `server/pricing.ts`, `server/cost.ts` | Ordered Combo definitions, immutable Context Modifier revisions, atomic `(key_id, combo_id, downstream_id)` session pinning, immutable price versions, and exact `10^-12` USD cost accounting. |
| History & telemetry | `server/history/` (`history.ts`, `store.ts`, `worker.ts`, `recorder.ts`, `detail.ts`, `redact.ts`, `events.ts`, `format.ts`, `transfer.ts`) | Stores usage records, opt-in redacted detail logs, and cursor-paginated console logs in `history.db` on dedicated worker threads so history failures or cleanup never block inference or SSE. Supports `backup-usage` and `restore-usage`. |
| Deployment tooling | `deploy/`, `sop.sh` | Holds the systemd unit (`deploy/ting-router.service`), history-volume drop-in (`deploy/history-volume.conf`), systemd environment sample (`deploy/ting-router.systemd.env`), local checkout sample (`deploy/.env_example`), and single-user release manager (`sop.sh`). |

## SQLite hybrid schema conventions

- **Two separate databases**:
  - `ting.db`: control-plane state (admin auth, API keys, settings, providers, accounts, Combos, modifier profiles/revisions, pinned sessions, egress proxy config, and pricing versions).
  - `history.db`: usage records, optional redacted detail logs, and console logs, written from dedicated worker threads (optionally on a separate volume via `TING_HISTORY_DIR`).
- **Hybrid table design**: Core query and constraint fields live in indexed `STRICT` relational columns; extensible payloads live in `TEXT` columns guarded by `CHECK (json_valid(...))` and runtime schema validation.
- **Transactions and migrations**: Foreign keys and WAL mode are enabled. Keep write transactions short and never `await` network I/O inside a transaction. Never edit a released entry in `MIGRATIONS` (`server/database.ts`): append new migrations and keep `server/backup.ts` and `server/content.ts` validation in sync.

## Testing, CI, and doc-coupled checks

| Command | What it runs |
| --- | --- |
| `npm run lint` | `eslint . --max-warnings 0` |
| `npm run typecheck` | `next typegen && tsc --noEmit` |
| `npm test` | Unit and integration tests (`tests/unit/*.test.ts`, `tests/integration/*.test.ts`) |
| `npm run test:tools` | Checks `node`, test browser, and `openssl` availability |
| `npm run build` | Production Next.js build (`next build`) |
| `npm run test:runtime` | Serial runtime and browser tests (`tests/runtime/*.test.ts`) |
| `npm run check` | Runs all six steps above in order |

`tests/integration/nginx.test.ts` and `tests/runtime/management.test.ts` run the README rules in a real nginx if there is one (`TING_TEST_NGINX`, then `nginx` in `PATH`, then `/usr/sbin/nginx`), and skips those cases otherwise.

Integration and runtime tests use loopback addresses, temporary directories, synthetic credentials, `openssl`, and a headless browser. The browser lookup order is `TING_TEST_CHROME`, then the revision pinned by `playwright-core` (install without root via `npx playwright-core install chromium`), then `/usr/bin/google-chrome`. When `CI` is set, system Chrome is never used.

### Doc-coupled tests

Several automated tests parse and execute snippets directly from repository documentation. Re-run the affected tests after editing `README.md` or `docs/deployment.md`:

- `tests/unit/deployment.test.ts`: verifies the local `cp deploy/.env_example .env` + `./sop.sh start` block, the `nginx` and `caddy` blocks (port `9175`), and the systemd env/history paths in `docs/deployment.md`.
- `tests/integration/nginx.test.ts` and `tests/runtime/management.test.ts`: run the `nginx` blocks for `/ting` and `/ting-router`. The first one also runs the block "Check through the proxy" of `docs/deployment.md`.
- `tests/runtime/release.test.ts`: extracts **all** ```` ```js ```` blocks from `README.md` (expects exactly 2: OpenAI and Anthropic SDK examples using `https://example.com/ting`, `process.env.TING_API_KEY`, and `model: "my-model"`) and runs them against the real server and fake upstream.
- `tests/runtime/sop.test.ts`: extracts and executes the `TING_SOP_HOME=... ./sop.sh stop` command, the `DATA=/PATH/OF/THE/DATA` backup-restore block, and the `cd data/current` admin-CLI block from `README.md`.
- `tests/runtime/runbook.test.ts`: executes the `# <Name>.` shell command blocks in `docs/deployment.md` verbatim against temporary directories and service shims.
