# Accounts and quotas

ting-router includes OAuth account sign-in adapters for 7 vendor routes, matching the wire protocols used by `9router` and `CLIProxyAPI`. API-key providers remain available in the **Custom Providers** section of the Providers page.

The **OAuth Providers** section of the same page has one entry for each vendor that this release can sign in to, showing a green `{n} Connected` badge whenever active accounts exist. It opens the vendor's consolidated page (`providers?vendor=<vendor ID>`) with its **Connections**, collapsible **Custom Headers**, and **Available Models** grid (including the **Add Model** dialog with inline model testing). Several accounts of one vendor can be signed in side by side, up to 50 accounts in total. If accounts have the same name, the page adds the first 8 characters of their ID. Accounts of a vendor that this release does not know keep a page under the same address, where they can be disconnected and removed. Old links to `/accounts` lead to this section.

**Custom Headers.** OAuth vendors with inference routes pre-populate their built-in request headers in plaintext inside **Custom Headers**. Admins can edit values, remove built-in headers, add custom headers, or **Reset** back to built-in defaults. Only the diff (`overrides` and `deleted`) is stored per vendor so untouched defaults track future releases; security-sensitive headers (auth, cookies, host, framing, forwarding, `X-Ting-`, and billing-fence headers on Google AI Ultra) remain blocked.

## Risk notice

Unofficial subscription/OAuth routes show this notice on the page of the vendor and before sign-in:

> Risk Notice: This provider uses a subscription/OAuth session not officially licensed for proxy/router use. Account may be restricted or banned. Use at your own risk.

The page and the sign-in of Google AI Ultra do not show it. That is a decision about the display only and says nothing about what the terms of Google allow. The confirmation before the sign-in, the authorization flow, and all protections are the same as before.

## Authorization flow priority

1. **Device code / copy-code first** whenever the vendor supports it (`codex`, `github-copilot`, `xai`).
2. **Localhost redirect + URL paste** otherwise: open the vendor sign-in page in your browser, let it redirect to the vendor's fixed `localhost` / `127.0.0.1` URL (the page does not need to load), and paste the full redirect URL (or `code#state` where supported) back into the authorization dialog. The server parses the URL locally, never fetches it, and completes token exchange and encrypted storage.
3. **Avoid `BasePath` callbacks**: none of the 7 built-in vendor adapters rely on `<public URL>/oauth-callback`, so runtime `PublicUrl` / `BasePath` changes and remote HTTPS reverse-proxy setups do not break OAuth. Automatic localhost listeners (`flow: "callback"`) bind only to `127.0.0.1` on demand when you explicitly select that option while running locally.

## Supported OAuth vendors

| Vendor ID | Name | Flows (priority order) | Redirect / Device target | Token exchange / Renewal | Inference route | Quota endpoint |
| --- | --- | --- | --- | --- | --- | --- |
| `chatgpt` | ChatGPT (SIWC Plan) | `paste`, `callback` | `http://127.0.0.1:1456/auth/callback` | Dynamic `oaiapp_*` + PKCE + nonce; retains issued `oaiapp_*` in memory across `invalid_grant` retries (omitting `agent_name_hint`) and clears it on success or `invalid_client` / `unauthorized_client`; honors `earliest_refresh_at`; revocable | `api.openai.com/v1/responses` (preview limitations) | Not documented |
| `codex` | ChatGPT (Codex CLI) | `device`, `paste`, `callback` | Device code or `http://localhost:1455/auth/callback` | Form exchange + JSON refresh (preserves unrotated refresh token), 8-day proactive rotation | `chatgpt.com/backend-api/codex/responses` | `chatgpt.com/backend-api/wham/usage` |
| `github-copilot` | GitHub Copilot | `device` | RFC 8628 `github.com/login/device` | Device poll (handles HTTP 200 errors) + `/copilot_internal/v2/token` | Trusted Copilot origin (`api.individual.githubcopilot.com` default) | `api.github.com/copilot_internal/user` |
| `claude` | Claude (Claude Code) | `paste`, `callback` | `http://localhost:54545/callback` (URL or `code#state`) | JSON body on `platform.claude.com/v1/oauth/token`, profile + roles replay, 429 backoff | `api.anthropic.com/v1/messages?beta=true` (Bearer, billing header + CCH) | `api.anthropic.com/api/oauth/usage` |
| `google-ai-ultra` | Google AI Ultra | `paste`, `callback` | `http://127.0.0.1:8787/oauth2callback` (ephemeral fallback) | RFC 9449 ES256 DPoP (`jti=SHA-256(code)` on exchange, immediate post-exchange DPoP refresh check, automatic reconsent on missing refresh token/scope, nonce/clock-skew retry); revocable without DPoP; optional custom client override | `generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota` (billing fence) | `v1alpha:getUsagePerUserQuota` |
| `google-antigravity` | Google Antigravity | `paste`, `callback` | `http://localhost:51121/oauth-callback` | Unified `flexible-api` -> broad refresh -> `userinfo` -> `daily-cloudcode-pa` `loadCodeAssist` (eligibility checks + 2-pass `paidTier`) / `onboardUser` | `daily-cloudcode-pa.googleapis.com/v1internal` (`X-Aicode-Account-Track: consumer`) | `:retrieveUserQuotaSummary` |
| `xai` | xAI / Grok | `device`, `paste`, `callback` | OIDC discovery + device code (`verification_uri_complete` supported) or `http://127.0.0.1:56121/callback` | Form exchange/refresh against discovered `x.ai` token endpoint (JWT identity claims only) | `cli-chat-proxy.grok.com/v1/responses` | `cli-chat-proxy.grok.com/v1/billing?format=credits` |

