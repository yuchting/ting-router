# ting-router

A self-hosted personal AI API router with a web admin console whose public URL and mount prefix can change at runtime without rebuilding.

It runs as a single Node.js process backed by SQLite, exposing OpenAI- and Anthropic-compatible endpoints in front of API-key providers and supported OAuth account routes.

## Features

- **Unified OpenAI and Anthropic endpoints**: Exposes `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /v1/messages` with same-protocol passthrough and explicit cross-protocol translation for text and function tools. Unsupported options are refused with clear errors rather than silently dropped.
- **API providers and OAuth accounts**: Connect API-key providers with model discovery, manual model entry, live model tests, and custom header rules. Sign in to 8 OAuth vendor routes via device code or `localhost`-redirect URL paste (with a risk notice for unofficial subscription sessions) and check on-demand limits in the Quota tracker.
- **Ordered Combos and session-pinned Context Modifiers**: Alias an ordered fallback list of models under one public name; once output starts, a Combo never switches models. Context Modifier profiles, immutable revisions, and per-session pinning are active (built-in compression rules are not included in this release).
- **Runtime public URL and path prefix**: Serve the same build at `/`, `/ting`, or another prefix, and switch at runtime from `/setup`, Settings, or the CLI. `/setup` stays reachable at the server root for recovery.
- **Usage, pricing, and bounded logs**: Tracks requests and individual Combo attempts separately, estimates costs from versioned USD prices you enter (reporting unknown counts and prices as unknown, never zero), records a structured Console log, and stores opt-in redacted Detail logs in a separate `history.db`.
- **Security and egress control**: Single-admin password auth with a one-time bootstrap token, scoped inference API keys, AES-256-GCM encrypted credentials using a separate `provider.key` file, response credential-leak protection, and an optional global SOCKS5 or HTTPS outgoing proxy with no direct fallback.

## Requirements

