#!/usr/bin/env bash
# Builds and runs ting-router from this checkout, for one user on one machine. See "One user, one command" in README.md.
#
# Exit codes: 0 done, or running and healthy (status); 1 error, or running but not healthy (status);
#             2 wrong usage; 3 stopped (status only).
set -euo pipefail
umask 077

USAGE='Usage: ./sop.sh status | start | stop | restart | build | reset-admin-password --confirm

  status   Show the running release, the source, the paths, the last log lines, and the health
  start    Build the current source if needed, and start it
  stop     End the server gracefully; SIGKILL only after TING_SOP_STOP_TIMEOUT seconds
  restart  Build first, back up the database, then switch; returns to the earlier release if the new one fails
  build    Only build the current source; the running server is not touched

  reset-admin-password --confirm
           Remove the admin password and end all sessions, also while the server runs. Then
           everybody who can open the console can set a new password, so do it at once'

# What the server reads, and what only this script reads. No other name is allowed in .env.
SERVER_NAMES=(TING_HOST TING_PORT TING_TLS_PROXY_PORT TING_DATA_DIR TING_HISTORY_DIR TING_KEY_FILE TING_PRIVATE_UPSTREAMS)
SOP_NAMES=(TING_SOP_HOME TING_SOP_START_TIMEOUT TING_SOP_STOP_TIMEOUT TING_SOP_KEEP_RELEASES TING_SOP_KEEP_BACKUPS TING_SOP_LOG_MAX_BYTES)

# A closed terminal must not end a switch halfway, so a failed write is not an error.
say() { printf '%s\n' "$*" 2> /dev/null || true; }
warn() { printf 'sop.sh: %s\n' "$*" >&2 2> /dev/null || true; }
die() { warn "$*"; exit 1; }

# --- Settings ---------------------------------------------------------------

