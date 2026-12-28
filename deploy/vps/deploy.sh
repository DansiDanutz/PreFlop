#!/bin/bash
# The only command the staging deploy key may run on the server (docs/18-staging.md, "The server").
# sshd passes the client's whole request as one argument; anything not listed here is refused, so the
# key held by GitHub gives no shell and cannot change this script, compose.yml or anything else.
#
#   version         checksum of the installed files, compared with the commit being deployed
#   secrets         stdin: NAME=<base64> lines; stages the services' environment files for the next deploy
#   load            stdin: `docker save` archive of the two images
#   deploy <sha>    start that release with the staged secrets; go back to the previous release and
#                   secrets if it does not become ready
#   status          the running release and containers
#
# Each set of secrets is a folder of its own, $CONF/sets/<set>, never changed once written. $STATE/current
# names the running commit and its set, and is replaced in one step after the release is ready. So a deploy
# that is cut off anywhere leaves the last good release on record with its own secrets.
#
# Output lands in the public GitHub Actions log: never print a secret, or a container's log.
set -euo pipefail
umask 077

# Overridden by the tests only: sudo clears the caller's environment.
CONF=${PREFLOP_CONF:-/etc/preflop}
STATE=${PREFLOP_STATE:-/var/lib/preflop}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
READY_TIMEOUT_S=180
LOCK_TIMEOUT_S=600

die() { echo "preflop-deploy: $1" >&2; exit "${2:-1}"; }
refuse() { die 'refused: expected version, secrets, load, deploy <commit> or status' 2; }

compose() { # tag, set, arguments…
  local tag=$1 set=$2; shift 2
  PREFLOP_TAG=$tag PREFLOP_CONF=$CONF/sets/$set docker compose --project-name preflop --file "$HERE/compose.yml" "$@"
}
up() { # tag, set, services…
  local tag=$1 set=$2; shift 2
  compose "$tag" "$set" up --detach --no-build --pull never --wait --wait-timeout "$READY_TIMEOUT_S" "$@"
}
read_file() { if [ -f "$1" ]; then cat "$1"; fi; }
replace_file() { # path, content
  printf '%s\n' "$2" > "$1.new"
  mv -f "$1.new" "$1"
}
current_sha=''; current_set=''
read_current() { read -r current_sha current_set <<< "$(read_file "$STATE/current")" || true; }
begin_change() { # one change at a time, from the workflow or by hand; the lock goes when the script ends
  mkdir -p "$STATE"
  exec 9> "$STATE/lock"
  flock -w "$LOCK_TIMEOUT_S" 9 || die 'another deploy is running'
  read_current
  if [ -n "$current_sha" ] && [ ! -f "$CONF/sets/$current_set/api.env" ]; then
    die "$STATE/current does not name the secrets of the running release"
  fi
}

