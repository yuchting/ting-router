# Sourced by the provider launchers. Do not trace or export the shell variable that holds the key.
set +x +a
set -euo pipefail
unset smoke_key
case "$1" in
  deepseek) smoke_key=${DEEPSEEK_API_KEY-} ;;
  openrouter) smoke_key=${OPENROUTER_API_KEY-} ;;
  *) exit 2 ;;
esac
# exec replaces this shell, whose original environment is still visible in /proc.
unset DEEPSEEK_API_KEY OPENROUTER_API_KEY
unset NODE_OPTIONS NODE_DEBUG NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED NODE_USE_ENV_PROXY NODE_V8_COVERAGE
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 12) ? 0 : 1)' 2> /dev/null; then
  echo "Node.js 24.12 or newer is required in PATH." >&2
  exit 2
fi
if [[ ! -d $here/../../node_modules/undici ]]; then
  echo "The dependencies are missing. Run npm ci in the repository first." >&2
  exit 2
fi
# Process substitution uses a pipe on Linux. The writer is a Bash builtin, not an argv entry.
# Keep stdin free for the confirmation prompt.
exec node "$here/run.ts" "$@" 3< <(builtin printf '%s' "$smoke_key")