## Refresh Models

"Refresh Models" at a signed-in account asks its vendor once for the list of models and stores new ones. Nothing is asked when a page is opened.

**What follows from it.** Models that are stored with an enabled provider can be used at once with every active API key, and can be selected for [Combos](combos.md). There is no separate step to publish them. The page says next to the button what a model needs to be served: not everything that the vendor lists is stored, and not everything that is stored is served.

| Term | Meaning |
| --- | --- |
| Stored | The provider has a mapping for the model |
| Served | The provider is also enabled. Only these are in `/v1/models` and answer requests, directly or in a Combo. |
| Stored, but not served | The provider is disabled. The Combo editor marks the model as disabled, and Combos skip it. |

**Which provider gets them.** This is decided when the refresh begins:

- An account without a provider gets one, named like the account.
- With several providers, the oldest enabled one is used. If all are disabled, it is the oldest one. No provider is ever enabled by a refresh.
- A model that any provider of the account already has is not added a second time. If only a disabled provider has it, it stays unserved, and the result says how many models that concerns. To use it, enable that provider or add the model to another one by hand.
- If the chosen provider is disabled while the vendor answers, the models are stored there and not served. If it is deleted or no longer belongs to the account, nothing is stored. No other provider stands in for it.

**More rules:**

- **Names.** A model gets the public name `<vendor ID>/<model>`, for example `codex/gpt5-6`. The name that the vendor uses is stored and sent exactly as it was listed. Only the public name replaces characters that public names cannot have.
- **Several accounts.** The plain names belong to one account of a vendor. Names of any other account, and names that are already taken, end with `@` and the first 8 characters of the account's ID, for example `codex/gpt5-6@1a2b3c4d`. This part stays the same when the account is renamed. The Combo editor shows the account of each model. Requests are never spread over accounts: each name uses its own account, and a Combo tries its models in the stored order.
- **Nothing is taken away.** A refresh only adds. Models with a mapping keep their ID, name, account, and place in Combos, also when the vendor does not list them any more. A failed or empty answer changes nothing. Of a partial one, the models that were understood are added.
- If the admin's session ended, the page was closed, or the account was signed out or renewed while the vendor was answering, nothing is stored. The session, the account, and its provider are checked again in the transaction that stores the models.
- To take a model out, deselect it on the page of the provider. The next refresh adds it again if the vendor still lists it.

| Result | Vendors |
| --- | --- |
| List of the vendor | `chatgpt`, `codex`, `github-copilot`, `claude`, `google-antigravity`, `xai` |
| Built-in names of this release, because no list is read | `google-ai-ultra`, and `claude` if the endpoint of its list does not exist (status 404, 405, or 501) |

How the lists are read:

| Vendor | Rule |
| --- | --- |
| `chatgpt` | The list that [OpenAI documents](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) for a plan. Only models that it marks with `visibility: "list"` are taken. The general list of the Platform API is not accepted. |
| `github-copilot` | Only chat models that can be chosen, that the policy of the account does not withhold (`disabled` or `unconfigured`), and that are offered at `/chat/completions`, or name no endpoint |
| `xai` | The name that requests use (`model`), exactly as it is spelled. Hidden models are left out, and so are those that the list assigns to another API than Responses (`api_backend` or `apiBackend` with another value than `responses`, which are the [names of the CLI](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md#supported-api-backends)). A model without this field is taken. |
| `claude` | All pages. If the vendor does not say where the list goes on, or whether it is complete, the result is partial. |

The result says how many Copilot and Grok models were left out. An answer that is not a list of models changes nothing, and built-in names never stand in for it. These rules were tested with synthetic answers only, not with the real services.

Built-in names are marked as such. Whether an account can use each of them is not confirmed. The same limits hold as for every provider: 200 providers, and 2,000 models for each.

## Security and transport guarantees

- Every outbound OAuth, discovery, profile, onboarding, token refresh, revocation, inference, model discovery, and quota request routes through `Egress.request(...)`, honoring the configured SOCKS5 or HTTPS proxy without direct fallback.
- OAuth request shaping and fingerprint headers apply strictly on OAuth vendor routes (`claude-oauth`, `codex`, `google-ai-ultra`, `google-antigravity`, `xai-grok`) and never touch Custom Providers. When a downstream client session is recognized, `claude-oauth` and `codex` derive deterministic per-`(account_id, key_id, session_digest)` UUIDs (and `claude-oauth` uses a deterministic account-scoped fallback `device_id`) so separate API keys sharing one OAuth account never collide while prompt-cache affinity stays stable across turns. Google AI Ultra and Cloud Code map reasoning settings per target model capability (`thinking_level`/`thinkingLevel` on Gemini 3 and 4, rejecting unsupported levels such as `minimal` on Hydrogen/Neon/Carbon; `thinkingBudget` on Gemini 2.5 and Antigravity Claude) and decode standard `thought_summary` events alongside `thought` deltas.
- Redirects are never followed. Discovery endpoints are restricted to HTTPS and the vendor's allowed host suffixes (`x.ai` / `.x.ai`). Copilot inference origins are restricted to the trusted Copilot origin allowlist.
- Tokens, DPoP private keys (`dpopJwk`), device IDs, and provider-specific metadata are stored encrypted inside `accounts.credential`, bound to account ID, vendor ID, and issuer.
- Backups omit account sign-ins (`STRIP_SIGN_INS`) so restored instances never reuse rotated single-use refresh tokens.
- Renewals are single-flight per process and leased across processes via SQLite (`renewing_until`).

## Quota tracker

Quotas are read only on demand via Refresh, cached in memory, rate-limited to at most once per minute per account (with exponential backoff on failure), and displayed exactly as reported without estimating missing values.

## Diagnostic logging

- **Structured `[oauth]` process logs**: emitted to stdout/stderr across all OAuth sign-in flows, loopback listeners, callbacks, URL/code pastes, token exchanges, refreshes, revocations, OIDC discovery, post-exchange control calls, model refreshes, and quota fetches.
- **Credential safety**: tokens, authorization codes, PKCE verifiers, client secrets, states, nonces, DPoP proofs/nonces, URL userinfo/query strings, and echoed secrets are never logged or are scrubbed via `Redactor` before output. Client IDs are masked to prefix + length (except `dynamic_agent_client`). Non-secret diagnostics include HTTP status, request IDs, `serverDate`, parameter key lists, `codeLen`, `verifierLen`, and sanitized upstream error codes/descriptions (including nested error keys and descriptions).
- **Environment control**: enabled by default in production. Set `TING_OAUTH_LOG=off` (`0` / `false`) to disable `[oauth]` process logs, or `TING_OAUTH_LOG=on` (`1` / `true`) to force them on. Logs are quiet by default when `NODE_TEST_CONTEXT` is set under `node:test`.
- **Console log events**: fixed-code `oauth.*` lifecycle entries (`oauth.started`, `oauth.completed`, `oauth.failed`, `oauth.ended`, `oauth.refreshed`, `oauth.refresh_failed`, `oauth.disconnected`, `oauth.quota_failed`) are also written to `history.db` under source `oauth` without free-form text or credentials.
- **Log rotation**: `sop.sh` rotates `data/log/server.log` on start/restart. For long-running production deployments, use `systemd` / `journald` or external `logrotate` (for example with `copytruncate`).
