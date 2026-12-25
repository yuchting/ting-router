# ting-router

A self-hosted AI router with an admin console whose public address can change at runtime.

**Status: early release.** You can connect API providers and use their models through OpenAI- and Anthropic-compatible endpoints. A Combo tries several models in a fixed order under one name. The console shows usage, costs at prices that you enter, and a log of events.

## Requirements

- Node.js 24 LTS (24.12 or newer)
- A test browser and `openssl`, only to run the tests (see [Development](#development))

## Install and start

```sh
npm ci
npm run build
npm start
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TING_HOST` | `0.0.0.0` | Listen address. Use `::` for IPv6. |
| `TING_PORT` | `9175` | Listen port |
| `TING_TLS_PROXY_PORT` | not set | Extra listener on `127.0.0.1` for a TLS reverse proxy, for example `9176` |
| `TING_DATA_DIR` | `./data` | Directory of the SQLite databases `ting.db` and `history.db`. A relative path counts from the directory in which the command is started. |
| `TING_HISTORY_DIR` | the data directory | Directory of `history.db`. On a file system of its own, usage and logs [cannot use up the space](docs/usage.md#disk-space) of `ting.db`. |
| `TING_KEY_FILE` | `provider.key` in the data directory | Key that encrypts provider credentials |
| `TING_PRIVATE_UPSTREAMS` | not set | Exact origins of providers on plain HTTP or non-public addresses, for example `http://127.0.0.1:11434` |

The default listens on every interface over plain HTTP. Remote visitors on that port see only a page that explains how to connect; sign-in, setup, admin sessions, and API keys are refused there. On a VPS, `TING_HOST=127.0.0.1` closes the port to them entirely.

For one user on one machine, [`sop.sh`](#one-user-one-command) does the build, the start, and later updates.

[Deployment](docs/deployment.md) describes a permanent installation with systemd: a service user, absolute data paths, upgrades, and rollback.

## One user, one command

`sop.sh` runs this checkout as your own user, without root and without systemd. It needs Linux, Bash 4.4, Git, and `flock` and `setsid` from util-linux.

```sh
./sop.sh start
./sop.sh status
./sop.sh restart
./sop.sh stop
```

| Command | What it does |
| --- | --- |
| `build` | Builds the current source, unless that was done already. The running server is not touched. |
| `start` | Builds if needed, starts, and waits until the server is healthy. If an older release runs, it refuses and points to `restart`. |
| `restart` | Builds while the old release goes on serving, backs up `ting.db` and the key file, then switches. If the new release is not healthy, the earlier one is started again and the command fails. |
| `stop` | Lets the server finish. After 30 seconds it sends SIGKILL, says so, and fails. |
| `status` | Shows release, source, paths, log, and health. It ends with 0 if the server is healthy, 3 if it is stopped, and 1 if it does not answer or on an error. |

The other commands end with 0 or 1, and wrong usage with 2. Only one of them works at a time; a second one is refused.

**Any change of a tracked file, or of an untracked one that Git does not ignore, makes a new release,** committed or not. After `git pull` or an edit, run `./sop.sh restart`.

Everything is kept in `~/.local/share/ting-router`: `releases/`, `data/`, `backups/`, `log/server.log`, and `run/`. Each release has its own `node_modules` and takes about 600 MB. The releases `current` and `previous` are kept, and two older ones.

Set the variables above in the environment or in a file `sop.env` beside the script. Paths must be absolute here. The file takes plain `NAME=value` lines without quotes, is never executed, and is ignored by Git. The environment wins over it. New settings apply at the next `restart`.

```sh
TING_HOST=127.0.0.1
TING_PORT=9175
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TING_SOP_HOME` | `~/.local/share/ting-router` | Directory of everything above, outside the checkout |
| `TING_SOP_START_TIMEOUT` | `60` | Seconds until a new server must be healthy |
| `TING_SOP_STOP_TIMEOUT` | `30` | Seconds until SIGKILL. A regular stop can take more than 10. |
| `TING_SOP_KEEP_RELEASES` | `2` | Older releases to keep besides `current` and `previous` |
| `TING_SOP_KEEP_BACKUPS` | `10` | Backups to keep |
| `TING_SOP_LOG_MAX_BYTES` | `10000000` | A larger log is renamed at the next start. Two old ones are kept. |

Limits:

- **It is not a supervisor.** Nothing starts the server again after a crash or a reboot. Use the [systemd deployment](docs/deployment.md) if you need that.
- Requests are interrupted during a switch, and the log is only rotated at a start.
- A backup is made only before another release opens an existing database. What is written between the backup and the stop is not in it, and neither are usage and logs. It holds the key together with what the key encrypts, so keep it private.
- **An older release cannot open a database that a newer one has upgraded.** Then the automatic return fails too, and nothing runs. Either correct the source and start again, or go back to the backup.

To go back, first read what is lost under [Rollback to another schema](docs/deployment.md#rollback-to-another-schema). Stop the server, then restore with the release that the `manifest` of the backup names:

```sh
cd ~/.local/share/ting-router
mkdir upgraded && mv data/ting.db* upgraded/
cd releases/RELEASE
TING_DATA_DIR=~/.local/share/ting-router/data npm run admin -- restore ~/.local/share/ting-router/backups/BACKUP/ting.db --accept-credential-rollback
```

Check out the source of that release, whose commit is in the `manifest` too, and run `./sop.sh start`. If it was built with uncommitted changes, they are needed as well; `releases/RELEASE` holds a copy of the source.

## Where admin access works

Passwords, bootstrap tokens, and admin sessions are accepted on two paths only. API keys for inference follow the same rule:

| Path | Conditions |
| --- | --- |
| Local browser or SSH tunnel to `TING_PORT` | Both socket ends are loopback; the address opened is `127.0.0.1`, `localhost`, or `[::1]` with the server's port, or a configured loopback public URL; and the request carries no proxy header. |
| TLS reverse proxy to `TING_TLS_PROXY_PORT` | The proxy runs on the same machine and network namespace and sends exactly `X-Forwarded-Proto: https`; an HTTPS public base URL is configured. |

Admin state changes also need an `Origin` header that matches that path exactly. On `TING_PORT`, proxy headers can only remove trust. `Host`, `Forwarded`, and other `X-Forwarded-*` headers never add trust or change URLs.

What this means for deployment:

- **Send only HTTPS traffic to `TING_TLS_PROXY_PORT`,** and make the proxy overwrite `X-Forwarded-Proto`. The server cannot check the proxy's claim. Any local process can make the same claim, so local users must be trusted.
- **Never point a proxy at `TING_PORT`.** A proxy that rewrites `Host` and adds no headers looks like a local browser to the server. The console then refuses to send credentials from an unencrypted page, but that check runs in the browser and cannot stop someone who modifies traffic.
- A proxy on another machine or in a separate container network cannot provide admin access, because the listener is on loopback only. Run it on the same host or share the network namespace.
- Direct access from a LAN over plain HTTP works neither for administration nor for inference.

## First run

The initial password is `123456`. It never signs anyone in: it is accepted once, together with a one-time token that only someone with shell access to the server can create.

1. On the server, create a token. It is valid for 30 minutes.

   ```sh
   npm run admin -- bootstrap-token
   ```

2. If the server is remote, open an SSH tunnel. Keep the local port equal to `TING_PORT`, because the server accepts only its exact loopback addresses.

   ```sh
   ssh -L 9175:127.0.0.1:9175 user@server
   ```

3. Open `http://127.0.0.1:9175/setup`. Enter the token, `123456`, and a new password of at least 12 characters.
4. Sign in and set the public base URL.

To initialize over trusted TLS instead of a tunnel, first run `npm run admin -- set-public-url https://example.com/ting`, set `TING_TLS_PROXY_PORT`, configure the proxy, then open that address. The token, the initial password, and a new password are still required.

Run CLI commands as the same user and with the same `TING_DATA_DIR` and `TING_HISTORY_DIR` as the server.

## Public base URL and reverse proxy

Set the full address, such as `https://example.com` or `https://example.com/tools/ting`, on the Settings page, at `/setup`, or with the CLI. It applies immediately, without a rebuild or restart, and signs out every admin session.

Start the server with `TING_TLS_PROXY_PORT=9176` and send the proxy there. The proxy must **forward the path unchanged**. Proxies that strip the prefix are not supported. DNS, certificates, and proxy rules remain yours to configure.

nginx, inside the `server` block that listens with `ssl`:

```nginx
location /ting/ {
    proxy_pass http://127.0.0.1:9176;   # no trailing slash: keep the path
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_buffering off;                # deliver streams immediately
    proxy_read_timeout 1h;
    client_max_body_size 16m;           # the default of 1m refuses long conversations
}
```

Caddy, inside an HTTPS site block (Caddy sets `X-Forwarded-Proto` itself):

```caddy
@ting path /ting /ting/*
reverse_proxy @ting 127.0.0.1:9176
```

Rules:

- Only HTTPS is accepted, except for `localhost`, `127.0.0.1`, and `[::1]`.
- Path segments use letters, digits, `.`, `_`, `~`, and `-`. The names `_next`, `api`, `v1`, and `setup` are reserved. Encoded paths are rejected.
- `/ting` redirects to `/ting/`. Other pages have no trailing slash.
- After a change, the old prefix returns 404. There is no redirect from old to new.

### Recovery

`/setup` always stays at the server root, whatever the public URL is. If the public address is wrong, open `/setup` through the SSH tunnel and sign in, or run:

```sh
npm run admin -- reset-public-url
```

`/setup` is plain HTML served before Next.js. If the frontend build is missing or fails to load, the server still starts, logs the reason, and serves `/setup` and the admin API; console pages answer 503 until you rebuild and restart. If the server process itself cannot start, for example because of a port conflict, there is no web recovery: use the CLI, which needs neither the server nor the build. If the database itself is refused, see [Backup and restore](#backup-and-restore).

With a prefix such as `/ting`, do not route `/setup` through the proxy. With a root mount it is publicly reachable over the TLS proxy and still requires the password.

### Sharing a domain

Browsers treat every application on one origin as the same site. Another application on `https://example.com` can send requests to `https://example.com/ting` as the signed-in admin. Use a dedicated subdomain unless you trust everything on that domain.

## Providers and clients

1. On the Providers page, add a provider with its API format, base URL, and API key.
2. Discover its models or add names manually, select the ones you want, and save.
3. Create a key on the API keys page and connect a client. The Endpoint page shows the base URLs.
4. Optional: create a Combo to fall back to another model when one is temporarily unavailable.

OpenAI clients use `<public URL>/v1`; Anthropic clients use `<public URL>`, without `/v1`. With the official SDKs for JavaScript:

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

A client can use a provider of another format for text and function tools. Everything that cannot be translated exactly is refused with an error.

[Combos and context modifiers](docs/combos.md) describes when the next model is used, and how client sessions keep their context modifier revision. This release has no context modifier rules yet.

Providers need an API key. **Signing in with a subscription, such as a ChatGPT plan, is unavailable**, and so are quotas. [Accounts and quotas](docs/accounts.md) says why for each vendor, and which alternatives exist.

[Providers and inference](docs/providers.md) describes the exact compatibility, the outgoing proxy, address restrictions, credential storage, and limits.

## Usage, prices and logs

The Usage page counts requests, attempts, and tokens. Costs need prices, which you enter on the System pricing page. Unknown counts and prices are shown as unknown, never as zero. The Console log page lists events without any content.

**Detail logs are off by default.** When an admin turns them on in the settings, shortened texts of prompts and answers are stored for 7 days or a chosen period. Known forms of credentials are removed, but no filter recognizes everything that is private.

[Usage, prices and logs](docs/usage.md) describes what is recorded, how costs are calculated, and the limits.

## API keys

At most 1,000 active or disabled keys can exist; revoked keys do not count. When the limit is reached, revoke an old key before creating its replacement. The 200 most recently revoked keys stay listed; older entries are deleted. A deleted entry is refused exactly like a revoked one. Revoking a key also deletes the [sessions](docs/combos.md#stored-sessions) pinned for it.

## Backup and restore

Do not copy the database file while the server runs; recent changes live in a separate WAL file. Use:

```sh
npm run admin -- backup /path/to/ting-backup.db
npm run admin -- restore /path/to/ting-backup.db --accept-credential-rollback
```

Both work while the server runs. Backups contain settings, the password hash, key digests, Combos, context modifier profiles, pinned client sessions, and prices, so store them privately. They omit admin sign-ins, bootstrap tokens, and the [sign-ins of accounts](docs/accounts.md#renewal-disconnecting-and-problems), which are needed again after every restore. Provider credentials in them are encrypted, and **the key file is not included**: keep a separate copy of `provider.key`. See [Stored credentials](docs/providers.md#stored-credentials).

**Usage and logs are in a separate file, `history.db`.** The commands above neither save nor change it, so a restore loses no usage record. `backup-usage` and `restore-usage` do that for the usage records; see [Backup of usage records](docs/usage.md#backup-of-usage-records). Detail logs and the console log are in no backup.

Backups from earlier releases can be restored. The database is upgraded at the first start, after which older releases refuse it; make a backup before you upgrade. [Upgrade](docs/deployment.md#upgrade) and [rollback](docs/deployment.md#rollback) have the exact steps.

**Restore rolls credentials back to the time of the backup.** API keys revoked or disabled since then work again, keys created since then stop working, and an older admin password returns. The flag confirms that you accept this. If you changed the password or revoked keys because they leaked, change the password and revoke those keys again immediately after the restore. To avoid any gap, stop the server, restore, and start it with `TING_HOST=127.0.0.1` and no TLS proxy port until that is done.

**Restore also replaces the provider and proxy settings, Combos, context modifier profiles, and prices.** Costs that are recorded already do not change. A running server uses the restored settings for its next request. Client sessions that began after the backup are treated as new ones; those in the backup keep their context modifier revision.

- A backup from the foundation release contains neither providers nor a proxy. After such a restore no proxy is configured, so every provider you add is contacted **directly**, even if a proxy was in use before.
- A newer backup brings back the proxy, or its absence, as it was then.

The command prints the route in use afterwards and warns when it changed. If your providers must only be reached through a proxy, use this order:

1. Stop the server, or at least keep clients away from it.
2. Restore the backup, and put the matching `provider.key` in place.
3. Start the server with `TING_HOST=127.0.0.1` and no TLS proxy port.
4. On the Settings page, check or enter the proxy and use "Test saved settings". The test shows whether the proxy was used.
5. Only then let clients connect again.

How restore protects current data:

- The backup is checked first: application ID, schema version, every table and index, SQLite integrity and constraints, foreign keys, password hash format, key digests, the public URL, provider addresses and model names, Combos and context modifier rules, and the form and consistency of proxy settings. A rejected file changes nothing.
- Restore then takes SQLite's write lock, saves the current data as `ting.db.before-restore-<time>`, and replaces the contents in one transaction. Other writers, including a running server, wait until it finishes, so no confirmed change can fall between the saved copy and the replacement. The server gives up on a write after 5 seconds and reports an error.
- All admin sign-ins and bootstrap tokens are removed, and accounts have to be signed in again.
- The data directory is created if it does not exist.

Delete the saved copy when you no longer need it; it contains the replaced password hash and key digests.

The server also checks its own database at startup and refuses one with a foreign, changed, or damaged structure, or with invalid Combos, context modifier profiles, or pinned sessions. It prints the full path of the database that it opened. CLI commands print no path; they use the same variable, so check it if they seem to act on other data. To recover, move `ting.db`, `ting.db-wal`, and `ting.db-shm` away together, then restore a backup.

## Security notes

- Passwords are hashed with scrypt after Unicode NFKC normalization. Length (12 to 256 characters) and the "must differ" rule apply to the normalized form. Sessions, bootstrap tokens, and API keys are stored only as SHA-256 digests of 256-bit random values.
- Sessions end after 12 hours, or 2 hours without use. A password change ends all others.
- Inference API keys never grant admin access, and admin sessions never grant inference.
- Provider credentials are encrypted at rest and never returned to the browser. A provider that repeats one of them in an error or, word for word, in an answer does not get it through to the client. This is a safety net with [exact limits](docs/providers.md#what-providers-send-back), not a filter for untrusted content.
- Provider requests contain no client credentials, cookies, or addresses. The session IDs of clients are not stored, only their digests. Request and response bodies are not stored unless detail logs are turned on, and then only [shortened and with known credentials removed](docs/usage.md#detail-logs).
- Sign-in attempts are limited per network address and overall. Behind a proxy all visitors share one address, so an attacker can delay sign-in on the public address. `/setup` has separate limits.

## Development

`npm run check` runs lint, type checks, unit and integration tests, the production build, and the browser tests. Tests use loopback addresses, temporary directories, and synthetic credentials. The integration and browser tests need `openssl`.

The browser tests use `TING_TEST_CHROME` if set, then the revision pinned by `playwright-core`, then `/usr/bin/google-chrome`. To install the pinned one without root access, run `npx playwright-core install chromium`. With `CI` set, the system Chrome is never used. `npm run test:tools` checks the browser and `openssl`.

`deploy/` holds the systemd unit, its drop-in for a history volume, and the environment file of the [deployment guide](docs/deployment.md).

`server/` is the Node server that owns the mount path, authentication, and API. `app/` and `components/` are the Next.js console. `shared/mount.ts` is the only place that parses public URLs and prefixes. `server/egress.ts` is the only place that opens outgoing connections. `server/accounts/` holds the sign-in, renewal, and quotas of accounts; the release has no adapter for any vendor, and `vendors.ts` says why. `server/credential-guard.ts` keeps provider credentials out of errors and answers. `server/inference/` holds one file per protocol: same-protocol traffic is passed through, `core.ts` defines the small subset used to translate between protocols, and `combo.ts` decides whether another model is tried. `server/modifier-rules.ts` defines what a context modifier rule is. `server/inference/usage.ts` reads token counts from provider answers and `server/cost.ts` prices them. `server/history/` stores usage and logs in threads of its own; `redact.ts` there decides what a detail log may contain.

Next.js is built with `assetPrefix: "."`, so assets load relative to the current page. This requires every console page to be exactly one path segment below the mount root; use query parameters for detail views, as `keys?status=revoked` does. Navigation uses full page loads instead of client-side transitions.

## Credits

The idea was informed by [9router](https://github.com/decolua/9router) and [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). No code from either project is included.

## License

[MIT](LICENSE)
