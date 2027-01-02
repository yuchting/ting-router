#!/usr/bin/env bash
# Explicit offline real-client gate. The separate prepare step permits only PyPI HTTPS.
set -euo pipefail
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd -- "$repo"
image=docker.io/library/debian:trixie-slim
version=0.47.0
# These host runtime dependencies are not included in the local slim image.
libs=(libatomic.so.1 libexpat.so.1 libffi.so.8 libgdbm.so.6 libncursesw.so.6 libpanelw.so.6 libreadline.so.8)

fail() { printf 'phase2-headroom-gate: %s\n' "$*" >&2; exit 1; }

prepare() {
  local evidence=$1 node_bin python_bin python_lib lib lib_path
  [[ -d "$evidence" ]] || fail 'use an existing evidence directory'
  evidence=$(realpath -- "$evidence")
  [[ "$evidence" != "$repo/data" && "$evidence" != "$repo/data/"* ]] || fail 'refusing the checkout data directory'
  node_bin=$(realpath -- "${TING_GATE_NODE:-$(command -v node)}")
  python_bin=$(realpath -- "$(command -v python3.12)")
  python_lib=$("$python_bin" -I -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')
  stage=$(mktemp -d -- "$evidence/5-gate.XXXXXX")
  printf 'Gate staging directory: %s\n' "$stage" >&2
  mkdir -- "$stage/bin" "$stage/data" "$stage/home" "$stage/lib" "$stage/python" "$stage/python/bin" "$stage/python/lib"
  for lib in "${libs[@]}"; do
    lib_path=$(ldconfig -p | awk -v lib="$lib" '$1 == lib && /x86-64/ && !found++ { print $NF }')
    [[ -n "$lib_path" ]] || fail "missing host runtime dependency: $lib"
    cp -L -- "$lib_path" "$stage/lib/$lib"
  done
  cp -- "$node_bin" "$stage/bin/node"
  cp -- "$python_bin" "$stage/python/bin/python3.12"
  cp -a -- "$python_lib" "$stage/python/lib/python3.12"
  rm -f -- "$stage/python/lib/python3.12/sitecustomize.py"
  env -i PATH="$stage/python/bin:/usr/bin:/bin" HOME="$stage/home" TMPDIR="$stage/home" \
    timeout -k 10s 15m "$stage/bin/node" --input-type=module - "$stage" "$version" <<'JS'
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDatabase } from "./server/database.ts";
import { Egress, EgressError } from "./server/egress.ts";
import { SecretStore } from "./server/secret-store.ts";
import { HeadroomSidecarManager } from "./server/sidecars/headroom-manager.ts";

const [, , stage, version] = process.argv;
const allowed = new Set(["pypi.org", "files.pythonhosted.org"]);
class PyPiEgress extends Egress {
  async openTunnel(target, signal) {
    if (target.port !== 443 || !allowed.has(target.host)) {
      throw new EgressError("upstream_not_allowed", "The gate installer permits only PyPI HTTPS.");
    }
    return super.openTunnel(target, signal);
  }
  async request() {
    throw new EgressError("upstream_not_allowed", "The gate installer permits only PyPI HTTPS.");
  }
}
const db = openDatabase(join(stage, "install.db"));
const egress = new PyPiEgress(db, new SecretStore(db, join(stage, "install.key")), new Set());
const manager = new HeadroomSidecarManager({
  dataDir: join(stage, "data"),
  egress,
  pythonBin: join(stage, "python/bin/python3.12"),
  pinnedVersion: version,
  installTimeoutMs: 14 * 60_000,
  onLog: (event) => process.stderr.write(`${event}\n`),
});
try {
  const status = await manager.install({ version });
  assert.equal(status.installedVersion, version);
  assert.equal(status.state, "stopped");
  process.stderr.write(`Headroom ${version} installed and self-checked by the manager.\n`);
} finally {
  await manager.close();
  await egress.close();
  db.close();
}
JS
  # Copy executable targets (not symlinks or any client configuration).
  cp -L -- "${TING_GATE_CLAUDE:-$HOME/.local/bin/claude}" "$stage/bin/claude"
  cp -L -- "${TING_GATE_OPENCODE:-$HOME/.local/bin/opencode}" "$stage/bin/opencode"
  touch -- "$stage/prepared"
}

