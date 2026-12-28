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
# Output lands in the public GitHub Actions log: never print a secret, or a container's log.
set -euo pipefail
umask 077

# Overridden by the tests only: sudo clears the caller's environment.
CONF=${PREFLOP_CONF:-/etc/preflop}
STATE=${PREFLOP_STATE:-/var/lib/preflop}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
READY_TIMEOUT_S=180

die() { echo "preflop-deploy: $1" >&2; exit "${2:-1}"; }
refuse() { die 'refused: expected version, secrets, load, deploy <commit> or status' 2; }

compose() { # tag, arguments…
  local tag=$1; shift
  PREFLOP_TAG=$tag PREFLOP_CONF=$CONF docker compose --project-name preflop --file "$HERE/compose.yml" "$@"
}
up() { # tag, services…
  local tag=$1; shift
  compose "$tag" up --detach --no-build --pull never --wait --wait-timeout "$READY_TIMEOUT_S" "$@"
}
current() { if [ -f "$STATE/current" ]; then cat "$STATE/current"; fi; }

write_secrets() {
  local tmp entry name encoded value line key
  mkdir -p "$CONF"
  tmp=$(mktemp -d "$CONF/.new.XXXXXX")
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
  if [ -f "$CONF/api.env" ] && key=$(grep '^MFA_ENCRYPTION_KEY=' "$CONF/api.env"); then
    grep -qxF -- "$key" "$tmp/api.env" || die 'MFA_ENCRYPTION_KEY differs from the one in use: accounts with 2FA could not sign in'
  fi
  rm -rf "$CONF/next"
  mv "$tmp" "$CONF/next"
  echo 'secrets staged'
}

restore_secrets() { # the ones in use before this deploy, if it brought new ones
  [ -d "$CONF/previous" ] || return 0
  rm -f "$CONF/api.env" "$CONF/sim.env"
  if [ -f "$CONF/previous/api.env" ]; then cp -p "$CONF/previous/api.env" "$CONF/previous/sim.env" "$CONF/"; fi
  rm -rf "$CONF/previous"
}
use_staged_secrets() {
  restore_secrets # left only by a deploy that was cut off
  [ -d "$CONF/next" ] || return 0
  mkdir "$CONF/previous"
  if [ -f "$CONF/api.env" ]; then cp -p "$CONF/api.env" "$CONF/sim.env" "$CONF/previous/"; fi
  cp -p "$CONF/next/api.env" "$CONF/next/sim.env" "$CONF/"
  rm -rf "$CONF/next"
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
  local sha=$1 previous
  [ -f "$CONF/next/api.env" ] || [ -f "$CONF/api.env" ] || die 'no secrets on the server yet'
  docker image inspect "preflop-api:$sha" "preflop-sim:$sha" > /dev/null 2>&1 || die "the images of $sha are not loaded"
  use_staged_secrets
  previous=$(current)
  # The API first: it runs the migrations.
  if ! { up "$sha" api && up "$sha" sim; }; then
    restore_secrets
    [ -n "$previous" ] || die "$sha did not start, and there is no previous release"
    echo "$sha did not start; going back to $previous" >&2
    up "$previous" api sim || die "the previous release $previous did not start either"
    die "$sha was not deployed; $previous is running. The reason is in the container log on the server"
  fi
  mkdir -p "$STATE"
  echo "$sha" > "$STATE/current"
  rm -rf "$CONF/previous"
  # Deploying the running release again keeps the one before it, for a rollback.
  if [ "$previous" != "$sha" ]; then
    remove_old_images "$sha" "${previous:-$sha}" || echo 'could not list the old images' >&2
  fi
  echo "deployed $sha"
}

[ $# -eq 1 ] || refuse
case $1 in
  version) cat "$HERE/deploy.sh" "$HERE/compose.yml" | sha256sum | cut -d' ' -f1 ;;
  secrets) write_secrets ;;
  load) docker load ;;
  status) release=$(current); echo "release: ${release:-none}"; compose "${release:-none}" ps ;;
  'deploy '*)
    sha=${1#deploy }
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || refuse
    deploy "$sha" ;;
  *) refuse ;;
esac
