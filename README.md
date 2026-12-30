# ting-router

A self-hosted personal AI API router with a web admin console whose public URL and mount prefix can change at runtime without rebuilding.

It runs as a single Node.js process backed by SQLite, exposing OpenAI- and Anthropic-compatible endpoints in front of API-key providers and supported OAuth account routes.

## Features

- **Unified OpenAI and Anthropic endpoints**: Exposes `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /v1/messages` with same-protocol passthrough and explicit cross-protocol translation for text and function tools. A direct model refuses unsupported options with clear errors; a Combo keeps to its order and leaves them out for a model of another protocol, [as documented](docs/combos.md#models-of-another-protocol).
- **API providers and OAuth accounts**: Connect API-key providers with model discovery, manual model entry, live model tests, and custom header rules. Sign in to 7 OAuth vendor routes via device code or `localhost`-redirect URL paste (most unofficial subscription routes show a risk notice), refresh the models of each account, and check on-demand limits in the Quota tracker.
- **Ordered Combos and session-pinned Context Modifiers**: Alias an ordered fallback list of models under one public name. The order is the same for every client, whatever protocol it speaks; once output starts, a Combo never switches models. Context Modifier profiles, immutable revisions, and per-session pinning are active with prompt packs (`caveman`, `ponytail`, or your own text) that are added to the instructions of a session. There are no compression rules.
- **Runtime public URL and path prefix**: Serve the same build at `/`, `/ting`, or another prefix, and switch at runtime from `/setup`, Settings, or the CLI. `/setup` stays reachable at the server root for recovery.
- **Usage, pricing, and bounded logs**: Tracks requests and individual Combo attempts separately, estimates costs from versioned USD prices you enter (reporting unknown counts and prices as unknown, never zero), records a structured Console log, and stores opt-in redacted Detail logs in a separate `history.db`.
- **Security and egress control**: Single-admin password auth with a mandatory change of the initial password, scoped inference API keys, AES-256-GCM encrypted credentials using a separate `provider.key` file, response credential-leak protection, and an optional global SOCKS5 or HTTPS outgoing proxy with no direct fallback.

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
| `reset-admin-password --confirm` | [Removes a lost admin password](#reset-the-admin-password). |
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

**Before checking out an older source, stop the server with the current `sop.sh` and export `TING_DATA_DIR=/PATH/OF/THE/DATA` (absolute).** Older versions do not read `.env` and default to `~/.local/share/ting-router`. If rolling back to commit `390df25` or older (before HTTP ingress), follow [Return to a release from before HTTP ingress](docs/deployment.md#return-to-a-release-from-before-http-ingress) and also export `TING_TLS_PROXY_PORT`, `TING_PORT`, and `TING_HOST=127.0.0.1`. **Behind a proxy that removes the prefix, commit `ab9ef71` and older need [a rule that keeps it](docs/deployment.md#return-to-a-release-that-needs-the-prefix).** Then check out the commit listed in `manifest` (plus any uncommitted changes saved in `data/releases/RELEASE`) and run `./sop.sh start`.

## Network access and encryption

ting-router speaks plain HTTP and does not terminate TLS itself. It binds to `127.0.0.1` by default:

| Mode | Settings |
| --- | --- |
| Local machine or SSH tunnel | Default; open `http://127.0.0.1:9175` |
| [HTTPS reverse proxy](#https-with-a-reverse-proxy) on the same host | Keep `TING_HOST=127.0.0.1`, proxy to `TING_PORT`, and set an `https://` public URL |
| [Plain HTTP in a LAN](#plain-http-in-a-lan) | Set `TING_HOST` to a LAN IP, `0.0.0.0`, or `::`, and preferably set an `http://` public URL |

**Over plain HTTP, anyone on the network path can read and modify passwords, sessions, API keys, prompts, and answers.** Use HTTPS or an SSH tunnel on any network you do not fully trust, and never expose the port directly to the internet. The server cannot inspect whether a reverse proxy uses TLS, so it does not refuse plain HTTP or warn about it.

Admin mutations, sign-in, and setup require an exact matching `Origin` header (browsers send this automatically):

| Public URL | Accepted browser origins |
| --- | --- |
| not set, no admin password yet | The address that was opened, whatever it is, for the [first run](#first-run) |
| not set | `http://` with `TING_PORT` and any IP address of the server or `localhost` |
| set | The public URL's origin, plus `http://` loopback (`127.0.0.1`, `localhost`, `[::1]`) with `TING_PORT` for [recovery](#recovery) |

- At the first run only, `X-Forwarded-Host` and `X-Forwarded-Proto` tell which address was opened. Each must be one plain value; a list is refused. Later they change nothing. The browser's `Origin` has to match in any case.
- `X-Forwarded-Prefix` and `X-Ting-Original-Uri` only say what the proxy [did to the path](#what-the-proxy-says-about-the-path). They never replace a configured prefix and never give access.
- `Forwarded` and `X-Forwarded-For` are never used, also not to tell visitors apart.
- The session cookie is `Secure` over the configured `https://` address and non-`Secure` over plain HTTP.
- Inference API keys work at any address that reaches the port.

## First run

Open the console in a browser, directly or through your [reverse proxy](#public-base-url-and-reverse-proxy). Nothing has to be prepared on the server.

1. The page shows `First login password: 123456`. Enter it, and choose a new password (12–256 characters). `123456` never signs anybody in; it is accepted only together with a new password.
2. Check the public base URL. It is filled in with the address in your browser, including port and path prefix. The loopback default, such as `http://127.0.0.1:9175`, is not stored, so the other addresses of the server go on working.
3. Sign in with the new password.

The password and the public URL are stored together, and only once: if two browsers try at the same time, one of them wins. The address that was opened is accepted for this setup only; signing in follows the [table above](#network-access-and-encryption). Afterwards the hint is gone, and `123456` is refused.

**Until the password is set, everybody who can open the console can set it, take over the instance, and use what is stored in it.** This is so on a local, LAN, or public address alike. Set it right after the first start. If somebody else was faster, [reset it](#reset-the-admin-password).

On a remote server that listens on loopback only, open an SSH tunnel keeping the local port equal to `TING_PORT`, then open `http://127.0.0.1:9175`:

```sh
ssh -L 9175:127.0.0.1:9175 user@server
```

If there is a password but no public URL, a host name cannot be used for signing in. Open the console at an IP address of the server, or set the URL on the server:

```sh
npm run admin -- set-public-url https://example.com/ting
```

Run CLI commands as the same user and with the same `TING_DATA_DIR`, `TING_HISTORY_DIR`, and `TING_KEY_FILE` as the server. In a checkout, `npm run admin` reads `.env`. Releases under `sop.sh` have no `.env`, so take `Data:` and `History:` from `./sop.sh status` and run from `data/current`:

```sh
cd data/current
TING_DATA_DIR=/PATH/OF/THE/DATA TING_HISTORY_DIR=/PATH/OF/THE/HISTORY npm run admin -- reset-public-url
```

### Reset the admin password

On the server, at the top of the checkout:

```sh
./sop.sh reset-admin-password --confirm
```

This removes the password and ends all admin sessions, also while the server runs. The public URL, providers, accounts, API keys, and usage stay, and API keys go on working. Then open the console: it is in the state of the [first run](#first-run) again, **also for everybody else who can open it, so set a new password at once**.

The command uses the database that `start` would use, from `.env` and exported variables. It refuses if a server started by `sop.sh` uses another data directory, and it never creates or upgrades a database: if there is none, or its schema is not that of the release in use, nothing is changed. A first setup or sign-in that is under way at that moment is refused with `access_changed` or as a wrong password. Without `sop.sh`, run `npm run admin -- reset-admin-password --confirm` with the settings of the server; for systemd, see [Admin commands](docs/deployment.md#first-installation).

## Public base URL and reverse proxy

Configure the full URL (for example `https://example.com`, `https://example.com/tools/ting`, or `http://192.168.1.4:9175/ting`) in Settings, at `/setup`, or via the CLI. Changes apply immediately without rebuild or restart and sign out all admin sessions.

### HTTPS with a reverse proxy

Run the proxy on the same machine, keep `TING_HOST=127.0.0.1`, and forward to `TING_PORT`. The proxy can **keep the path unchanged**, or [remove the prefix and name it](#a-proxy-that-removes-the-prefix). DNS, TLS certificates, and proxy rules are yours to manage; do not serve the same path over plain HTTP.

nginx, inside the `ssl` `server` block:

```nginx
location = /ting {
    absolute_redirect off;              # stay on the origin that the browser has opened
    if ($request_uri !~ "^/ting(\?|$)") { return 400; }  # only this spelling, see below
    return 308 /ting/$is_args$args;
}
location /ting/ {
    proxy_pass http://127.0.0.1:9175;   # no trailing slash: keep the path
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /ting;
    proxy_set_header X-Ting-Original-Uri $request_uri;  # needed next to X-Forwarded-Prefix, see below
    proxy_http_version 1.1;
    proxy_buffering off;                # deliver streams immediately
    proxy_read_timeout 1h;
    client_max_body_size 16m;           # the default of 1m refuses long conversations
}
```

Caddy, inside an HTTPS site block:

```caddy
@ting path /ting /ting/*
reverse_proxy @ting 127.0.0.1:9175 {
    header_up X-Forwarded-Prefix /ting
    header_up X-Ting-Original-Uri {http.request.orig_uri}
}
```

The `X-Forwarded-*` and `X-Ting-Original-Uri` lines are needed for the first run through the proxy. Rules without any of them work once a public URL is configured. **A rule that keeps the path must not send `X-Forwarded-Prefix` alone:** that means the prefix was removed, and every page is then answered with `404`. Passing `Host $http_host` lets the Providers page show accurate origin info before starting a sign-in flow. If the proxy runs on another host, protect the plain-HTTP hop (for example, with a VPN).

#### A proxy that removes the prefix

This nginx example serves `/ting-router/` and passes the path on without it. It works in `server` blocks with and without `ssl`, on any port:

```nginx
location = /ting-router {
    absolute_redirect off;              # stay on the origin that the browser has opened
    if ($request_uri !~ "^/ting-router(\?|$)") { return 400; }  # only this spelling, see below
    return 308 /ting-router/$is_args$args;
}
location ^~ /ting-router/ {
    proxy_pass http://127.0.0.1:9175/;  # the trailing slash removes the prefix
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /ting-router;
    proxy_set_header X-Ting-Original-Uri $request_uri;  # the address before nginx decodes it
    proxy_redirect default;
    proxy_redirect ~^/(?!ting-router(?:/|$))(.*)$ /ting-router/$1;
    proxy_buffering off;
    proxy_request_buffering off;
    gzip off;
    proxy_read_timeout 1h;
    client_max_body_size 16m;
}
```

- **Set these five headers to fixed values or nginx variables, as shown.** `proxy_set_header` replaces what the client sent. Do not append to them, and do not pass on the client's own.
- `X-Forwarded-Prefix` must be one path that follows the [URL rules](#plain-http-in-a-lan), equal to the prefix of the public URL. Without a public URL, any other value is answered with `bad_prefix`; with one, a path without the right prefix gets `404`.
- The server's own redirects already contain the prefix. The second `proxy_redirect` changes only those that do not.
- `/setup` is not available through such a proxy.

#### What the proxy says about the path

The server never concludes from the path itself whether a proxy has removed the prefix. The headers decide:

| Headers | Meaning |
| --- | --- |
| neither | The path is complete: no proxy, or one that keeps the path. |
| `X-Forwarded-Prefix` alone | The proxy has removed this prefix. |
| `X-Ting-Original-Uri` too | The address as the browser has sent it. The received path must be the same, or the same without the prefix. Everything else is refused with `bad_original_uri`. |

If a public URL is configured, an `X-Forwarded-Prefix` that differs from its prefix is ignored, and the path has to be complete.

**`X-Ting-Original-Uri` is the one line to add to older rules that remove the prefix:** `proxy_set_header X-Ting-Original-Uri $request_uri;`. When nginx removes a prefix, it first decodes the path and resolves `//`, `/./`, and `/../`, so the server cannot see that `/ting-router//login` or `/ting-router/%6cogin` was requested. With the line, only the plain spelling of a page or API path that nginx passes on is accepted, as without a proxy. Rules without it go on working, but **not with the same guarantee**: other spellings that nginx turns into a valid path are then served too. Sign-in, `Origin` checks, and API keys are the same in both cases. The query is passed on as it was sent, in any encoding.

**The redirect from the mount root is the work of nginx alone.** The server never sees that request, so `X-Ting-Original-Uri` cannot check it. nginx compares the decoded path with `location = /ting-router` too, so `//ting-router` or `/%74ing-router` also ends there. The `if` line looks at the address as it was sent: `/ting-router`, with or without a query, is redirected on the same origin, and every other spelling gets `400` without a redirect. The first example does the same for `/ting`. Without a `location = /ting`, nginx adds the slash itself, with `301` and for every spelling that it decodes to `/ting`. This exception opens neither a page nor the API; the request that follows is checked like any other.

#### The extra listener for TLS proxies

Installations using `TING_TLS_PROXY_PORT` continue to work unchanged. That listener always binds to `127.0.0.1` and refuses admin access and API keys unless an `https://` public URL is set and the proxy sends exactly `X-Forwarded-Proto: https` (overwrite it in nginx with `proxy_set_header X-Forwarded-Proto $scheme;`; Caddy sets it automatically).

### Plain HTTP in a LAN

1. Set `TING_HOST` to the server's LAN IP (or `0.0.0.0` / `::`), restart, and restrict the port to the LAN in your firewall.
2. Optionally set the public URL to the client-facing address, such as `http://192.168.1.4:9175/ting` or `http://router.lan:9175`. Without it, the console shows loopback URLs and, after the [first run](#first-run), rejects non-IP hostnames.

When an `https://` public URL is configured, admin sign-ins on the LAN IP are rejected, while API keys keep working.

URL rules:

- Only `https://` and `http://` are accepted.
- Path segments may contain letters, digits, `.`, `_`, `~`, and `-`. `_next`, `api`, `v1`, and `setup` are reserved. Encoded paths are rejected.
- `/ting` redirects to `/ting/`, which leads to the login page or, with a session, to the console at `/ting/management`; pages have no trailing slash. After changing the prefix, the old prefix returns `404` with no redirect.

### Recovery

`/setup` always stays at the server root regardless of the public URL. Open `http://127.0.0.1:9175/setup` locally or over SSH, or reset from the CLI:

```sh
npm run admin -- reset-public-url
```

`/setup` is plain HTML served before Next.js: even if the frontend build is missing or fails to load, `/setup` and the admin API stay up while console pages return `503`. When using a prefix like `/ting`, do not expose `/setup` through the reverse proxy.

Applications sharing the same domain share browser origin trust: use a dedicated subdomain unless you trust everything else on that origin.

## Providers, accounts, and clients

1. On the **Providers** page, add a custom provider (Anthropic or OpenAI compatible, with its API URL and API key), **or** open an OAuth vendor and sign in to an account.
2. For a custom provider, discover models or enter names manually, choose the models to expose, and save. For an account, use **Refresh Models**.
3. Create an inference key in the **API Keys** section of the **Endpoint** page (up to 1,000 active/disabled keys; the 200 most recently revoked stay listed, and revoking a key deletes its pinned [sessions](docs/combos.md#stored-sessions)). The same page shows the copyable base URL.
4. Optional: create a **Combo** on the **Combo Models** page to try multiple models in order when one is temporarily unavailable.

Both OpenAI- and Anthropic-compatible clients can use `<public URL>/v1` (Anthropic clients configured with `<public URL>` without `/v1` also remain supported):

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

const client = new Anthropic({ baseURL: "https://example.com/ting/v1", apiKey: process.env.TING_API_KEY });
const message = await client.messages.create({
  model: "my-model",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello" }],
});
for (const block of message.content) if (block.type === "text") process.stdout.write(block.text);
```

Cross-protocol translation supports text and function tools. For a direct model, features that cannot be translated exactly are refused with an error; a Combo leaves them out for models of another protocol. For full details:

- [Providers and inference](docs/providers.md) — protocol matrix, outgoing proxy, address rules, credential storage, and limits.
- [Accounts and quotas](docs/accounts.md) — the 7 OAuth vendor routes, authorization flows (device code and `localhost` URL paste), risk notice, and Quota tracker.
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

Both work online. Backups contain settings, password hash, API-key digests, Combos, context modifier profiles, prompt packs, pinned sessions, and prices — keep them private. They omit admin sessions and [sign-ins of accounts](docs/accounts.md#security-and-transport-guarantees) (sign in again after restore). Provider credentials are encrypted, and **`provider.key` is not included** — store a separate copy (see [Stored credentials](docs/providers.md#stored-credentials)).

**Usage and logs live in `history.db`**, untouched by `backup`/`restore`. Use `backup-usage` and `restore-usage` for usage records (see [Backup of usage records](docs/usage.md#backup-of-usage-records)). Detail logs and the console log are not backed up.

Backups from earlier releases can be restored and upgrade automatically on start, after which older releases refuse the database. See [Upgrade](docs/deployment.md#upgrade) and [Rollback](docs/deployment.md#rollback).

**Restore rolls credentials and config back to backup time** (revoked keys work again, newer keys stop working, older passwords return, and proxy settings revert — a foundation-release backup removes any proxy and sends requests directly). The CLI validates every table, constraint, URL, Combo, modifier, and proxy setting first, saves the existing DB to `ting.db.before-restore-<time>`, and replaces contents in one transaction.

**`context.db` is in no backup.** See [Context store](#context-store).

If providers must only be reached through a proxy:

1. Stop the server or keep clients away.
2. Restore the backup and place the matching `provider.key`.
3. Start with `TING_HOST=127.0.0.1` and the reverse proxy [closed](docs/deployment.md#close-and-open-the-ingress).
4. Verify the proxy in Settings with "Test saved settings".
5. Reopen client access, rotate the password, and revoke any leaked keys.

If the server refuses its own database on startup, move `ting.db`, `ting.db-wal`, and `ting.db-shm` aside together before restoring.

## Context store

`context.db` is a separate file for encrypted state of conversations. Combos keep [signed thinking and encrypted reasoning](docs/combos.md#thinking-and-reasoning-of-earlier-turns) in it, for sessions that they recognize, and never for Responses requests with `store: false`. It is created with the first entry. Deleting it costs only what is stored for conversations, never settings, keys, or usage.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TING_CONTEXT_DIR` | the data directory | Directory of `context.db` |
| `TING_CONTEXT_DB` | `context.db` in that directory | Exact path of the file. Wins over `TING_CONTEXT_DIR`. |
| `TING_CONTEXT_MAX_MB` | `512` | Limit of all encrypted payloads together, in MiB (1–1048576). The oldest entries are deleted first. |
| `TING_CONTEXT_TTL_DAYS` | `7` | Days that an entry is kept after it was stored (1–3650). Sending a part again does not extend this. |

- **The limit covers the payloads, not the file.** Indexes, free pages, and `context.db-wal` come on top, so leave more space than that on the disk. One entry can have at most 32 MiB.
- Use absolute paths, and the same ones for the server and the CLI. The path must be a file of its own: `ting.db`, `history.db`, the key file, links to them, and any other existing file are refused and not changed. The systemd unit allows writes to the data directory only. **`.env` for `sop.sh` does not accept these four variables yet**; it uses the defaults.
- Payloads are encrypted with the same `provider.key` as the credentials. That shows changes inside an entry, but not that an entry was deleted or that an older copy of it, or of the whole file, was put back. Without the right key nothing is read or written, and no new key is created while entries need the old one. If the key is lost, delete the entries with `--all`.

```sh
npm run admin -- context-stats
npm run admin -- purge-context --expired
npm run admin -- purge-context --all --accept-context-loss
```

The Context modifiers page of the console shows the same numbers, and can delete all entries after a confirmation. It works on the store that the server uses.

The commands create no file and are safe while the server runs. `context-stats` counts without decrypting anything. The server deletes expired entries itself about once an hour. If the file is damaged, stop the server and delete `context.db`, `context.db-wal`, and `context.db-shm` together.

## Security notes

- Passwords use scrypt after Unicode NFKC normalization (12–256 characters). Sessions and API keys are stored only as SHA-256 digests of 256-bit random values.
- Admin sessions expire after 12 hours (or 2 hours idle); changing the password signs out all other sessions. **Logout** on the Settings page and **Sign out** in the sidebar end the session on the server too.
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

The preset prompt packs are unchanged files of [caveman](https://github.com/JuliusBrussee/caveman) (Copyright (c) 2026 Julius Brussee) and [ponytail](https://github.com/DietrichGebert/ponytail) (Copyright (c) 2026 DietrichGebert). Both are under the MIT License; the texts are in `server/prompt-packs/`.

## License

[MIT](LICENSE)