run_gate() (
  [[ -f "$stage/prepared" && -d "$stage/data/sidecars/headroom/current" ]] || fail 'gate staging directory is not prepared'
  [[ -f .next/BUILD_ID ]] || fail 'production build is missing; run npm run build first'
  for dotenv in .env .env.local .env.production .env.production.local .env.test .env.test.local; do
    [[ ! -e "$dotenv" && ! -L "$dotenv" ]] || fail 'use a clean worktree without local environment files'
  done
  # Reuse the manager's immutable installed slot, but give each run fresh databases,
  # a new runtime directory and its own manager state. The install stays intact.
  run_data=$(mktemp -d -- "$stage/r.XXXX")
  mkdir -p -- "$run_data/sidecars/headroom"
  cp -a -- "$stage/data/sidecars/headroom/current" "$run_data/sidecars/headroom/"
  ln -s -- "$stage/data/sidecars/headroom/versions" "$run_data/sidecars/headroom/versions"
  name="ting-phase2-$(id -u)-$(basename -- "$stage")-$(basename -- "$run_data")"
  # Never remove another run's container if a name collision occurs.
  cidfile="${stage}/container.$$.cid"
  declare -a mounts=()
  for lib in "${libs[@]}"; do
    [[ -f "$stage/lib/$lib" ]] || fail "missing staged runtime dependency: $lib"
    mounts+=(--volume "$stage/lib/$lib:/usr/lib/x86_64-linux-gnu/$lib:ro")
  done
  cleanup_container() {
    if [[ -s "$cidfile" ]]; then
      timeout -k 5s 15s sudo -n podman rm -f -- "$(cat -- "$cidfile")" >/dev/null 2>&1 || true
      rm -f -- "$cidfile"
    fi
    rm -rf -- "$run_data"
  }
  trap cleanup_container EXIT
  timeout -k 15s 12m sudo -n podman run --rm --pull=never --cidfile "$cidfile" --name "$name" \
    --network=none --http-proxy=false --cap-drop=all --security-opt=no-new-privileges \
    --security-opt=apparmor=unconfined --read-only \
    --user "$(id -u):$(id -g)" --workdir "$repo" \
    --volume "$repo:$repo:ro" --volume "$stage:$stage:ro" --volume "$run_data:$run_data:rw" "${mounts[@]}" \
    --entrypoint /usr/bin/env "$image" -i HOME="$run_data" PATH="$stage/bin:$stage/python/bin:/usr/bin:/bin" \
    LANG=C.UTF-8 TMPDIR=/tmp NEXT_TELEMETRY_DISABLED=1 \
    TING_GATE_DATA="$run_data" TING_GATE_CLAUDE="$stage/bin/claude" TING_GATE_OPENCODE="$stage/bin/opencode" \
    /bin/sh -eu -c '
      # Check the kernel view before executing either real binary.
      set -- /sys/class/net/*
      if [ "$#" -ne 1 ] || [ "$1" != /sys/class/net/lo ] || [ "$(awk "END { print NR }" /proc/net/route)" != 1 ]; then
        echo "phase2-headroom-gate: refusing to spawn clients without a loopback-only network namespace" >&2
        exit 86
      fi
      exec node --test --test-timeout=600000 tests/live/phase2-headroom-gate.test.ts
    '
)

[[ $# = 2 ]] || fail 'usage: phase2-headroom-gate.sh {prepare EVIDENCE_DIR|run PREPARED_DIR}'
case $1 in
  prepare)
    prepare "$2"
    printf '%s\n' "$stage"
    ;;
  run)
    stage=$(realpath -- "$2")
    run_gate
    ;;
  *) fail 'expected prepare or run' ;;
esac
