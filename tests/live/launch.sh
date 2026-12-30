# Sourced by the provider launchers. Do not trace or export the shell variable that holds the key.
set +x +a
set -euo pipefail
unset smoke_key
provider=$1
case "$provider" in
  deepseek) key_variable=DEEPSEEK_API_KEY ;;
  openrouter) key_variable=OPENROUTER_API_KEY ;;
  *) exit 2 ;;
esac
key_is_set=false
if [[ -v $key_variable ]]; then
  key_is_set=true
fi
smoke_key=${!key_variable-}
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
# The runner parses the options and checks which executables the selected cases need, without a key.
mode=$(node "$here/run.ts" --launch-check "$@")
case "$mode" in
  keyless) smoke_key= ;;
  live)
    if [[ $key_is_set == true ]]; then
      builtin printf 'Using %s from the environment.\n' "$key_variable"
    elif [[ -t 0 && -t 2 ]]; then
      # Bash restores the terminal modes when read ends, including on a signal.
      trap 'builtin printf "\nRefused: Interrupted.\nNothing was sent.\n" >&2; exit 130' INT
      if ! IFS= builtin read -rs -p "input $provider key: " smoke_key || [[ -z $smoke_key ]]; then
        builtin printf '\nRefused: No key entered.\nNothing was sent.\n' >&2
        exit 2
      fi
      trap - INT
      builtin printf '\n' >&2
    fi
    ;;
  *) exit 2 ;;
esac
# Process substitution uses a pipe on Linux. The writer is a Bash builtin, not an argv entry.
# Keep stdin free for the confirmation prompt.
exec node "$here/run.ts" "$@" 3< <(builtin printf '%s' "$smoke_key")