# Reads .env as data. It is never executed, and messages never repeat a value.
# npm start reads the same file with Node, where # begins a comment, so a value must not contain one.
read_config() {
  local file=$ROOT/.env line name number=0
  local plain='^[^"'\''`$\\#[:cntrl:]]*$'
  local -A values=()
  if [[ -e $file ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      number=$((number + 1))
      [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
      [[ $line =~ ^([A-Z_]+)=(.*)$ ]] || die ".env line $number is not a plain NAME=value line."
      name=${BASH_REMATCH[1]}
      [[ " ${SERVER_NAMES[*]} ${SOP_NAMES[*]} " == *" $name "* ]] || die ".env line $number: $name is not an allowed name."
      line=${line#*=}
      [[ $line =~ $plain && $line != [[:space:]]* && $line != *[[:space:]] ]] || die ".env line $number: the value of $name must be plain, without quotes, \$, \`, \\, #, or spaces around it."
      values[$name]=$line
    done < "$file"
  fi
  for name in "${SERVER_NAMES[@]}" "${SOP_NAMES[@]}"; do
    # The environment wins over the file. An empty value counts as not set.
    if [[ -z ${!name-} ]]; then printf -v "$name" %s "${values[$name]-}"; fi
    [[ ${!name} != *[[:cntrl:]]* ]] || die "$name must not contain control characters."
  done
}

absolute() { # <name> <path>
  [[ $2 == /* ]] || die "$1 must be an absolute path."
  realpath -m -- "$2"
}

is_inside() { [[ $1/ == "$2"/* ]]; }

# The names that this script creates in its home.
STATE_NAMES=(releases backups current previous run log)

# Sets SOP_HOME. Old releases and backups in it are deleted, so it must be clear where it is:
# in the checkout only in data/, by its real path, and never around the checkout.
set_home() {
  local home=${TING_SOP_HOME:-$ROOT/data} name path
  [[ ! -e $ROOT/.sop-release ]] || die "$ROOT is a release, not a checkout. Run the sop.sh of the checkout."
  SOP_HOME=$(absolute TING_SOP_HOME "$home")
  home=$(realpath -ms -- "$home")
  is_inside "$ROOT" "${SOP_HOME%/}" && die "TING_SOP_HOME must not be the checkout $ROOT or a directory around it."
  if is_inside "$SOP_HOME" "$ROOT" || is_inside "$home" "$ROOT"; then
    [[ $home == "$SOP_HOME" ]] || die "TING_SOP_HOME must not lead into or out of the checkout through a symbolic link. This includes $ROOT/data."
    is_inside "$SOP_HOME" "$ROOT/data" || die "TING_SOP_HOME must be $ROOT/data, or outside the checkout."
    for name in "${STATE_NAMES[@]}"; do
      is_inside "$SOP_HOME" "$ROOT/data/$name" && die "TING_SOP_HOME must not be in $ROOT/data/$name, which belongs to the default home."
    done
  fi
  for name in releases backups run log; do
    path=$(realpath -m -- "$SOP_HOME/$name")
    [[ $path == "$SOP_HOME/$name" ]] || ! { is_inside "$SOP_HOME" "$ROOT" || is_inside "$path" "$ROOT" || is_inside "$ROOT" "$path"; } \
      || die "$SOP_HOME/$name must not be a symbolic link into or out of the checkout."
  done
}

load_settings() {
  read_config
  local name
  set_home
  START_TIMEOUT=${TING_SOP_START_TIMEOUT:-60}
  STOP_TIMEOUT=${TING_SOP_STOP_TIMEOUT:-30}
  KEEP_RELEASES=${TING_SOP_KEEP_RELEASES:-2}
  KEEP_BACKUPS=${TING_SOP_KEEP_BACKUPS:-10}
  LOG_MAX_BYTES=${TING_SOP_LOG_MAX_BYTES:-10000000}
  for name in START_TIMEOUT STOP_TIMEOUT KEEP_BACKUPS LOG_MAX_BYTES; do
    [[ ${!name} =~ ^[1-9][0-9]{0,9}$ ]] || die "TING_SOP_$name must be a positive integer."
  done
  [[ $KEEP_RELEASES =~ ^(0|[1-9][0-9]{0,3})$ ]] || die "TING_SOP_KEEP_RELEASES must be 0 or a positive integer."

  RELEASES=$SOP_HOME/releases
  BACKUPS=$SOP_HOME/backups
  PID_FILE=$SOP_HOME/run/server.pid
  LOG=$SOP_HOME/log/server.log
  BUILD_LOG=$SOP_HOME/log/build.log

  local data history key home entry
  local -a pruned=()
  # A relative path counts from the checkout, not from the caller or a release.
  data=${TING_DATA_DIR:-data}
  [[ $data == /* ]] || data=$ROOT/$data
  data=$(realpath -m -- "$data")
  history=$(absolute TING_HISTORY_DIR "${TING_HISTORY_DIR:-$data}")
  key=$(absolute TING_KEY_FILE "${TING_KEY_FILE:-$data/provider.key}")
  # State and settings inside the checkout are not source, and never anything in data/, also if it is in Git.
  # Earlier versions had their settings in sop.env.
  NOT_SOURCE=(.next node_modules data .env sop.env)
  # Also those of the default home while another one is in use.
  for home in "$SOP_HOME" "$ROOT/data"; do
    for entry in releases backups current previous; do pruned+=("$home/$entry" "$(realpath -m -- "$home/$entry")"); done
  done
  for name in "$data" "$history" "$key"; do
    for entry in "${pruned[@]}"; do
      is_inside "$name" "$entry" && die "Data must be outside $entry, where old releases and backups are deleted."
    done
    [[ $name != "$ROOT" ]] || die "The checkout itself cannot be a data directory."
    if is_inside "$name" "$ROOT"; then NOT_SOURCE+=("${name#"$ROOT"/}"); fi
  done

  # The settings of the next start. A running server keeps its own, which are in the PID file.
  TARGET=("TING_HOST=${TING_HOST:-127.0.0.1}" "TING_PORT=${TING_PORT:-9175}" "TING_DATA_DIR=$data" "TING_HISTORY_DIR=$history" "TING_KEY_FILE=$key")
  for name in TING_TLS_PROXY_PORT TING_PRIVATE_UPSTREAMS; do
    if [[ -n ${!name} ]]; then TARGET+=("$name=${!name}"); fi
  done
}

value_of() { # <name> <settings...>
  local name=$1 entry
  shift
  for entry; do
    if [[ $entry == "$name="* ]]; then printf '%s' "${entry#*=}"; fi
  done
}

# Runs a command with exactly these settings of the server.
with_settings() { # <settings...> -- <command...>
  local -a settings=()
  local name
  for name in "${SERVER_NAMES[@]}"; do settings+=(-u "$name"); done
  while [[ $1 != -- ]]; do settings+=("$1"); shift; done
  shift
  exec env "${settings[@]}" NODE_ENV=production "$@"
}

# --- Requirements and lock --------------------------------------------------

need() {
  local command
  for command; do
    command -v "$command" > /dev/null || die "$command is required, but was not found in PATH."
  done
}

need_node() {
  need node npm git
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 12) ? 0 : 1)' \
    || die "Node.js 24.12 or newer is required, but node is $(node --version 2> /dev/null || echo unusable)."
}

lock() {
  mkdir -p "$RELEASES" "$BACKUPS" "$SOP_HOME/run" "$SOP_HOME/log"
  exec 9> "$SOP_HOME/run/lock"
  flock -n 9 || die "Another sop.sh is at work on $SOP_HOME. Try again when it has finished."
}

# --- Source and releases ----------------------------------------------------

# Sets SOURCE, EXCLUDED, FINGERPRINT and ID. Source is every tracked file and every untracked one that is not ignored.
read_source() {
  [[ $(git -C "$ROOT" rev-parse --show-toplevel 2> /dev/null) -ef $ROOT ]] || die "$ROOT is not the top of a Git checkout."
  local -a listed=()
  local path
  EXCLUDED=()
  for path in "${NOT_SOURCE[@]}"; do EXCLUDED+=(":(exclude,literal)$path"); done
  mapfile -d '' -t listed < <(git -C "$ROOT" ls-files -z --cached --others --exclude-standard -- . "${EXCLUDED[@]}" | LC_ALL=C sort -zu)
  wait "$!" || die "Git could not list the source files."
  SOURCE=()
  # Deleted files are still listed. Directories are other repositories.
  for path in "${listed[@]}"; do
    if [[ -L $ROOT/$path || -f $ROOT/$path ]]; then SOURCE+=("$path"); fi
  done
  [[ -f $ROOT/package-lock.json ]] || die "There is no package-lock.json in $ROOT."
  FINGERPRINT=$(fingerprint "$ROOT") || die "The source files could not be read."
  ID=${FINGERPRINT:0:16}
}

# Names, contents, link targets and executable bits of SOURCE below a directory.
fingerprint() { # <directory>
  cd "$1" || return 1
  local path
  local -a files=()
  {
    for path in "${SOURCE[@]}"; do
      if [[ -L $path ]]; then printf 'link %s\0%s\0' "$path" "$(readlink -- "$path")"; continue; fi
      if [[ -x $path ]]; then printf 'executable %s\0' "$path"; else printf 'file %s\0' "$path"; fi
      files+=("$path")
    done
    sha256sum -z -- "${files[@]}"
  } | sha256sum | cut -d ' ' -f 1
}

# The metadata file is written last, so it also marks a complete build.
metadata() { echo "$RELEASES/$1/.sop-release"; }
is_built() { [[ -n $1 && -f $(metadata "$1") ]]; }
describe() { sed -n "s/^$2=//p" "$(metadata "$1")" 2> /dev/null || true; } # <id> <field>

release_ids() {
  local path
  for path in "$RELEASES"/*; do
    if [[ -d $path && ${path##*/} =~ ^[0-9a-f]{16}$ ]]; then echo "${path##*/}"; fi
  done
}

build_release() {
  local dir=$RELEASES/$ID id commit dirty=no
  if is_built "$ID"; then say "Release $ID is built already."; return; fi
  # Left by builds that were interrupted. The lock says that none is going on.
  for id in $(release_ids); do
    if ! is_built "$id"; then rm -rf -- "${RELEASES:?}/$id"; fi
  done
  commit=$(git -C "$ROOT" rev-parse --verify --quiet HEAD) || commit=none
  if [[ -n $(git --no-optional-locks -C "$ROOT" status --porcelain -- . "${EXCLUDED[@]}") ]]; then dirty=yes; fi

  say "Building release $ID. This can take some minutes; output: $BUILD_LOG"
  mkdir "$dir"
  (cd "$ROOT" && cp -P --parents --preserve=mode,timestamps -- "${SOURCE[@]}" "$dir/")
  if [[ $(fingerprint "$dir") != "$FINGERPRINT" ]]; then
    rm -rf -- "$dir"
    die "The source changed while it was copied. Try again."
  fi
  # With NODE_ENV=production, npm would leave out what the build needs.
  if ! (cd "$dir" && unset NODE_ENV && npm ci --include=dev && npm run build && test -f .next/BUILD_ID) > "$BUILD_LOG" 2>&1 < /dev/null; then
    rm -rf -- "$dir"
    tail -n 30 "$BUILD_LOG" >&2 || true
    die "The build failed, see $BUILD_LOG. Nothing else was changed."
  fi
  printf '%s\n' "id=$ID" "fingerprint=$FINGERPRINT" "commit=$commit" "dirty=$dirty" "built=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "node=$(node --version)" > "$dir/.sop-release.new"
  mv "$dir/.sop-release.new" "$(metadata "$ID")"
  say "Built release $ID."
}

# "current" ran last and was healthy, "previous" is the one before it.
linked() { local path; path=$(readlink "$SOP_HOME/$1" 2> /dev/null) || true; echo "${path##*/}"; }
link() { ln -sfn "releases/$2" "$SOP_HOME/$1.new" && mv -T "$SOP_HOME/$1.new" "$SOP_HOME/$1"; }

activate() { # <id>
  local old
  old=$(linked current)
  [[ $old != "$1" ]] || return 0
  if [[ -n $old ]]; then link previous "$old"; fi
  link current "$1"
}

prune_releases() {
  local id kept=0 needed
  needed=" $ID ${RUN_ID:-} $(linked current) $(linked previous) "
  while read -r _ id; do
    [[ $needed != *" $id "* ]] || continue
    kept=$((kept + 1))
    if ((kept > KEEP_RELEASES)); then rm -rf -- "${RELEASES:?}/$id"; fi
  done < <(for id in $(release_ids); do if is_built "$id"; then stat -c "%Y $id" "$(metadata "$id")"; fi; done | sort -rn)
}

# --- Backup -----------------------------------------------------------------

# Sets BACKUP. The release that used the data so far writes the backup, because a newer one would upgrade the copy.
backup_with() { # <id>
  local data key
  data=$(value_of TING_DATA_DIR "${TARGET[@]}")
  key=$(value_of TING_KEY_FILE "${TARGET[@]}")
  BACKUP=$(mktemp -d "$BACKUPS/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX") || return 1
  if (cd "$RELEASES/$1" && with_settings "${TARGET[@]}" -- npm run --silent admin -- backup "$BACKUP/ting.db" < /dev/null 9>&-) \
    && { [[ ! -e $key ]] || { cp -- "$key" "$BACKUP/provider.key" && chmod 600 "$BACKUP/provider.key" && cmp -- "$key" "$BACKUP/provider.key"; }; } \
    && printf '%s\n' "release=$1" "commit=$(describe "$1" commit)" "data=$data" "created=$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$BACKUP/manifest"; then
    return 0
  fi
  rm -rf -- "$BACKUP"
  BACKUP=''
  return 1
}

# Before another release opens an existing database.
backup_before_switch() {
  local writer=${RUN_ID:-$(linked current)}
  BACKUP=''
  [[ -e $(value_of TING_DATA_DIR "${TARGET[@]}")/ting.db && $writer != "$ID" ]] || return 0
  if is_built "$writer" && backup_with "$writer"; then
    :
  elif [[ -n $RUN_ID ]]; then
    die "The backup failed. The running release $RUN_ID was left alone."
  else
    # Nothing runs, and the earlier release is unknown or cannot read the data, for example after a failed upgrade.
    warn "No earlier release could write the backup. Release $ID writes it, so older releases may be unable to use it."
    backup_with "$ID" || die "The backup failed. Nothing was started."
  fi
  say "Backup: $BACKUP"

  local path kept=0
  while IFS= read -r path; do
    if [[ -f $path/manifest ]] && ((++kept <= KEEP_BACKUPS)); then continue; fi
    rm -rf -- "$path"
  done < <(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*T[0-9]*Z-??????' | sort -r)
}

# --- Process ----------------------------------------------------------------

# A PID can be stale or belong to something else by now. Ours runs main.ts of its release, in that directory.
is_ours() { # <pid> <id>
  local dir=$RELEASES/$2 cwd
  local -a args=()
  [[ $1 =~ ^[1-9][0-9]*$ && $2 =~ ^[0-9a-f]{16}$ ]] || return 1
  cwd=$(readlink "/proc/$1/cwd" 2> /dev/null) || return 1
  [[ ${cwd% (deleted)} == "$dir" ]] || return 1
  { mapfile -d '' -t args < "/proc/$1/cmdline"; } 2> /dev/null || return 1
  [[ ${args[1]-} == "$dir/server/main.ts" ]]
}

# Sets RUN_PID, RUN_ID and RUN_SETTINGS, or leaves them empty. Sets STALE_PID if the file names something else.
find_running() {
  local line pid='' id=''
  RUN_PID='' RUN_ID='' STALE_PID='' RUN_SETTINGS=()
  [[ -f $PID_FILE ]] || return 1
  while IFS= read -r line; do
    case $line in
      pid=*) pid=${line#*=} ;;
      release=*) id=${line#*=} ;;
      TING_*) RUN_SETTINGS+=("$line") ;;
    esac
  done < "$PID_FILE"
  if is_ours "$pid" "$id"; then RUN_PID=$pid RUN_ID=$id; return 0; fi
  STALE_PID=${pid:-unknown} RUN_SETTINGS=()
  return 1
}

drop_stale_pid() {
  [[ -n $STALE_PID ]] || return 0
  say "The PID file was stale: process $STALE_PID is not this server. It was left alone."
  rm -f -- "$PID_FILE"
}

# Start time of a process, which tells it from a later one with the same PID. Empty once it has ended and
# released its files and ports; a process that is ending has no command line any more, but can still hold them.
start_time() { # <pid>
  local line
  local -a fields tasks
  { line=$(< "/proc/$1/stat"); } 2> /dev/null || return 0
  read -ra fields <<< "${line##*) }"
  tasks=("/proc/$1/task"/*)
  if [[ ${fields[0]} != [ZX] ]] || ((${#tasks[@]} > 1)); then echo "${fields[19]}"; fi
}

wait_gone() { # <pid> <start time> <seconds>
  local end=$((SECONDS + $3))
  while [[ $(start_time "$1") == "$2" ]]; do
    ((SECONDS < end)) || return 1
    sleep 0.1 || true
  done
}

# The caller has checked that the process is ours.
# Returns 0 after a graceful end, 2 after SIGKILL, 1 if the process is still there.
stop_server() { # <pid>
  local started result=0
  started=$(start_time "$1")
  if [[ -n $started ]]; then
    kill -TERM "$1" 2> /dev/null || true
    if ! wait_gone "$1" "$started" "$STOP_TIMEOUT"; then
      warn "Process $1 did not end within $STOP_TIMEOUT seconds. Sending SIGKILL; the last usage records can be lost."
      kill -KILL "$1" 2> /dev/null || true
      wait_gone "$1" "$started" 5 || return 1
      result=2
    fi
  fi
  rm -f -- "$PID_FILE"
  return "$result"
}

# The loopback address, unless the server listens on one other address only.
probe_host() { # <settings...>
  local host
  host=$(value_of TING_HOST "$@")
  case $host in
    0.0.0.0 | localhost) echo 127.0.0.1 ;;
    ::) echo ::1 ;;
    *) echo "$host" ;;
  esac
}

# /setup needs no credentials and does not depend on the public URL.
probe() { # <settings...>
  NODE_USE_ENV_PROXY=0 node -e '
    const [host, port] = process.argv.slice(1);
    setTimeout(() => process.exit(1), 5000);
    require("node:http").get({ host, port, path: "/setup" }, (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on("error", () => process.exit(1));
  ' "$(probe_host "$@")" "$(value_of TING_PORT "$@")" 2> /dev/null 9>&-
}

# Ports of the running server are free once it has stopped.
check_ports() {
  local name port host
  host=$(value_of TING_HOST "${TARGET[@]}")
  for name in TING_PORT TING_TLS_PROXY_PORT; do
    port=$(value_of "$name" "${TARGET[@]}")
    [[ -n $port ]] || continue
    [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) || die "$name must be an integer between 1 and 65535."
    if [[ $name == TING_TLS_PROXY_PORT ]]; then host=127.0.0.1; fi
    if [[ $port == "$(value_of TING_PORT "${RUN_SETTINGS[@]}")" || $port == "$(value_of TING_TLS_PROXY_PORT "${RUN_SETTINGS[@]}")" ]]; then continue; fi
    node -e '
      const [host, port] = process.argv.slice(1);
      const server = require("node:net").createServer();
      server.once("error", (error) => { console.error(error.message); process.exit(1); }).listen(Number(port), host, () => server.close());
    ' "$host" "$port" || die "Cannot listen on $host port $port ($name). If another program uses the port, find it with: ss -ltnp"
  done
}

rotate_log() {
  local size
  size=$(stat -c %s "$LOG" 2> /dev/null) || return 0
  ((size > LOG_MAX_BYTES)) || return 0
  if [[ -e $LOG.1 ]]; then mv -f "$LOG.1" "$LOG.2"; fi
  mv "$LOG" "$LOG.1"
}

log_since_launch() { tail -c "+$((LOG_START + 1))" "$LOG"; }

# Starts a release and waits until it is healthy. If it is not, it is stopped again. Sets LAUNCHED_PID.
launch() { # <id> <settings...>
  local id=$1 dir=$RELEASES/$1 end problem=''
  shift
  rotate_log || true
  LOG_START=$(stat -c %s "$LOG" 2> /dev/null) || LOG_START=0
  echo "sop.sh: $(date -u +%Y-%m-%dT%H:%M:%SZ) starting release $id" >> "$LOG" || { warn "Cannot write to $LOG."; return 1; }
  # A session of its own: neither Ctrl-C nor the end of the terminal reaches the server. It must not hold the lock.
  (cd "$dir" && with_settings "$@" -- setsid node "$dir/server/main.ts") >> "$LOG" 2>&1 < /dev/null 9>&- &
  LAUNCHED_PID=$!
  printf '%s\n' "pid=$LAUNCHED_PID" "release=$id" "$@" > "$PID_FILE.new" && mv "$PID_FILE.new" "$PID_FILE" || problem='The PID file could not be written.'

  end=$((SECONDS + START_TIMEOUT))
  while [[ -z $problem ]]; do
    if ! kill -0 "$LAUNCHED_PID" 2> /dev/null; then
      problem='The process ended.'
    elif grep -q 'console frontend could not start' < <(log_since_launch); then
      problem='The console frontend could not start.'
    elif grep -q 'ting-router is listening on' < <(log_since_launch) && probe "$@" && is_ours "$LAUNCHED_PID" "$id"; then
      return 0
    elif ((SECONDS >= end)); then
      problem="It was not healthy within $START_TIMEOUT seconds."
    else
      sleep 0.2 || true
    fi
  done
  warn "Release $id failed its health check. $problem Last log lines:"
  log_since_launch | tail -n 20 >&2 || true
  # Not is_ours: it can fail before the program has replaced the shell that this script started.
  if kill -0 "$LAUNCHED_PID" 2> /dev/null; then stop_server "$LAUNCHED_PID" || true; else rm -f -- "$PID_FILE"; fi
  return 1
}

report_started() { # <settings...>
  local host
  host=$(probe_host "$@")
  if [[ $host == *:* ]]; then host="[$host]"; fi
  say "Running: release $ID, PID $LAUNCHED_PID, http://$host:$(value_of TING_PORT "$@")"
  say "Log: $LOG"
  # The server says so at every start until the first password was set.
  if grep -q 'No admin password is set' < <(log_since_launch); then
    say
    say "Next steps:"
    say "1. Open http://$host:$(value_of TING_PORT "$@")/ or the address of your reverse proxy in a browser."
    say "   If a public URL is configured already, open that one, or on this machine http://$host:$(value_of TING_PORT "$@")/setup."
    say "2. Enter the first login password shown there, and a new password. The change is mandatory."
    say "Do it now: until then, everybody who can open the console can set the password."
  fi
}

# From the stop of the old release to a healthy one, only SIGKILL ends this script. Children get the default signals.
begin_switch() {
  trap 'warn "Finishing the switch first."' INT TERM
  trap ':' HUP PIPE
}

schema_hint() {
  if [[ -n $BACKUP ]]; then
    warn "If the log says that the database schema is newer than supported, the new release had upgraded the data. The state from before is in $BACKUP; see \"Rollback to another schema\" in docs/deployment.md."
  fi
}

# --- Commands ---------------------------------------------------------------

cmd_build() {
  need_node
  lock
  find_running || true
  read_source
  build_release
  prune_releases
}

cmd_start() {
  need_node
  lock
  if find_running; then
    read_source
    [[ $RUN_ID == "$ID" ]] || die "Release $RUN_ID is running (PID $RUN_PID), but the source has changed since then. To build and switch, run: ./sop.sh restart"
    say "Release $RUN_ID is running already (PID $RUN_PID)."
    [[ "${RUN_SETTINGS[*]}" == "${TARGET[*]}" ]] || say "The settings have changed since its start. To apply them, run: ./sop.sh restart"
    probe "${RUN_SETTINGS[@]}" || warn "It does not answer. See ./sop.sh status"
    return 0
  fi
  drop_stale_pid
  check_ports
  read_source
  build_release
  backup_before_switch
  begin_switch
  if ! launch "$ID" "${TARGET[@]}"; then
    schema_hint
    die "Release $ID was not started. Nothing is running."
  fi
  activate "$ID"
  prune_releases
  report_started "${TARGET[@]}"
}

cmd_stop() {
  lock
  if ! find_running; then
    drop_stale_pid
    say "Stopped already."
    return 0
  fi
  local result=0
  stop_server "$RUN_PID" || result=$?
  case $result in
    0) say "Stopped release $RUN_ID (PID $RUN_PID)." ;;
    2) die "Release $RUN_ID (PID $RUN_PID) is stopped, but it had to be killed." ;;
    *) die "Process $RUN_PID is still there, even after SIGKILL." ;;
  esac
}

cmd_restart() {
  need_node
  lock
  find_running || drop_stale_pid
  check_ports
  read_source
  build_release
  backup_before_switch
  begin_switch
  if [[ -n $RUN_PID ]]; then
    local result=0
    stop_server "$RUN_PID" || result=$?
    [[ $result != 1 ]] || die "Process $RUN_PID is still there, even after SIGKILL. Release $ID was not started."
    say "Stopped release $RUN_ID."
  fi
  if launch "$ID" "${TARGET[@]}"; then
    activate "$ID"
    prune_releases
    report_started "${TARGET[@]}"
    return 0
  fi
  [[ -n $RUN_PID ]] || { schema_hint; die "Release $ID was not started. Nothing is running."; }
  # With the settings it had, because new ones can be the reason of the failure.
  warn "Rolling back to release $RUN_ID."
  if launch "$RUN_ID" "${RUN_SETTINGS[@]}"; then
    die "Rolled back: release $RUN_ID runs again (PID $LAUNCHED_PID) with its earlier settings. Release $ID is not in use."
  fi
  schema_hint
  die "The rollback failed too. Nothing is running."
}

cmd_status() {
  need_node
  local -a settings=("${TARGET[@]}")
  local state=stopped health='not running' code=3 id source tls
  if find_running; then
    settings=("${RUN_SETTINGS[@]}")
    if probe "${settings[@]}"; then state=running health=ok code=0; else state=running health='FAILED: /setup does not answer' code=1; fi
  fi
  read_source
  id=${RUN_ID:-$(linked current)}
  if [[ -z $id ]]; then
    source='not built yet'
    if is_built "$ID"; then source='built, never started'; fi
  elif [[ $id == "$ID" ]]; then
    source='unchanged since that build'
  else
    source='changed since that build, needs rebuild: ./sop.sh restart'
    if is_built "$ID"; then source='changed since that build, new release is built: ./sop.sh restart'; fi
  fi
  tls=$(value_of TING_TLS_PROXY_PORT "${settings[@]}")

  say "State:    $state"
  say "PID:      ${RUN_PID:-none}${STALE_PID:+ (the PID file is stale: $STALE_PID is not this server)}"
  if is_built "$id"; then
    say "Release:  $id, built $(describe "$id" built) from commit $(describe "$id" commit), uncommitted changes: $(describe "$id" dirty)"
  else
    say "Release:  ${id:-none}"
  fi
  say "Source:   $FINGERPRINT"
  say "          $source"
  say "Listen:   $(value_of TING_HOST "${settings[@]}") port $(value_of TING_PORT "${settings[@]}")${tls:+, for the TLS proxy 127.0.0.1 port $tls}"
  say "Data:     $(value_of TING_DATA_DIR "${settings[@]}")"
  say "History:  $(value_of TING_HISTORY_DIR "${settings[@]}")"
  say "Log:      $LOG"
  if [[ -f $LOG ]]; then tail -n 5 "$LOG" | sed 's/^/          /' || true; fi
  say "Health:   $health"
  return "$code"
}

# The database is the one of TING_DATA_DIR, as for start. The release that uses it does the work, because the command
# refuses a file with the schema of another release.
cmd_reset_admin_password() {
  need_node
  lock
  local data running dir
  data=$(value_of TING_DATA_DIR "${TARGET[@]}")
  if find_running; then
    running=$(value_of TING_DATA_DIR "${RUN_SETTINGS[@]}")
    [[ $running == "$data" ]] || die "The running server uses the data in $running, but the settings name $data. Nothing was changed. To choose one, set TING_DATA_DIR for this command, or stop the server first."
  fi
  dir=$RELEASES/${RUN_ID:-$(linked current)}
  if [[ ! -f $dir/.sop-release ]]; then
    # Started with npm start.
    dir=$ROOT
    [[ -d $ROOT/node_modules ]] || die "There is no release, and no node_modules in $ROOT. Run ./sop.sh start, or npm ci, first."
  fi
  grep -q reset-admin-password "$dir/server/cli.ts" || die "Release ${dir##*/} cannot do this yet. Run ./sop.sh restart first."
  (cd "$dir" && with_settings "${TARGET[@]}" -- node server/cli.ts reset-admin-password --confirm < /dev/null 9>&-) || die "The admin password was not reset."
}

main() {
  if [[ $* != "reset-admin-password --confirm" || $# != 2 ]] && [[ $# != 1 || ! $1 =~ ^(status|start|stop|restart|build)$ ]]; then
    printf '%s\n' "$USAGE" >&2
    exit 2
  fi
  [[ $(uname -s) == Linux && -r /proc/self/cmdline ]] || die "Only Linux with /proc is supported."
  ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404)) || die "Bash 4.4 or newer is required."
  need flock setsid realpath sha256sum
  ROOT=$(realpath -- "${BASH_SOURCE[0]}")
  ROOT=${ROOT%/*}
  RUN_PID='' RUN_ID='' STALE_PID='' RUN_SETTINGS=() BACKUP=''
  load_settings
  "cmd_${1//-/_}"
}

# On one line, so that an edit of this file during a long build changes nothing.
main "$@"; exit
