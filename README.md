# ting-router

A self-hosted AI router with an admin console whose public address can change at runtime.

**Status: foundation release.** Admin access, API key management, the public base URL, and backup work. Provider connections and inference endpoints are not built yet; the console marks those pages "Planned".

## Requirements

- Node.js 24 LTS (24.12 or newer)
- A test browser and `openssl`, only to run the browser tests (see [Development](#development))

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
| `TING_DATA_DIR` | `./data` | Directory of the SQLite database |

The default listens on every interface over plain HTTP. Remote visitors on that port see only a page that explains how to connect; sign-in, setup, and admin sessions are refused there. On a VPS, `TING_HOST=127.0.0.1` closes the port to them entirely.

## Where admin access works

Passwords, bootstrap tokens, and admin sessions are accepted on two paths only:

| Path | Conditions |
| --- | --- |
| Local browser or SSH tunnel to `TING_PORT` | Both socket ends are loopback; the address opened is `127.0.0.1`, `localhost`, or `[::1]` with the server's port, or a configured loopback public URL; and the request carries no proxy header. |
| TLS reverse proxy to `TING_TLS_PROXY_PORT` | The proxy runs on the same machine and network namespace and sends exactly `X-Forwarded-Proto: https`; an HTTPS public base URL is configured. |

State changes also need an `Origin` header that matches that path exactly. On `TING_PORT`, proxy headers can only remove trust. `Host`, `Forwarded`, and other `X-Forwarded-*` headers never add trust or change URLs.

What this means for deployment:

- **Send only HTTPS traffic to `TING_TLS_PROXY_PORT`,** and make the proxy overwrite `X-Forwarded-Proto`. The server cannot check the proxy's claim. Any local process can make the same claim, so local users must be trusted.
- **Never point a proxy at `TING_PORT`.** A proxy that rewrites `Host` and adds no headers looks like a local browser to the server. The console then refuses to send credentials from an unencrypted page, but that check runs in the browser and cannot stop someone who modifies traffic.
- A proxy on another machine or in a separate container network cannot provide admin access, because the listener is on loopback only. Run it on the same host or share the network namespace.
- Direct access from a LAN over plain HTTP cannot be used for administration.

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

Run CLI commands as the same user and with the same `TING_DATA_DIR` as the server.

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

## API keys

At most 1,000 active or disabled keys can exist; revoked keys do not count. When the limit is reached, revoke an old key before creating its replacement. The 200 most recently revoked keys stay listed; older entries are deleted. A deleted entry is refused exactly like a revoked one.

## Backup and restore

Do not copy the database file while the server runs; recent changes live in a separate WAL file. Use:

```sh
npm run admin -- backup /path/to/ting-backup.db
npm run admin -- restore /path/to/ting-backup.db --accept-credential-rollback
```

Both work while the server runs. Backups contain settings, the password hash, and key digests, so store them privately. They omit sessions and bootstrap tokens.

**Restore rolls credentials back to the time of the backup.** API keys revoked or disabled since then work again, keys created since then stop working, and an older admin password returns. The flag confirms that you accept this. If you changed the password or revoked keys because they leaked, change the password and revoke those keys again immediately after the restore. To avoid any gap, stop the server, restore, and start it with `TING_HOST=127.0.0.1` and no TLS proxy port until that is done.

How restore protects current data:

- The backup is checked first: application ID, schema version, every table and index, SQLite integrity and constraints, foreign keys, password hash format, key digests, and the public URL. A rejected file changes nothing.
- Restore then takes SQLite's write lock, saves the current data as `ting.db.before-restore-<time>`, and replaces the contents in one transaction. Other writers, including a running server, wait until it finishes, so no confirmed change can fall between the saved copy and the replacement. The server gives up on a write after 5 seconds and reports an error.
- All sessions and bootstrap tokens are removed.
- The data directory is created if it does not exist.

Delete the saved copy when you no longer need it; it contains the replaced password hash and key digests.

The server also checks its own database at startup and refuses one with a foreign, changed, or damaged structure. To recover, move `ting.db`, `ting.db-wal`, and `ting.db-shm` away together, then restore a backup.

## Security notes

- Passwords are hashed with scrypt after Unicode NFKC normalization. Length (12 to 256 characters) and the "must differ" rule apply to the normalized form. Sessions, bootstrap tokens, and API keys are stored only as SHA-256 digests of 256-bit random values.
- Sessions end after 12 hours, or 2 hours without use. A password change ends all others.
- Inference API keys never grant admin access.
- Sign-in attempts are limited per network address and overall. Behind a proxy all visitors share one address, so an attacker can delay sign-in on the public address. `/setup` has separate limits.

## Development

`npm run check` runs lint, type checks, unit and integration tests, the production build, and the browser tests. Tests use loopback addresses, temporary directories, and synthetic credentials.

The browser tests use `TING_TEST_CHROME` if set, then the revision pinned by `playwright-core`, then `/usr/bin/google-chrome`. To install the pinned one without root access, run `npx playwright-core install chromium`. With `CI` set, the system Chrome is never used. `npm run test:tools` checks the browser and `openssl`.

`server/` is the Node server that owns the mount path, authentication, and API. `app/` and `components/` are the Next.js console. `shared/mount.ts` is the only place that parses public URLs and prefixes.

Next.js is built with `assetPrefix: "."`, so assets load relative to the current page. This requires every console page to be exactly one path segment below the mount root; use query parameters for detail views, as `keys?status=revoked` does. Navigation uses full page loads instead of client-side transitions.

## Credits

The idea was informed by [9router](https://github.com/decolua/9router) and [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI). No code from either project is included.

## License

[MIT](LICENSE)