- Node.js 24 LTS (24.12 or newer)
- Linux, Bash 4.4, Git, and `flock` / `setsid` from util-linux (only for [`sop.sh`](#one-user-one-command))
- A test browser and `openssl` only to run the test suite (see [Architecture](docs/architecture.md#testing-ci-and-doc-coupled-checks))

## Install and start

```sh
npm ci
npm run build
npm start
```

`npm start` and `npm run admin` read the variables below from the environment and from the optional [`.env`](#settings-in-env) file at the top of the checkout. Environment variables win. Without `.env`, Node.js notes that the file was not found and continues.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TING_HOST` | `127.0.0.1` | Listen address. `0.0.0.0` or `::` opens the port on every interface, [without encryption](#network-access-and-encryption). |
| `TING_PORT` | `9175` | Listen port |
| `TING_TLS_PROXY_PORT` | not set | Optional [extra listener](#the-extra-listener-for-tls-proxies) on `127.0.0.1` for a TLS reverse proxy, for example `9176` |
| `TING_DATA_DIR` | `./data` | Directory of `ting.db` and `history.db`. A relative path counts from the top of the checkout. |
| `TING_HISTORY_DIR` | the data directory | Directory of `history.db`. On its own file system, usage and logs [cannot fill the disk](docs/usage.md#disk-space) of `ting.db`. |
| `TING_KEY_FILE` | `provider.key` in the data directory | Key that encrypts provider, account, and proxy credentials |
| `TING_PRIVATE_UPSTREAMS` | not set | Comma-separated exact origins of providers on plain HTTP or non-public addresses, for example `http://127.0.0.1:11434` |

By default, only the local machine can connect. Read [Network access and encryption](#network-access-and-encryption) before exposing the port to a LAN.

For one user on one machine, [`sop.sh`](#one-user-one-command) handles builds, starts, backups, and updates. For a permanent server setup with systemd, a service user, absolute paths, upgrades, and rollback, see [Deployment](docs/deployment.md).

## One user, one command

`sop.sh` runs this checkout as your own user, without root and without systemd.

For the first deployment, copy the sample settings file at the top of the checkout and start. **If `.env` already exists, skip `cp` and edit it instead.**

```sh
cp deploy/.env_example .env
./sop.sh start
```

`start` builds first if needed. To build separately, run `./sop.sh build`, then `./sop.sh start`. Later:

```sh
./sop.sh status
./sop.sh restart
./sop.sh stop
```

| Command | What it does |
| --- | --- |
| `build` | Builds the current source unless already built. Does not touch a running server. |
| `start` | Builds if needed, starts, and waits until healthy. Refuses and points to `restart` if an older release is running. |
| `restart` | Builds while the old release keeps serving, backs up `ting.db` and the key file, then switches. Restarts the earlier release and fails if the new one is not healthy. |
| `stop` | Lets the server finish. Sends `SIGKILL` after 30 seconds, reports it, and fails. |
| `status` | Shows release, source, paths, log, and health. Exits `0` if healthy, `3` if stopped, and `1` on error or no response. |

The other commands exit `0` or `1`, and wrong usage exits `2`. Only one command runs at a time; a second one is refused.

**Any change to a tracked file, or to an untracked file not ignored by Git, creates a new release**, committed or not. After `git pull` or an edit, run `./sop.sh restart`.

All state lives in `./data` (ignored by Git): databases, `provider.key`, `releases/` with `current` and `previous`, `backups/`, `log/server.log`, `log/build.log`, and `run/` with the PID file and lock. **Deleting the checkout or running `git clean -x` deletes everything, including backups.** Copy important backups elsewhere. Each release carries its own `node_modules` (~600 MB); `current`, `previous`, and two older releases are kept by default.

`./sop.sh status` shows the data directory in use (or the one for the next start while stopped).

### Coming from ~/.local/share/ting-router

Earlier versions kept releases, backups, logs, and the PID file in `~/.local/share/ting-router`. `sop.sh` does not look there and never moves, copies, or deletes anything there. **A server started from that directory keeps running, but `status` reports `stopped`, and `stop`/`restart` do not reach it.** Stop it first:

```sh
TING_SOP_HOME="$HOME/.local/share/ting-router" ./sop.sh status
TING_SOP_HOME="$HOME/.local/share/ting-router" ./sop.sh stop
./sop.sh start
```

**The data directory is configured separately.** While the old server runs, `status` prints it as `Data:`. If it is stopped, check manually (the earliest versions used `~/.local/share/ting-router/data`). If it is not `./data`, set `TING_DATA_DIR` in `.env` to its absolute path before starting; otherwise a new, empty database is opened in `./data`. Preserve `TING_HISTORY_DIR` and `TING_KEY_FILE` as well if set.

The first start against an existing database notes that no earlier release could write the backup, and creates one with the new release. Old backups and logs stay where they were.

### Settings in .env

`.env` at the top of the checkout is the only settings file read by `sop.sh` (see [`deploy/.env_example`](deploy/.env_example)). For example, to bind a LAN address:

```sh
TING_HOST=192.168.1.4
TING_PORT=9175
TING_DATA_DIR=./data
```

- Use plain `NAME=value` lines without quotes or `#` in values. Only the variables [above](#install-and-start) and below are accepted. Leave out the whole line to use a default.
- `.env` is never executed, is ignored by Git, and is not copied into releases. Exported environment variables win.
- A relative `TING_DATA_DIR` resolves from the checkout regardless of working directory; other paths must be absolute.
- Changes take effect on the next `restart`. The legacy `sop.env` file is ignored.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TING_SOP_HOME` | `data` in the checkout | Absolute path for releases, backups, logs, and PID file (inside `data`, or outside and not enclosing the checkout). Does not change `TING_DATA_DIR`. |
| `TING_SOP_START_TIMEOUT` | `60` | Seconds to wait for a new server to become healthy |
| `TING_SOP_STOP_TIMEOUT` | `30` | Seconds before `SIGKILL` on stop |
| `TING_SOP_KEEP_RELEASES` | `2` | Older releases to keep besides `current` and `previous` |
| `TING_SOP_KEEP_BACKUPS` | `10` | Backups to keep |
| `TING_SOP_LOG_MAX_BYTES` | `10000000` | Rotate the log at the next start once larger than this (two old logs kept) |

Limits:

- **Not a supervisor**: crashes and reboots are not automatically restarted. Use [systemd](docs/deployment.md) for that.
- Requests are interrupted during a switch, and logs rotate only on start.
- Automatic backups run only before another release opens an existing database; writes between backup and stop, usage, and logs are excluded. Backups contain the key file alongside encrypted data, so store them privately.
- **Older releases cannot open a database upgraded by a newer one.** Automatic rollback also fails in that case; either fix the source and start again, or restore the backup.

To roll back, read [Rollback to another schema](docs/deployment.md#rollback-to-another-schema) first. Check `release=` and `data=` in the backup's `manifest` against `Data:` in `./sop.sh status`. Stop the server, then restore with that release and directory from the top of the checkout:

```sh
DATA=/PATH/OF/THE/DATA
STATE="$PWD/data"
mkdir "$STATE/upgraded" && mv "$DATA"/ting.db* "$STATE/upgraded/"
cd "$STATE/releases/RELEASE"
TING_DATA_DIR="$DATA" npm run admin -- restore "$STATE/backups/BACKUP/ting.db" --accept-credential-rollback
```

Pass `TING_KEY_FILE` too if customized, and set `STATE` to `TING_SOP_HOME` if used.

**Before checking out an older source, stop the server with the current `sop.sh` and export `TING_DATA_DIR=/PATH/OF/THE/DATA` (absolute).** Older versions do not read `.env` and default to `~/.local/share/ting-router`. If rolling back to commit `390df25` or older (before HTTP ingress), follow [Return to a release from before HTTP ingress](docs/deployment.md#return-to-a-release-from-before-http-ingress) and also export `TING_TLS_PROXY_PORT`, `TING_PORT`, and `TING_HOST=127.0.0.1`. Then check out the commit listed in `manifest` (plus any uncommitted changes saved in `data/releases/RELEASE`) and run `./sop.sh start`.

## Network access and encryption

ting-router speaks plain HTTP and does not terminate TLS itself. It binds to `127.0.0.1` by default:

| Mode | Settings |
| --- | --- |
| Local machine or SSH tunnel | Default; open `http://127.0.0.1:9175` |
| [HTTPS reverse proxy](#https-with-a-reverse-proxy) on the same host | Keep `TING_HOST=127.0.0.1`, proxy to `TING_PORT`, and set an `https://` public URL |
| [Plain HTTP in a LAN](#plain-http-in-a-lan) | Set `TING_HOST` to a LAN IP, `0.0.0.0`, or `::`, and preferably set an `http://` public URL |

**Over plain HTTP, anyone on the network path can read and modify passwords, sessions, bootstrap tokens, API keys, prompts, and answers.** Use HTTPS or an SSH tunnel on any network you do not fully trust, and never expose the port directly to the internet. The server cannot inspect whether a reverse proxy uses TLS, so it does not refuse plain HTTP or warn about it.

Admin mutations, sign-in, and setup require an exact matching `Origin` header (browsers send this automatically):

| Public URL | Accepted browser origins |
| --- | --- |
| not set | `http://` with `TING_PORT` and any IP address of the server or `localhost` |
| set | The public URL's origin, plus `http://` loopback (`127.0.0.1`, `localhost`, `[::1]`) with `TING_PORT` for [recovery](#recovery) |

- `Forwarded` and `X-Forwarded-*` headers never change accepted origins, redirects, or cookies.
- The session cookie is `Secure` over the configured `https://` address and non-`Secure` over plain HTTP.
- Inference API keys work at any address that reaches the port.

## First run

The initial password is `123456`. It cannot sign in directly: it is accepted once alongside a one-time bootstrap token generated on the server (valid for 30 minutes).

1. Create a bootstrap token on the server:

   ```sh
   npm run admin -- bootstrap-token
   ```

2. On a remote server, open an SSH tunnel keeping the local port equal to `TING_PORT`:

   ```sh
   ssh -L 9175:127.0.0.1:9175 user@server
   ```

3. Open `http://127.0.0.1:9175/setup`, enter the token, `123456`, and a new password (12–256 characters).
4. Sign in and configure the public base URL.

On a trusted LAN without a tunnel, `http://192.168.1.4:9175/setup` works directly over plain HTTP.

**Behind an HTTPS proxy, set the public URL before opening `/setup` through the proxy** (forwarding headers are not trusted):

```sh
npm run admin -- set-public-url https://example.com/ting
```

Run CLI commands as the same user and with the same `TING_DATA_DIR`, `TING_HISTORY_DIR`, and `TING_KEY_FILE` as the server. In a checkout, `npm run admin` reads `.env`. Releases under `sop.sh` have no `.env`, so take `Data:` and `History:` from `./sop.sh status` and run from `data/current`:

```sh
cd data/current
TING_DATA_DIR=/PATH/OF/THE/DATA TING_HISTORY_DIR=/PATH/OF/THE/HISTORY npm run admin -- bootstrap-token
```

## Public base URL and reverse proxy

Configure the full URL (for example `https://example.com`, `https://example.com/tools/ting`, or `http://192.168.1.4:9175/ting`) in Settings, at `/setup`, or via the CLI. Changes apply immediately without rebuild or restart and sign out all admin sessions.

### HTTPS with a reverse proxy

Run the proxy on the same machine, keep `TING_HOST=127.0.0.1`, and forward to `TING_PORT`. The proxy must **keep the path unchanged** (prefix-stripping proxies are not supported). DNS, TLS certificates, and proxy rules are yours to manage; do not serve the same path over plain HTTP.

nginx, inside the `ssl` `server` block:

```nginx
location /ting/ {
    proxy_pass http://127.0.0.1:9175;   # no trailing slash: keep the path
    proxy_set_header Host $http_host;   # recommended, see below
    proxy_http_version 1.1;
    proxy_buffering off;                # deliver streams immediately
    proxy_read_timeout 1h;
    client_max_body_size 16m;           # the default of 1m refuses long conversations
}
```

Caddy, inside an HTTPS site block:

```caddy
@ting path /ting /ting/*
reverse_proxy @ting 127.0.0.1:9175
```

Passing `Host $http_host` lets the Accounts page show accurate origin info before starting a sign-in flow. If the proxy runs on another host, protect the plain-HTTP hop (for example, with a VPN).

#### The extra listener for TLS proxies

Installations using `TING_TLS_PROXY_PORT` continue to work unchanged. That listener always binds to `127.0.0.1` and refuses admin access and API keys unless an `https://` public URL is set and the proxy sends exactly `X-Forwarded-Proto: https` (overwrite it in nginx with `proxy_set_header X-Forwarded-Proto $scheme;`; Caddy sets it automatically).

### Plain HTTP in a LAN

1. Set `TING_HOST` to the server's LAN IP (or `0.0.0.0` / `::`), restart, and restrict the port to the LAN in your firewall.
2. Optionally set the public URL to the client-facing address, such as `http://192.168.1.4:9175/ting` or `http://router.lan:9175`. Without it, the console shows loopback URLs and rejects non-IP hostnames.

When an `https://` public URL is configured, admin sign-ins on the LAN IP are rejected, while API keys keep working.

URL rules:

- Only `https://` and `http://` are accepted.
- Path segments may contain letters, digits, `.`, `_`, `~`, and `-`. `_next`, `api`, `v1`, and `setup` are reserved. Encoded paths are rejected.
- `/ting` redirects to `/ting/`; other pages have no trailing slash. After changing the prefix, the old prefix returns `404` with no redirect.

### Recovery

`/setup` always stays at the server root regardless of the public URL. Open `http://127.0.0.1:9175/setup` locally or over SSH, or reset from the CLI:

```sh
npm run admin -- reset-public-url
```

`/setup` is plain HTML served before Next.js: even if the frontend build is missing or fails to load, `/setup` and the admin API stay up while console pages return `503`. When using a prefix like `/ting`, do not expose `/setup` through the reverse proxy.

Applications sharing the same domain share browser origin trust: use a dedicated subdomain unless you trust everything else on that origin.

## Providers, accounts, and clients

1. Add an API-key provider on the **Providers** page (format, base URL, and API key), **or** sign in to a supported OAuth vendor on the **Accounts** page.
2. Discover models or enter names manually, choose the models to expose, and save.
3. Create an inference key on the **API keys** page (up to 1,000 active/disabled keys; the 200 most recently revoked stay listed, and revoking a key deletes its pinned [sessions](docs/combos.md#stored-sessions)). The **Endpoint** page shows copyable base URLs.
4. Optional: create a **Combo** to try multiple models in order when one is temporarily unavailable.

OpenAI clients use `<public URL>/v1`; Anthropic clients use `<public URL>` (without `/v1`):

```js
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "https://example.com/ting/v1", apiKey: process.env.TING_API_KEY });
const stream = await client.chat.completions.create({
  model: "my-model", // a public model name or a Combo
  messages: [{ role: "user", content: "Hello" }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? "");
```

```js
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ baseURL: "https://example.com/ting", apiKey: process.env.TING_API_KEY });
const message = await client.messages.create({
  model: "my-model",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello" }],
});
for (const block of message.content) if (block.type === "text") process.stdout.write(block.text);
```

Cross-protocol translation supports text and function tools; features that cannot be translated exactly are refused with an error. For full details:

- [Providers and inference](docs/providers.md) — protocol matrix, outgoing proxy, address rules, credential storage, and limits.
- [Accounts and quotas](docs/accounts.md) — the 8 OAuth vendor routes, authorization flows (device code and `localhost` URL paste), risk notice, and Quota tracker.
- [Combos and context modifiers](docs/combos.md) — fallback rules, account-bound input refusal, revisions, and session recognition.

## Usage, prices, and logs

- **Usage** counts requests, Combo attempts, and tokens separately. Costs use versioned USD prices entered under **System pricing**; unknown counts and missing prices stay `unknown`, never zero.
- **Console log** lists structured events without request content.
- **Detail logs** are **off by default**. When enabled in Settings, shortened and redacted prompts/answers are stored for 7, 30, or 180 days (or with no time limit, bounded by disk size). Automated redaction catches common credential shapes, not all private text.

See [Usage, prices and logs](docs/usage.md) for accounting rules, redaction limits, and disk management.

## Backup and restore

Do not copy SQLite files directly while the server runs (recent writes live in WAL files). Use the CLI with the [server's paths](#first-run):

```sh
npm run admin -- backup /path/to/ting-backup.db
npm run admin -- restore /path/to/ting-backup.db --accept-credential-rollback
```

Both work online. Backups contain settings, password hash, API-key digests, Combos, context modifier profiles, pinned sessions, and prices — keep them private. They omit admin sessions, bootstrap tokens, and [sign-ins of accounts](docs/accounts.md#security-and-transport-guarantees) (sign in again after restore). Provider credentials are encrypted, and **`provider.key` is not included** — store a separate copy (see [Stored credentials](docs/providers.md#stored-credentials)).

**Usage and logs live in `history.db`**, untouched by `backup`/`restore`. Use `backup-usage` and `restore-usage` for usage records (see [Backup of usage records](docs/usage.md#backup-of-usage-records)). Detail logs and the console log are not backed up.

Backups from earlier releases can be restored and upgrade automatically on start, after which older releases refuse the database. See [Upgrade](docs/deployment.md#upgrade) and [Rollback](docs/deployment.md#rollback).

**Restore rolls credentials and config back to backup time** (revoked keys work again, newer keys stop working, older passwords return, and proxy settings revert — a foundation-release backup removes any proxy and sends requests directly). The CLI validates every table, constraint, URL, Combo, modifier, and proxy setting first, saves the existing DB to `ting.db.before-restore-<time>`, and replaces contents in one transaction.

If providers must only be reached through a proxy:

1. Stop the server or keep clients away.
2. Restore the backup and place the matching `provider.key`.
3. Start with `TING_HOST=127.0.0.1` and the reverse proxy [closed](docs/deployment.md#close-and-open-the-ingress).
4. Verify the proxy in Settings with "Test saved settings".
5. Reopen client access, rotate the password, and revoke any leaked keys.

If the server refuses its own database on startup, move `ting.db`, `ting.db-wal`, and `ting.db-shm` aside together before restoring.

## Security notes

- Passwords use scrypt after Unicode NFKC normalization (12–256 characters). Sessions, bootstrap tokens, and API keys are stored only as SHA-256 digests of 256-bit random values.
- Admin sessions expire after 12 hours (or 2 hours idle); changing the password signs out all other sessions.
- Inference API keys never grant admin access, and admin sessions never grant inference.
- Credentials are encrypted at rest with AES-256-GCM and never returned to the browser. A [credential guard](docs/providers.md#what-providers-send-back) blocks verbatim credential echoes in provider errors and answers within documented limits.
- Upstream requests omit client credentials, cookies, and client addresses. Session IDs are stored only as digests. Bodies are stored only when [detail logs](docs/usage.md#detail-logs) are turned on.
- Sign-in attempts are rate-limited per address and globally (`/setup` uses separate limits). Behind a proxy, visitors share one source address.

## Documentation

- [Providers and inference](docs/providers.md)
- [Accounts and quotas](docs/accounts.md)
- [Combos and context modifiers](docs/combos.md)
- [Usage, prices and logs](docs/usage.md)
- [Deployment](docs/deployment.md) (systemd, upgrades, rollbacks, history volume)
- Developer & agent docs: [Architecture](docs/architecture.md) and [AGENTS.md](AGENTS.md)

## Credits

The idea was informed by [9router](https://github.com/decolua/9router) and [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). No code from either project is included.

## License

[MIT](LICENSE)
