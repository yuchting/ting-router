# Deployment

One Linux machine with systemd, a TLS reverse proxy on the same machine, and one ting-router process. For a single user without root there is [`sop.sh`](../README.md#one-user-one-command) instead. Other setups can work, but only the parts listed under [What was tested](#what-was-tested) were checked.

## Before you begin

| You need | Why |
| --- | --- |
| Node.js 24.12 or newer at `/usr/bin/node` | Change `ExecStart=` if it is elsewhere. With `ProtectHome=yes`, a Node.js below `/home` cannot be used. |
| A domain name and a certificate | ting-router does not encrypt and does not obtain certificates. Without TLS, passwords, keys, and prompts are [readable on the network](../README.md#network-access-and-encryption). |
| nginx or Caddy on the same machine | The service listens on `127.0.0.1` only, and the way from the proxy is not encrypted. |
| Trusted local users | See [Ports](#ports). |
| 2 GB of memory for the process, and disk space for the history | See [Limits](providers.md#limits) and [Disk space](usage.md#disk-space). |
| Provider API keys or supported OAuth accounts | Connect API-key providers on the Providers page, or sign in via [Accounts and quotas](accounts.md) (unofficial subscription routes carry vendor risk). |

## How to use the commands

- **Each block ends with a line that begins with `OK:`. If it does not appear, the block stopped at a failed step. Stop there too.** Do not go on with the next block. The blocks print each command after a `+`, so the last one shows where it stopped.
- Run the blocks as one administrator with `sudo`, always the same one, in `sh` or `bash`. That user owns `/opt/ting-router`. Do not use `ting-router` or root.
- Replace the values in capital letters, such as `FULL_COMMIT_SHA`. The blocks refuse them as they are.
- The blocks read the data paths from `/etc/ting-router.env`. Keep that file to plain `NAME=value` lines, and its paths absolute: a relative one would point into the release directory. Its sample is `deploy/ting-router.systemd.env`. `deploy/.env_example` is only for running from a checkout; do not install it here.

## Install

Each release gets a directory of its own, named after its commit. `current` points to the one in use.

### Prepare a release

**Choose the revision yourself, and get its full commit SHA from a source that you trust,** such as a release note or your own review. There are no published release tags yet. Once there are, look up the commit of a tag with `git ls-remote https://github.com/yuchting/ting-router.git 'refs/tags/TAG' 'refs/tags/TAG^{}'` (if there are two lines, the one with `^{}` counts), and compare it with the announced one. A tag can be moved, a commit SHA cannot. Never build "the newest state" of a branch.

This block does not touch the service, its data, or `current`. An upgrade can therefore be prepared while the old release runs. It needs a free port 19175 for a trial start with empty data.

```sh
# Prepare a release.
REVISION=FULL_COMMIT_SHA
(
set -eux
umask 022
test "${#REVISION}" = 40
printf '%s\n' "$REVISION" | grep -Eqx '[0-9a-f]{40}'
cd /opt/ting-router
mkdir "$REVISION"
git clone --no-checkout https://github.com/yuchting/ting-router.git "$REVISION"
cd "$REVISION"
git checkout --detach "$REVISION"
test "$(git rev-parse HEAD)" = "$REVISION"
npm ci
npm run build
test -z "$(git status --porcelain)"
trial=$(mktemp -d)
env -i NODE_ENV=production TING_HOST=127.0.0.1 TING_PORT=19175 TING_DATA_DIR="$trial" /usr/bin/node server/main.ts > "$trial/log" 2>&1 &
pid=$!
trap 'kill "$pid" 2> /dev/null || true; wait "$pid" || true; rm -rf "$trial"' EXIT
until grep -q 'is listening on' "$trial/log"; do sleep 1; kill -0 "$pid"; done
curl -fsS -o /dev/null http://127.0.0.1:19175/login
cp .next/BUILD_ID "../$REVISION.prepared"
echo "OK: prepared $REVISION, build $(cat .next/BUILD_ID)"
)
```

The file `FULL_COMMIT_SHA.prepared` says that the directory is complete. Without it, the release cannot be activated. After a failure, delete the new directory and begin again. An existing directory is never reused.

### First installation

1. Create the directory with `sudo install -d -o "$USER" /opt/ting-router`, and [prepare a release](#prepare-a-release).
2. Create the service user, and install the [environment file](../deploy/ting-router.systemd.env) and the [unit](../deploy/ting-router.service). The block refuses if there is an installation already; then [upgrade](#upgrade) it.

```sh
# Install the service.
REVISION=FULL_COMMIT_SHA
(
set -eux
cd "/opt/ting-router/$REVISION"
test "$(git rev-parse HEAD)" = "$REVISION"
cmp .next/BUILD_ID "../$REVISION.prepared"
test ! -e /opt/ting-router/current
id ting-router || sudo useradd --system --home-dir /var/lib/ting-router --shell /usr/sbin/nologin ting-router
sudo install -m 0644 deploy/ting-router.systemd.env /etc/ting-router.env
sudo install -m 0644 deploy/ting-router.service /etc/systemd/system/ting-router.service
sudo systemctl daemon-reload
ln -sT "/opt/ting-router/$REVISION" /opt/ting-router/current
sudo systemctl enable ting-router
echo "OK: installed, not started"
)
```

3. [Start and check](#start-and-check) it with an empty `BASE_PATH`.
4. Set the public address. This is optional, but then nobody can use another one for the first setup:

   ```sh
   cd /opt/ting-router/current
   sudo -u ting-router /usr/bin/node --env-file=/etc/ting-router.env server/cli.ts set-public-url https://example.com/ting
   ```

5. Configure the [proxy](../README.md#https-with-a-reverse-proxy), then open `https://example.com/ting/` at once. Enter the first login password `123456`, which the page shows, and a new password. **Until then, everybody who can open the address can do that and take over the instance.** To be the first for certain, do it before the ingress is open, at `/setup` through an SSH tunnel to `TING_PORT`.

**Admin commands.** Always run them as in step 4: as the service user, from the release directory, and with the environment file. `/usr/bin/node --env-file=/etc/ting-router.env server/cli.ts` does the same as `npm run admin --`, but with the settings of the service. Without the file, a command would look for `./data`. Variables that are already set in the shell win over the file. A lost admin password is removed with `reset-admin-password --confirm`, also while the service runs, and only by the release that has opened the database; [set a new one at once](../README.md#reset-the-admin-password). `sop.sh`, which the help of the login page names, is not for this kind of installation.

## Ports

| Port | Reachable from | Who may use it |
| --- | --- | --- |
| `TING_PORT`, 9175 | this machine, with `TING_HOST=127.0.0.1` | the TLS proxy, SSH tunnels, and local clients |
| `TING_TLS_PROXY_PORT`, off, for example 9176 | this machine, always | only a TLS proxy that sends `X-Forwarded-Proto: https`. [Optional](../README.md#the-extra-listener-for-tls-proxies) |

- **The port speaks plain HTTP.** With another `TING_HOST`, the network can reach it without encryption, past the TLS proxy. [Plain HTTP in a LAN](../README.md#plain-http-in-a-lan) is a different setup from this one.
- Installations whose proxy uses `TING_TLS_PROXY_PORT` keep working as they are. Keep that line in `/etc/ting-router.env`, or change the proxy to `TING_PORT` first.
- **Whoever listens on the port of the proxy gets the passwords, keys, and prompts that the proxy forwards.** While ting-router is stopped, any local user can open that port. Local users must therefore be trusted. If they are not, use a machine of its own.
- If a port is taken, the server prints `Cannot listen on ...` and ends with status 1. systemd tries again every 5 seconds. Find the owner with `ss -ltnp` before you do anything else.
- Run one server per data directory. A second one needs its own ports and its own `TING_DATA_DIR`.

## Start and check

Use this after every installation, upgrade, rollback, and change of the unit, **while the ingress is still closed**. `REVISION` is the release that must be running. `BASE_PATH` is the path of the public URL, such as `/ting`, and empty for a domain root or a new installation.

A page that answers does not prove that usage can be stored: ting-router goes on serving when the history fails. The block therefore sends one request with an invalid synthetic key. It reaches no provider. The server has to record it, and the block has to find that new record in the history file that the environment file names.

```sh
# Start and check.
REVISION=FULL_COMMIT_SHA
BASE_PATH=/ting
(
set -eux
. /etc/ting-router.env
sudo systemctl start ting-router
curl -fsS --retry 30 --retry-delay 1 --retry-connrefused -o /dev/null "http://127.0.0.1:$TING_PORT$BASE_PATH/login"
if [ -n "${TING_TLS_PROXY_PORT:-}" ]; then curl -fsS -o /dev/null -H 'X-Forwarded-Proto: https' "http://127.0.0.1:$TING_TLS_PROXY_PORT$BASE_PATH/login"; fi
pid=$(systemctl show --property=MainPID --value ting-router)
test "$(sudo readlink "/proc/$pid/cwd")" = "/opt/ting-router/$REVISION"
sudo -u ting-router env BASE_PATH="$BASE_PATH" /usr/bin/node --env-file=/etc/ting-router.env --input-type=module - <<'EOF'
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
const { TING_PORT, TING_DATA_DIR, TING_HISTORY_DIR = TING_DATA_DIR, BASE_PATH } = process.env;
const file = `${TING_HISTORY_DIR}/history.db`;
const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
const last = Number(db.prepare("SELECT coalesce(max(id), 0) AS id FROM requests").get().id);
const answer = await fetch(`http://127.0.0.1:${TING_PORT}${BASE_PATH}/v1/chat/completions`, {
  method: "POST",
  headers: { authorization: "Bearer deployment-check", "content-type": "application/json" },
  body: "{}",
});
if (answer.status !== 401) throw new Error(`Expected status 401, got ${answer.status}.`);
const find = db.prepare("SELECT 1 FROM requests WHERE id > ? AND key_id IS NULL AND code = 'invalid_api_key'");
let found;
for (let i = 0; i < 100 && !(found = find.get(last)); i++) await delay(100);
if (!found) throw new Error(`HISTORY FAILED: the request was not recorded in ${file}. Keep the ingress closed.`);
console.log(`The history was written and read: ${file}`);
EOF
test "$(systemctl show --property=MainPID --value ting-router)" = "$pid"
echo "OK: $REVISION runs and records usage"
)
```

**Without the `OK:` line, the deployment has failed. Keep the ingress closed, also if every page works.** Look at `journalctl -u ting-router` and at the storage state on the Settings page.

Then check what needs a sign-in, through an SSH tunnel to `TING_PORT`: the Settings page shows the storage as working and the expected outgoing proxy, the Usage page lists the refused request, and a model test on the Providers page succeeds.

### Close and open the ingress

Closing means that the TLS proxy answers itself and forwards nothing. In nginx, replace the content of the `location` with `return 503;`; in Caddy, replace the `reverse_proxy` line with `respond @ting 503`. Reload the proxy, and make sure that `curl -sS -o /dev/null -w '%{http_code}\n' https://example.com/ting/login` prints 503.

**Close it before the service is stopped.** Otherwise the proxy forwards passwords and keys to whoever opens its port in the meantime. Local clients of `TING_PORT` have to stop too.

**Open it only after "Start and check" ended with `OK:` and the checks with a sign-in succeeded.** Restore the rule, reload the proxy, and check from outside:

```sh
systemctl status ting-router
ss -ltnp | grep -E '9175|9176'
curl -sS -o /dev/null -w '%{http_code}\n' https://example.com/ting/login
curl -sS https://example.com/ting/v1/models
```

Expected: 9175, and 9176 if it is in use, on `127.0.0.1` only, status 200, and an error with the code `invalid_api_key`. The code `insecure_transport` comes only from the optional port 9176: the proxy does not send `X-Forwarded-Proto: https`, or no public HTTPS address is set. If signing in fails with `origin_rejected`, the public address differs from the one in the browser.

nginx can keep a large request body in a temporary file until it was forwarded.

## Upgrade

The first start of a newer release can upgrade `ting.db` and `history.db`. **There is no way back for an upgraded file:** older releases refuse it with `Database schema ... is newer than this release supports`. Only a recovery point leads back.

1. [Prepare](#prepare-a-release) the new release while the old one runs. Compare its `deploy/` files with the installed ones, and note what has to change.
2. [Close the ingress](#close-and-open-the-ingress).
3. [Stop and save](#stop-and-save). If this fails, nothing was changed: [start and check](#start-and-check) the old release, open the ingress, and find the reason.
4. [Activate](#activate) the new release.
5. [Start and check](#start-and-check) it. If this fails, go to [Rollback](#rollback).
6. [Open the ingress](#close-and-open-the-ingress).

Do not restart the machine between steps 3 and 5: the service would start by itself.

### Stop and save

The block stops the service first, so that nothing changes after the recovery point. Then it creates **a new private directory for each run**. It never writes to an earlier one.

| File | Content |
| --- | --- |
| `ting.db` | backup of the main database, by the release in use |
| `provider.key` | the key file of the same moment, if there is one |
| `usage.db` | usage records, unless skipped |
| `manifest` | release, time, schema versions, and whether usage was saved |
| `SHA256SUMS` | written last. **A directory without it is incomplete and must not be used** |

The backup is also restored on trial into an empty directory, which shows whether the key file belongs to it.

`USAGE=skip` leaves out the usage records. Choose it only if there is no `history.db` yet, or if it is damaged and you accept that this recovery point has no usage.

```sh
# Stop and save.
USAGE=save
(
set -eux
sudo systemctl stop ting-router
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
cd /opt/ting-router/current
sudo -u ting-router env USAGE="$USAGE" RELEASE="$(readlink -f /opt/ting-router/current)" sh -eux <<'EOF'
umask 077
. /etc/ting-router.env
key=${TING_KEY_FILE:-$TING_DATA_DIR/provider.key}
admin() { /usr/bin/node --env-file=/etc/ting-router.env server/cli.ts "$@" < /dev/null; }
schema() { /usr/bin/node -e 'const { DatabaseSync } = process.getBuiltinModule("node:sqlite"); console.log(new DatabaseSync(process.argv[1], { readOnly: true }).prepare("PRAGMA user_version").get().user_version)' "$1"; }
mkdir -p "$TING_DATA_DIR/maintenance"
set=$(mktemp -d "$TING_DATA_DIR/maintenance/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
echo "Saving to $set"
admin backup "$set/ting.db"
if [ -e "$key" ]; then
  cp "$key" "$set/provider.key"
  cmp "$key" "$set/provider.key"
fi
case $USAGE in
  save) admin backup-usage "$set/usage.db"; history_schema=$(schema "$set/usage.db");;
  skip) history_schema=skipped;;
  *) echo "USAGE must be save or skip" >&2; exit 1;;
esac
mkdir "$set/trial"
if ! env TING_DATA_DIR="$set/trial" TING_KEY_FILE="$set/provider.key" /usr/bin/node --env-file=/etc/ting-router.env server/cli.ts restore "$set/ting.db" --accept-credential-rollback < /dev/null > "$set/trial/log" 2>&1 || grep -q 'cannot be decrypted' "$set/trial/log"; then
  echo "The backup cannot be used with the key file:" >&2
  cat "$set/trial/log" >&2
  exit 1
fi
rm -r "$set/trial"
schema=$(schema "$set/ting.db")
printf 'release=%s\ncreated=%s\nschema=%s\nhistory_schema=%s\n' "$RELEASE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$schema" "$history_schema" > "$set/manifest"
test -z "$(find "$set" -perm /077)"
cd "$set"
sums=$(sha256sum -- *)
printf '%s\n' "$sums" > SHA256SUMS
sync
echo "OK: SET=$set"
EOF
)
```

Note the directory. The next blocks need it as `SET`, and a rollback may need it much later.

The directory holds the key together with what it encrypts. That adds no risk on this machine, where both are next to each other anyway. **When you copy a recovery point elsewhere, keep `provider.key` apart from `ting.db`,** labeled with the name of the directory. Never put either into Git, a ticket, or a log, and do not print the key. Delete old directories yourself when you no longer need them.

### Activate

The block changes only the link `current`. It refuses if the service runs, if the release is not completely prepared, or if `SET` is damaged, belongs to another release than the one in use, or is older than the last change of `ting.db` or `history.db`. The link is replaced in one step, so it always points to a complete release.

```sh
# Activate.
REVISION=FULL_COMMIT_SHA
SET=/var/lib/ting-router/maintenance/DIRECTORY
(
set -eux
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
cd "/opt/ting-router/$REVISION"
test "$(git rev-parse HEAD)" = "$REVISION"
test -z "$(git status --porcelain)"
cmp .next/BUILD_ID "../$REVISION.prepared"
sudo -u ting-router env SET="$SET" RELEASE="$(readlink -f /opt/ting-router/current)" sh -eux <<'EOF'
. /etc/ting-router.env
cd "$SET"
sha256sum --check --strict --quiet SHA256SUMS
grep -qxF "release=$RELEASE" manifest
history=${TING_HISTORY_DIR:-$TING_DATA_DIR}/history.db
for file in "$TING_DATA_DIR/ting.db" "$TING_DATA_DIR/ting.db-wal" "$history" "$history-wal"; do test ! "$file" -nt SHA256SUMS; done
EOF
ln -sfT "/opt/ting-router/$REVISION" /opt/ting-router/current.next
mv -T /opt/ting-router/current.next /opt/ting-router/current
echo "OK: activated $REVISION, not started"
)
```

Now install changed `deploy/` files, if there are any, and run `sudo systemctl daemon-reload`.

## Rollback

**First find out whether the old release is from before HTTP ingress.** Those are commit `390df25` and everything older. In their `deploy/ting-router.env`, the line `TING_TLS_PROXY_PORT=9176` is active; in the systemd sample of newer releases it is turned off with a `#`.

- **Both releases are newer:** the public URL and `/etc/ting-router.env` fit both. Leave them as they are, also an `http://` LAN address, and skip what is marked "before HTTP ingress" below. Only a rollback to another schema brings back the public URL of its recovery point; compare that one with the proxy.
- **The old one is from before HTTP ingress:** it needs its old settings back, with the same schema and with another one. Read [Return to a release from before HTTP ingress](#return-to-a-release-from-before-http-ingress) before you begin.

**Then, whatever the answer was, find out whether the old release accepts a proxy that removes the prefix.** Commit `ab9ef71` and everything older do not. This prints `keep the prefix` for them:

```sh
grep -q x-forwarded-prefix /opt/ting-router/FULL_COMMIT_SHA/server/http-boundary.ts || echo "keep the prefix"
```

If it does, and your proxy rule removes the prefix, [change the rule](#return-to-a-release-that-needs-the-prefix) before you open the ingress.

Then:

1. [Close the ingress](#close-and-open-the-ingress).
2. *Before HTTP ingress only:* while the newer release still runs, [set the old HTTPS public URL](#return-to-a-release-from-before-http-ingress). The recovery point of the next step then fits the old release too. If the newer release no longer works, go on; the URL is set later.
3. Run [Stop and save](#stop-and-save) again. It makes a new recovery point of the present state and does not touch the one from before the upgrade. If it fails because the new state is damaged, go on with [another schema](#rollback-to-another-schema), which keeps the files themselves.
4. Compare `schema=` and `history_schema=` in the two manifests:

   ```sh
   sudo -u ting-router sh -c 'grep schema= /var/lib/ting-router/maintenance/*/manifest'
   ```

5. If `schema=` is the same, follow [the same schema](#rollback-with-the-same-schema), otherwise [another schema](#rollback-to-another-schema). If only `history_schema=` differs, follow the first one, and [set the history aside](#set-the-history-aside) before the start, with the recovery point from before the upgrade.

### Return to a release that needs the prefix

Releases without support for `X-Forwarded-Prefix` find their pages and API only below the prefix of the public URL. Behind a rule that removes it, the console and all API clients get `404`, although "Start and check" ends with `OK:`, because that one does not use the proxy. This has nothing to do with HTTP or HTTPS, and no rollback block changes the proxy.

1. While the ingress is closed, replace the rule by one that **keeps the path**. For nginx, that is `proxy_pass http://127.0.0.1:9175;` without a slash or path at the end, in `location /ting/`, as in the [first example of the README](../README.md#https-with-a-reverse-proxy), with your prefix. Remove the `proxy_redirect` lines and every `rewrite` that belonged to the old rule, and replace an old `location = /ting` by the one of the example. nginx answers that one itself, so it does not depend on the release. The additional headers of the example do no harm, and the same rule fits newer releases, so it can stay after the next upgrade. *Before HTTP ingress only:* use the [rule for those releases](#return-to-a-release-from-before-http-ingress) instead, which keeps the path too.
2. The public URL must be set, with the prefix: these releases do not learn it from the proxy. Set it with `set-public-url` as an [admin command](#first-installation) if `/ting/login` on `TING_PORT` is answered with `404`.
3. Open the new rule for this machine only: add `allow 127.0.0.1; deny all;` to `location /ting/`, and reload the proxy. Then run this on the server. If the name does not lead to this machine from here, add `--resolve example.com:443:127.0.0.1` to each `curl`.

```sh
# Check through the proxy.
PUBLIC_URL=https://example.com/ting
(
set -eux
test "$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "$PUBLIC_URL/")" = "303 $PUBLIC_URL/login"
test "$(curl -sS -o /dev/null -w '%{http_code}' "$PUBLIC_URL/login")" = 200
curl -sS "$PUBLIC_URL/api/session" | grep -q '"initialized":true'
curl -sS "$PUBLIC_URL/v1/models" | grep -q invalid_api_key
test "$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$PUBLIC_URL/v1/messages")" = 401
echo "OK: the console, the admin API and the inference API answer through the proxy"
)
```

4. Remove `allow` and `deny` again when you [open the ingress](#close-and-open-the-ingress), and sign in once through the public address.

### Return to a release from before HTTP ingress

These releases accept passwords and API keys from a proxy only on `TING_TLS_PROXY_PORT`, and only with an HTTPS public URL. They have no plain HTTP for a LAN.

- **They cannot use a saved `http://` LAN address.** They start, but treat it as if no public URL were set: the prefix answers 404, and access through the proxy is refused.
- **They refuse a backup that contains one,** and cannot make one from such data. Both end with `The database content is invalid: public base URL.` A recovery point that the newer release made with a LAN address is therefore no way back to them.
- A recovery point holds the public URL, but neither `/etc/ting-router.env` nor the proxy rule. No rollback block restores those two.

**Restore all three settings while the ingress is closed, before you open it or check anything through the public address:**

| Setting | Value for the old release | When |
| --- | --- | --- |
| Public URL | the earlier `https://` address **with its original prefix**, such as `https://example.com/ting` | before "Stop and save", or once the old release is activated and before its start |
| `/etc/ting-router.env` | the earlier `TING_TLS_PROXY_PORT`, such as `9176`, and `TING_HOST=127.0.0.1`. Without `TING_HOST`, these releases listen on every interface | before the start of the old release |
| Proxy rule | HTTPS to `TING_TLS_PROXY_PORT`, not to `TING_PORT`, with the path unchanged and `X-Forwarded-Proto` overwritten with `https` | prepare it now, and use it only when the ingress is opened |

**Public URL.** Run this from `/opt/ting-router/current`, like every [admin command](#first-installation): `sudo -u ting-router /usr/bin/node --env-file=/etc/ting-router.env server/cli.ts set-public-url https://example.com/ting`. It works with the newer release and, after "Activate" or "Restore the old release", with the old one, also if a LAN address is saved. Do not run it between "Stop and save" and "Activate": the recovery point would be older than `ting.db`, and "Activate" would refuse it. Do not use `reset-public-url` of the old release instead. It reports success, but leaves a saved LAN address in the file, and backups go on failing.

**Environment file.** Edit the lines in place. The sample of the old release would remove your own settings, such as `TING_HISTORY_DIR`.

**Proxy rule.** Best is the one that you used with the old release. Otherwise, with your prefix and port, for nginx inside the `server` block that listens with `ssl`:

```nginx
location /ting/ {
    proxy_pass http://127.0.0.1:9176;           # TING_TLS_PROXY_PORT; no trailing slash: keep the path
    proxy_set_header X-Forwarded-Proto https;   # replaces what the client sent
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_read_timeout 1h;
    client_max_body_size 16m;
}
```

For Caddy, inside an HTTPS site block:

```caddy
@ting path /ting /ting/*
reverse_proxy @ting 127.0.0.1:9176 {
    header_up X-Forwarded-Proto https
}
```

Use these rules only where the client connection is HTTPS, because they always claim it. Never point the proxy of an old release at `TING_PORT`: a proxy that adds no headers looks like a local browser there.

**Check it before you open the ingress.** "Start and check" can end with `OK:` although these settings are wrong. After it, run this on the server, with your port and prefix: `curl -sS -H 'X-Forwarded-Proto: https' http://127.0.0.1:9176/ting/v1/models`. The code must be `invalid_api_key`. `insecure_transport` means that no HTTPS public URL is in effect, `not_found` that the prefix is wrong or the URL is not usable, and a refused connection that `TING_TLS_PROXY_PORT` is not set.

Clients that used the LAN address have to change to the HTTPS address, or to an SSH tunnel.

### Rollback with the same schema

The old release reads the present files. No data is restored, so nothing is lost. That includes the public URL: a LAN address that the newer release saved is still there.

1. [Activate](#activate) with the **old** release as `REVISION` and the **new** recovery point as `SET`.
2. *Before HTTP ingress only:* [restore the old settings](#return-to-a-release-from-before-http-ingress). Set the public URL now if that was not done before "Stop and save", and correct `/etc/ting-router.env`.
3. [Start and check](#start-and-check) the old release, with the prefix of its public URL as `BASE_PATH`. The rollback is not finished before that. *Before HTTP ingress only:* check the port for the proxy too, as described there.
4. If the old release [needs the prefix](#return-to-a-release-that-needs-the-prefix), change the proxy rule and check through the proxy.
5. [Open the ingress](#close-and-open-the-ingress). *Before HTTP ingress only:* with the old proxy rule, not the one that was closed.

### Rollback to another schema

This returns `ting.db` to the recovery point from before the upgrade. **It also rolls credentials back, and what was changed since then is lost:**

- API keys that were revoked since then work again, and an earlier admin password returns.
- API keys, providers, Combos, prices, client sessions, and passwords that were added or changed since then are gone.
- Provider credentials are the earlier ones. If you replaced one at the provider in the meantime, enter the new one again.
- The outgoing proxy, or its absence, is the earlier one.
- The public URL is the earlier one too. `/etc/ting-router.env` and the proxy rule are not changed.

Usage stays, because it is in `history.db`. Read [Backup and restore](../README.md#backup-and-restore) too.

1. Restore with the old release, which `SET` must belong to. The block moves the upgraded `ting.db` with `ting.db-wal` and `ting.db-shm` into a new quarantine directory. It deletes and overwrites nothing. `history.db` and the key file in use stay where they are; the quarantine gets a copy of the key.

```sh
# Restore the old release.
REVISION=FULL_COMMIT_SHA
SET=/var/lib/ting-router/maintenance/DIRECTORY
(
set -eux
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
cd "/opt/ting-router/$REVISION"
test "$(git rev-parse HEAD)" = "$REVISION"
test -z "$(git status --porcelain)"
cmp .next/BUILD_ID "../$REVISION.prepared"
sudo -u ting-router env SET="$SET" RELEASE="$PWD" sh -eux <<'EOF'
umask 077
. /etc/ting-router.env
key=${TING_KEY_FILE:-$TING_DATA_DIR/provider.key}
(cd "$SET"; sha256sum --check --strict --quiet SHA256SUMS)
grep -qxF "release=$RELEASE" "$SET/manifest"
quarantine=$(mktemp -d "$TING_DATA_DIR/maintenance/quarantine-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
echo "Quarantine: $quarantine"
if [ -e "$key" ]; then cp -p "$key" "$quarantine/provider.key"; fi
for file in ting.db ting.db-wal ting.db-shm; do
  if [ -e "$TING_DATA_DIR/$file" ]; then mv "$TING_DATA_DIR/$file" "$quarantine/"; fi
done
/usr/bin/node --env-file=/etc/ting-router.env server/cli.ts restore "$SET/ting.db" --accept-credential-rollback < /dev/null
EOF
ln -sfT "/opt/ting-router/$REVISION" /opt/ting-router/current.next
mv -T /opt/ting-router/current.next /opt/ting-router/current
echo "OK: restored and activated $REVISION, not started"
)
```

If it stops after the line `Quarantine:`, do not start any release. Find the reason and run the block again; it uses another quarantine directory.

2. **Only if the restore said that the credentials cannot be decrypted,** return to the key of the recovery point. Credentials that were entered with the newer key can then only be read with the quarantined files.

```sh
# Return to the earlier provider key.
SET=/var/lib/ting-router/maintenance/DIRECTORY
(
set -eux
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
sudo -u ting-router env SET="$SET" sh -eux <<'EOF'
umask 077
. /etc/ting-router.env
key=${TING_KEY_FILE:-$TING_DATA_DIR/provider.key}
(cd "$SET"; sha256sum --check --strict --quiet SHA256SUMS)
test -f "$SET/provider.key"
quarantine=$(mktemp -d "$TING_DATA_DIR/maintenance/quarantine-key-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
if [ -e "$key" ]; then mv "$key" "$quarantine/provider.key"; fi
cp "$SET/provider.key" "$key"
cmp "$SET/provider.key" "$key"
echo "OK: earlier key in place, the other one is in $quarantine"
EOF
)
```

3. If `history_schema=` differs too, [set the history aside](#set-the-history-aside).
4. Install the unit files of the old release if they differ, and run `sudo systemctl daemon-reload`. Do not replace `/etc/ting-router.env` with the sample; change single lines.
5. *Before HTTP ingress only:* [restore the old settings](#return-to-a-release-from-before-http-ingress). A recovery point that the old release made itself never contains a LAN address, but its public URL can be missing or out of date. Set the HTTPS address that the proxy serves now, and correct `/etc/ting-router.env`.
6. [Start and check](#start-and-check) the old release, with the prefix of its public URL as `BASE_PATH`. *Before HTTP ingress only:* check the port for the proxy too, as described there.
7. **Before you open the ingress,** sign in through the SSH tunnel. Check the outgoing proxy, change the password, and revoke keys again if they were withdrawn for a reason. Nobody is signed in after a restore. The sign-ins of [accounts](accounts.md) are never in a backup.
8. If the old release [needs the prefix](#return-to-a-release-that-needs-the-prefix), change the proxy rule and check through the proxy.
9. [Open the ingress](#close-and-open-the-ingress). *Before HTTP ingress only:* with the old proxy rule, not the one that was closed.

The quarantined files belong to the newer release. Keep them until you are sure that nothing in them is needed.

### Set the history aside

Optional, and separate from the rollback of `ting.db`. Do it only if the old release cannot read `history.db`, or if the file is damaged. The service must be stopped, and `current` must be the release that will use the new file.

The block moves `history.db` with everything that belongs to it into a new quarantine directory on the same volume, then creates a new file from the usage records of `SET`. Usage since the recovery point, details, the console log, and the history settings are then only in the quarantine. In the new file, detail logs are off.

```sh
# Set the history aside.
SET=/var/lib/ting-router/maintenance/DIRECTORY
(
set -eux
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
cd /opt/ting-router/current
sudo -u ting-router env SET="$SET" sh -eux <<'EOF'
umask 077
. /etc/ting-router.env
history=${TING_HISTORY_DIR:-$TING_DATA_DIR}
(cd "$SET"; sha256sum --check --strict --quiet SHA256SUMS)
test -f "$SET/usage.db"
quarantine=$(mktemp -d "$history/quarantine-history-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
echo "Quarantine: $quarantine"
for file in "$history"/history.db "$history"/history.db-* "$history"/history.db.*; do
  if [ -e "$file" ]; then mv "$file" "$quarantine/"; fi
done
/usr/bin/node --env-file=/etc/ting-router.env server/cli.ts restore-usage "$SET/usage.db" < /dev/null
echo "OK: new history with the usage of the recovery point"
EOF
)
```

If the recovery point has no `usage.db`, move the files by hand in the same way. The server creates a new file at the start.

## History on its own volume

[Disk space](usage.md#disk-space) explains why. The unit allows writes to `/var/lib/ting-router` only, so a history elsewhere needs the drop-in [`history-volume.conf`](../deploy/history-volume.conf). Do not weaken `ProtectSystem=` instead. The example uses a volume mounted at `/srv/ting-history` and the directory `ting-router` in it. For other paths, change the drop-in and `TING_HISTORY_DIR` together. The path must be absolute, and not below `/home`, `/root`, `/run/user`, `/tmp`, or `/var/tmp`, which the unit hides.

The drop-in lets the service start only if the volume is mounted and `TING_HISTORY_DIR` has the expected value. Without these checks, a missing mount or setting would silently put the history on the system disk.

1. Add the volume to `/etc/fstab` and mount it. The mount point and the root of the volume belong to root, so that the service can create nothing there. Then create the directory of the service:

```sh
# Prepare the history volume.
(
set -eux
mountpoint -q /srv/ting-history
sudo install -d -o ting-router -g ting-router -m 0700 /srv/ting-history/ting-router
sudo -u ting-router sh -euxc 'file=$(mktemp /srv/ting-history/ting-router/write-check-XXXXXX); rm "$file"'
echo "OK: the volume is mounted and the directory is writable"
)
```

2. [Close the ingress](#close-and-open-the-ingress), then [stop and save](#stop-and-save).
3. Install the drop-in, move an existing history, and change the setting. The old files are kept in a new quarantine directory. The drop-in comes first: if a later step fails, the service cannot start with the history in the wrong place.

```sh
# Use the history volume.
(
set -eux
systemctl show --property=ActiveState --value ting-router | grep -Eqx 'inactive|failed'
mountpoint -q /srv/ting-history
if grep -q '^TING_HISTORY_DIR=' /etc/ting-router.env; then echo "TING_HISTORY_DIR is set already" >&2; exit 1; fi
cd /opt/ting-router/current
sudo install -d /etc/systemd/system/ting-router.service.d
sudo install -m 0644 deploy/history-volume.conf /etc/systemd/system/ting-router.service.d/history-volume.conf
sudo systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/ting-router.service
sudo -u ting-router sh -eux <<'EOF'
umask 077
. /etc/ting-router.env
new=/srv/ting-history/ting-router
test ! -e "$new/history.db"
quarantine=$(mktemp -d "$TING_DATA_DIR/maintenance/quarantine-history-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
echo "Quarantine: $quarantine"
for file in "$TING_DATA_DIR"/history.db "$TING_DATA_DIR"/history.db-* "$TING_DATA_DIR"/history.db.*; do
  if [ -e "$file" ]; then
    cp -p "$file" "$new/"
    cmp "$file" "$new/${file##*/}"
  fi
done
sync
for file in "$TING_DATA_DIR"/history.db "$TING_DATA_DIR"/history.db-* "$TING_DATA_DIR"/history.db.*; do
  if [ -e "$file" ]; then mv "$file" "$quarantine/"; fi
done
EOF
echo 'TING_HISTORY_DIR=/srv/ting-history/ting-router' | sudo tee -a /etc/ting-router.env
echo "OK: history volume configured, not started"
)
```

4. [Start and check](#start-and-check) the release in use. The path that it prints must be `/srv/ting-history/ting-router/history.db`.
5. [Open the ingress](#close-and-open-the-ingress).

If the volume is missing at a start, `systemctl status ting-router` says that the assertion or the dependency failed, and the service stays off. Mount the volume and start it again. **Do not remove the drop-in to get the service going.** It applies to every release, so it stays in place during upgrades and rollbacks.

## What was tested

Everything ran on one x86-64 machine with Ubuntu 24.04, on loopback, with synthetic providers and self-signed certificates. **No public deployment, real provider, or real certificate was tested.**

| Part | Tested |
| --- | --- |
| Command blocks of this page | As written, on temporary directories, with the real server and stand-ins for `sudo`, `systemctl`, `useradd`, and `npm` (`tests/runtime/runbook.test.ts`): repeated upgrades, rollbacks with the same and another schema, failed backups, a wrong key, and the move of the history |
| The same blocks with a real `npm ci` and build, separate users, and a real mount | In a private mount namespace of an ordinary user, with stand-ins for `sudo` and `systemctl`. The upgrade came from an earlier development version with an older schema of `ting.db` |
| nginx samples from the README | nginx 1.24.0: `/ting` with the path kept, `/ting-router` with the prefix removed, over HTTP and HTTPS (`tests/integration/nginx.test.ts` and `tests/runtime/management.test.ts`, only where nginx is installed). "Check through the proxy" ran against them too |
| Caddy sample from the README | Caddy 2.6.2: `/ting` |
| [Proxy rules for a release from before HTTP ingress](#return-to-a-release-from-before-http-ingress) | The same nginx and Caddy with commit `390df25`: `/ting`, API requests only |
| Unit and drop-in | Syntax with `systemd-analyze verify`. The process settings (environment, start, restart, stop, `UMask=`) and the two checks of the drop-in ran in temporary units of a user's systemd |
| `User=`, `StateDirectory=`, `ProtectSystem=`, `ProtectHome=`, `PrivateTmp=`, `ReadWritePaths=` | not under systemd, because they need root. Instead, the server ran in a mount namespace with a read-only file system, in which only the paths that the unit and the drop-in name are writable |
| `RequiresMountsFor=` with a real `/etc/fstab`, the real `sudo`, `useradd`, and system-wide `systemctl`, closing the ingress | not run |
| Release tags, and a download from the public repository | not run. No tag exists yet; the blocks used a local copy of the repository |