write_secrets() {
  local tmp entry name encoded value line key
  mkdir -p "$CONF/sets"
  tmp=$(mktemp -d "$CONF/sets/XXXXXX")
  # shellcheck disable=SC2064 # expand now: tmp is local
  trap "rm -rf '$tmp'" EXIT
  : > "$tmp/api.env"; : > "$tmp/sim.env"
  # Split by hand: `IFS='=' read name encoded` would drop the value's base64 padding.
  while read -r entry; do
    [ -n "$entry" ] || continue
    name=${entry%%=*} encoded=${entry#*=}
    # The x keeps line breaks at the end, which $(…) would drop, for the check below to see.
    value=$(printf '%s' "$encoded" | base64 -d 2>/dev/null && printf x) || die "$name is not valid base64"
    value=${value%x}
    [ -n "$value" ] || die "$name is empty"
    # Values are written in single quotes, which Compose takes literally, except a backslash before the last one.
    case $value in *"'"* | *$'\n'* | *$'\r'* | *\\) die "$name has a quote, a line break or a backslash at the end" ;; esac
    # Compose would use the last one, whatever the checks below saw.
    if grep -q "^$name=" "$tmp/api.env" "$tmp/sim.env"; then die "$name is repeated"; fi
    line="$name='$value'"
    case $name in
      DATABASE_URL) echo "$line" >> "$tmp/api.env"; echo "$line" >> "$tmp/sim.env" ;;
      ADMIN_EMAIL | ADMIN_PASSWORD) echo "$line" >> "$tmp/sim.env" ;;
      MFA_ENCRYPTION_KEY | JEV_API_KEY | SMTP_URL | MAIL_FROM) echo "$line" >> "$tmp/api.env" ;;
      *) die "unknown secret name" ;;
    esac
  done
  grep -q '^DATABASE_URL=' "$tmp/api.env" || die 'DATABASE_URL is missing'
  # Only the first console admin needs them: accounts already in the database stay as they are.
  case $(grep -c '^ADMIN_' "$tmp/sim.env" || true) in
    0) echo 'no ADMIN_EMAIL and ADMIN_PASSWORD: the simulator creates no console admin' ;;
    2) ;;
    *) die 'ADMIN_EMAIL and ADMIN_PASSWORD go together' ;;
  esac
  if [ -n "$current_set" ] && key=$(grep '^MFA_ENCRYPTION_KEY=' "$CONF/sets/$current_set/api.env"); then
    grep -qxF -- "$key" "$tmp/api.env" || die 'MFA_ENCRYPTION_KEY differs from the one in use: accounts with 2FA could not sign in'
  fi
  replace_file "$CONF/staged" "$(basename "$tmp")"
  trap - EXIT
  echo 'secrets staged'
}

remove_old_secrets() { # keep
  local folder
  rm -f "$CONF/staged"
  for folder in "$CONF"/sets/*; do
    if [ "$folder" != "$CONF/sets/$1" ]; then rm -rf "$folder"; fi
  done
}

remove_old_images() { # keep, keep
  local image
  docker image ls --format '{{.Repository}}:{{.Tag}}' | while read -r image; do
    case $image in
      "preflop-api:$1" | "preflop-sim:$1" | "preflop-api:$2" | "preflop-sim:$2") ;;
      preflop-api:* | preflop-sim:*) docker image rm "$image" > /dev/null || echo "could not remove $image" >&2 ;;
    esac
  done
}

deploy() {
  local sha=$1 set
  set=$(read_file "$CONF/staged")
  set=${set:-$current_set}
  [ -n "$set" ] || die 'no secrets on the server yet'
  docker image inspect "preflop-api:$sha" "preflop-sim:$sha" > /dev/null 2>&1 || die "the images of $sha are not loaded"
  # The API first: it runs the migrations.
  if ! { up "$sha" "$set" api && up "$sha" "$set" sim; }; then
    rm -f "$CONF/staged"
    [ -n "$current_sha" ] || die "$sha did not start, and there is no previous release"
    echo "$sha did not start; going back to $current_sha" >&2
    up "$current_sha" "$current_set" api sim || die "the previous release $current_sha did not start either"
    die "$sha was not deployed; $current_sha is running. The reason is in the container log on the server"
  fi
  replace_file "$STATE/current" "$sha $set"
  remove_old_secrets "$set"
  # Deploying the running release again keeps the one before it, for a rollback.
  if [ "$current_sha" != "$sha" ]; then
    remove_old_images "$sha" "${current_sha:-$sha}" || echo 'could not list the old images' >&2
  fi
  echo "deployed $sha"
}

[ $# -eq 1 ] || refuse
case $1 in
  version) cat "$HERE/deploy.sh" "$HERE/compose.yml" | sha256sum | cut -d' ' -f1 ;;
  secrets) begin_change; write_secrets ;;
  load) docker load ;;
  status)
    read_current
    echo "release: ${current_sha:-none}"
    docker ps --all --filter label=com.docker.compose.project=preflop --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' ;;
  'deploy '*)
    sha=${1#deploy }
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || refuse
    begin_change
    deploy "$sha" ;;
  *) refuse ;;
esac
