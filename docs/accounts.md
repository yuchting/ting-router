# Accounts and quotas

ting-router includes OAuth account sign-in adapters for 8 vendor routes, matching the wire protocols used by `CLIProxyAPI` and `9router`. API-key providers remain available on the Providers page.

## Risk notice

All unofficial subscription/OAuth routes show this notice before sign-in:

> Risk Notice: This provider uses a subscription/OAuth session not officially licensed for proxy/router use. Account may be restricted or banned. Use at your own risk.

## Authorization flow priority

1. **Device code / copy-code first** whenever the vendor supports it (`codex`, `github-copilot`, `xai`).
2. **Localhost redirect + URL paste** otherwise: open the vendor sign-in page in your browser, let it redirect to the vendor's fixed `localhost` / `127.0.0.1` URL (the page does not need to load), and paste the full redirect URL (or `code#state` where supported) back into the authorization dialog. The server parses the URL locally, never fetches it, and completes token exchange and encrypted storage.
3. **Avoid `BasePath` callbacks**: none of the 8 built-in vendor adapters rely on `<public URL>/oauth-callback`, so runtime `PublicUrl` / `BasePath` changes and remote HTTPS reverse-proxy setups do not break OAuth. Automatic localhost listeners (`flow: "callback"`) bind only to `127.0.0.1` on demand when you explicitly select that option while running locally.

## Supported OAuth vendors

| Vendor ID | Name | Flows (priority order) | Redirect / Device target | Token exchange / Renewal | Inference route | Quota endpoint |
| --- | --- | --- | --- | --- | --- | --- |
| `chatgpt` | ChatGPT (SIWC Plan) | `paste`, `callback` | `http://127.0.0.1:1455/auth/callback` | Dynamic `oaiapp_*` + PKCE + nonce; honors `earliest_refresh_at`; revocable | `api.openai.com/v1/responses` (preview limitations) | Not documented |
| `codex` | ChatGPT (Codex CLI) | `device`, `paste`, `callback` | Device code or `http://localhost:1455/auth/callback` | Form exchange/refresh (`scope=openid profile email`), 8-day proactive rotation | `chatgpt.com/backend-api/codex/responses` | `chatgpt.com/backend-api/wham/usage` |
| `github-copilot` | GitHub Copilot | `device` | RFC 8628 `github.com/login/device` | Device poll (handles HTTP 200 errors) + `/copilot_internal/v2/token` | Trusted Copilot origin (`api.individual.githubcopilot.com` default) | `api.github.com/copilot_internal/user` |
| `claude` | Claude (Claude Code) | `paste`, `callback` | `http://localhost:54545/callback` (URL or `code#state`) | JSON body on `platform.claude.com/v1/oauth/token`, profile + roles replay, 429 backoff | `api.anthropic.com/v1/messages?beta=true` (Bearer, billing header + CCH) | `api.anthropic.com/api/oauth/usage` |
| `google-ai-ultra` | Google AI Ultra | `paste`, `callback` | `http://127.0.0.1:8787/oauth2callback` (ephemeral fallback) | RFC 9449 ES256 DPoP (`jti=SHA-256(code)` on exchange, nonce/clock-skew retry on refresh); revocable without DPoP; optional custom client override | `generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota` (billing fence) | `v1alpha:getUsagePerUserQuota` |
| `google-antigravity` | Google Antigravity | `paste`, `callback` | `http://localhost:51121/oauth-callback` | Unified `flexible-api` -> broad refresh -> `userinfo` -> `loadCodeAssist` / `onboardUser` | `daily-cloudcode-pa.googleapis.com/v1internal` (`X-Aicode-Account-Track: consumer`) | `:retrieveUserQuotaSummary` |
| `google-gemini-cli` | Google Gemini CLI | `paste`, `callback` | `http://localhost:8085/oauth2callback` | Authorization code (no PKCE) -> `userinfo` -> `loadCodeAssist` | `cloudcode-pa.googleapis.com/v1internal` | `:retrieveUserQuota` |
| `xai` | xAI / Grok | `device`, `paste`, `callback` | OIDC discovery + device code or `http://127.0.0.1:56121/callback` | Form exchange/refresh against discovered `x.ai` token endpoint + `/v1/user` | `cli-chat-proxy.grok.com/v1/responses` | `cli-chat-proxy.grok.com/v1/billing?format=credits` |

## Security and transport guarantees

- Every outbound OAuth, discovery, profile, onboarding, token refresh, revocation, inference, model discovery, and quota request routes through `Egress.request(...)`, honoring the configured SOCKS5 or HTTPS proxy without direct fallback.
- Redirects are never followed. Discovery endpoints are restricted to HTTPS and the vendor's allowed host suffixes (`x.ai` / `.x.ai`). Copilot inference origins are restricted to the trusted Copilot origin allowlist.
- Tokens, DPoP private keys (`dpopJwk`), device IDs, and provider-specific metadata are stored encrypted inside `accounts.credential`, bound to account ID, vendor ID, and issuer.
- Backups omit account sign-ins (`STRIP_SIGN_INS`) so restored instances never reuse rotated single-use refresh tokens.
- Renewals are single-flight per process and leased across processes via SQLite (`renewing_until`).

## Quota tracker

Quotas are read only on demand via Refresh, cached in memory, rate-limited to at most once per minute per account (with exponential backoff on failure), and displayed exactly as reported without estimating missing values.
