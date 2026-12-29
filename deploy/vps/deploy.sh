#!/bin/bash
# The only command the staging deploy key may run on the server (docs/18-staging.md, "The server").
# sshd passes the client's whole request as one argument; anything not listed here is refused, so the
# key held by GitHub gives no shell and cannot change this script, compose.yml or anything else.
#
#   version         checksum of the installed files, compared with the commit being deployed
#   release <sha>   stdin: NAME=<base64> lines, an empty line, then the gzipped `docker save` archive of the
#                   two images; starts that release with those secrets
#   deploy <sha>    starts a release whose images are still here with the secrets now in use
#   rollback        starts the previous release with the secrets it ran with
#   status          the running and previous release, and the containers
#
# Each of the three that start something holds one lock from beginning to end, and goes back to the running
# release and its secrets if the new one does not become ready.
#
# Each set of secrets is a folder of its own, $CONF/sets/<set>, never changed once written. $STATE/current
# has the running commit and its set on the first line and the previous release on the second, and is
# replaced in one step after the release is ready. So a deploy that is cut off anywhere leaves the last
# good release on record with its own secrets.
#
# $CONF/mfa-key has the MFA_ENCRYPTION_KEY from the moment an API may first have used it. The API encrypts
# authenticator secrets as soon as it has a key, so from then on every release, older ones too, gets that key.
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

# Through cat: after a failed write to a client that has gone, bash may put the text into its next output,
# such as a $(…). And not being heard is no reason to stop.
say() { printf '%s\n' "$1" | cat 2> /dev/null || true; }
die() { say "preflop-deploy: $1" >&2; exit "${2:-1}"; }
refuse() { die 'refused: expected version, release <commit>, deploy <commit>, rollback or status' 2; }

compose() { # tag, set, arguments…
  local tag=$1 set=$2; shift 2
  PREFLOP_TAG=$tag PREFLOP_CONF=$CONF/sets/$set docker compose --project-name preflop --file "$HERE/compose.yml" "$@"
}
up() { # tag, set, services…
  local tag=$1 set=$2; shift 2
  # Into a file: writing to a client that has gone would stop Compose, and with it the way back.
  compose "$tag" "$set" up --detach --no-build --pull never --wait --wait-timeout "$READY_TIMEOUT_S" "$@" >> "$STATE/up.log" 2>&1
}
read_file() { if [ -f "$1" ]; then cat "$1"; fi; }
replace_file() { # path, content
  # Joined by &&: a caller's || turns `set -e` off in here.
  printf '%s\n' "$2" > "$1.new" &&
    mv -f "$1.new" "$1"
}
current_sha=''; current_set=''; previous_sha=''; previous_set=''
read_current() {
  { read -r current_sha current_set && read -r previous_sha previous_set; } <<< "$(read_file "$STATE/current")" || true
}
begin_change() { # one change at a time, from the workflow or by hand; the lock goes when the script ends
  local key
  mkdir -p "$STATE"
  exec 9> "$STATE/lock"
  flock -w "$LOCK_TIMEOUT_S" 9 || die 'another deploy is running'
  read_current
  if [ -n "$current_sha" ] && [ ! -f "$CONF/sets/$current_set/api.env" ]; then
    die "$STATE/current does not name the secrets of the running release"
  fi
  trap remove_unused_secrets EXIT # however this run ends
  if [ -n "$current_set" ] && [ ! -s "$CONF/mfa-key" ] && key=$(mfa_key "$current_set"); then
    replace_file "$CONF/mfa-key" "$key"
  fi
  trap '' HUP PIPE # a client that disconnects does not stop a change halfway
  : > "$STATE/up.log"
}

new_set='' # the set written by this run
write_secrets() { # reads stdin up to the empty line, and leaves the rest for `docker load`
  local tmp entry name encoded value line key complete=''
  mkdir -p "$CONF/sets"
  tmp=$(mktemp -d "$CONF/sets/XXXXXX")
  : > "$tmp/api.env"; : > "$tmp/sim.env"
  # Split by hand: `IFS='=' read name encoded` would drop the value's base64 padding.
  while read -r entry; do
    if [ -z "$entry" ]; then complete=1; break; fi
    name=${entry%%=*} encoded=${entry#*=}
    # The x keeps line breaks at the end, which $(…) would drop, for the check below to see.
    value=$(printf '%s' "$encoded" | base64 -d 2>/dev/null && printf x) || die "$name is not valid base64"
    value=${value%x}
    [ -n "$value" ] || die "$name is empty"
    # Values are written in single quotes, which Compose takes literally, except a backslash before the last one.
    case $value in *"'"* | *$'\n'* | *$'\r'* | *\\) die "$name has a quote, a line break or a backslash at the end" ;; esac
    # The API does not start with another kind of key, and the running release is about to get this one too.
    if [ "$name" = MFA_ENCRYPTION_KEY ] && ! [[ $value =~ ^[A-Za-z0-9+/]{43}=?$ ]]; then die "$name is not 32 bytes in base64"; fi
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
  [ -n "$complete" ] || die 'the secrets did not arrive whole'
  grep -q '^DATABASE_URL=' "$tmp/api.env" || die 'DATABASE_URL is missing'
  # Only the first console admin needs them: accounts already in the database stay as they are.
  case $(grep -c '^ADMIN_' "$tmp/sim.env" || true) in
    0) say 'no ADMIN_EMAIL and ADMIN_PASSWORD: the simulator creates no console admin' ;;
    2) ;;
    *) die 'ADMIN_EMAIL and ADMIN_PASSWORD go together' ;;
  esac
  key=$(read_file "$CONF/mfa-key")
  if [ -n "$key" ]; then
    grep -qxF -- "$key" "$tmp/api.env" || die 'MFA_ENCRYPTION_KEY differs from the one in use: accounts with 2FA could not sign in'
  fi
  new_set=$(basename "$tmp")
}

mfa_key() { grep '^MFA_ENCRYPTION_KEY=' "$CONF/sets/$1/api.env"; } # set
# Prints the set to use: the given one, or a copy of it with the key added if it was written before the key.
with_key() { # set
  local key tmp
  key=$(read_file "$CONF/mfa-key")
  if [ -z "$key" ] || mfa_key "$1" > /dev/null; then echo "$1"; return; fi
  # Joined by &&: `set -e` does not reach into $(…).
  tmp=$(mktemp -d "$CONF/sets/XXXXXX") &&
    cp "$CONF/sets/$1/api.env" "$CONF/sets/$1/sim.env" "$tmp/" &&
    printf '%s\n' "$key" >> "$tmp/api.env" &&
    basename "$tmp"
}

record() { # sha, set, previous sha, previous set
  replace_file "$STATE/current" "$1 $2${3:+$'\n'$3 $4}"
}

remove_unused_secrets() {
  local folder
  read_current # the record decides: this run may have ended just before or after replacing it
  if [ -z "$current_set" ] && [ -e "$STATE/current" ]; then return; fi
  for folder in "$CONF"/sets/*; do
    case ${folder##*/} in "$current_set" | "$previous_set") ;; *) rm -rf "$folder" ;; esac
  done
}

remove_old_images() { # keep, keep
  local image
  docker image ls --format '{{.Repository}}:{{.Tag}}' | while read -r image; do
    case $image in
      "preflop-api:$1" | "preflop-sim:$1" | "preflop-api:$2" | "preflop-sim:$2") ;;
      preflop-api:* | preflop-sim:*) docker image rm "$image" > /dev/null || say "could not remove $image" >&2 ;;
    esac
  done
}

has_images() { docker image inspect "preflop-api:$1" "preflop-sim:$1" > /dev/null 2>&1; } # tag
load_images() { # tag
  # A new build of a release kept for going back must not take the place of the one known to start.
  if { [ "$1" = "$current_sha" ] || [ "$1" = "$previous_sha" ]; } && has_images "$1"; then
    say "keeping the images of $1 already on the server"
    gzip -t || die 'the images did not arrive whole'
  else
    docker load
  fi
}

start() { # tag, set
  local sha=$1 set key fallback=''
  has_images "$sha" || die "the images of $sha are not on the server"
  if [ ! -s "$CONF/mfa-key" ] && key=$(mfa_key "$2"); then replace_file "$CONF/mfa-key" "$key"; fi
  set=$(with_key "$2")
  # Before anything is started: once it is, nothing but the containers may stand in the way back.
  if [ -n "$current_set" ]; then fallback=$(with_key "$current_set"); fi
  # The API first: it runs the migrations.
  if ! { up "$sha" "$set" api && up "$sha" "$set" sim; }; then
    [ -n "$current_sha" ] || die "$sha did not start, and there is no previous release"
    say "$sha did not start; going back to $current_sha" >&2
    if [ "$fallback" != "$current_set" ]; then
      record "$current_sha" "$fallback" "$previous_sha" "$previous_set" || say 'could not update the record' >&2
    fi
    up "$current_sha" "$fallback" api sim || die "the previous release $current_sha did not start either"
    die "$sha was not deployed; $current_sha is running. The reason is in $STATE/up.log or the container log on the server"
  fi
  # Starting the running release again keeps the one before it, for a rollback.
  if [ "$current_sha" != "$sha" ]; then previous_sha=$current_sha previous_set=$current_set; fi
  record "$sha" "$set" "$previous_sha" "$previous_set"
  current_sha=$sha current_set=$set
  remove_old_images "$sha" "$previous_sha" || say 'could not list the old images' >&2
  say "deployed $sha"
}

commit_of() { # request; prints the commit it names
  local sha=${1#* }
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || refuse
  echo "$sha"
}

[ $# -eq 1 ] || refuse
case $1 in
  version) cat "$HERE/deploy.sh" "$HERE/compose.yml" | sha256sum | cut -d' ' -f1 ;;
  status)
    read_current
    echo "release: ${current_sha:-none}"
    echo "previous: ${previous_sha:-none}"
    if docker ps --all --filter label=com.docker.compose.project=preflop --format '{{.Image}}' | grep -qv ":${current_sha:-none}$"; then
      echo 'the containers below are not all of that release: a deploy is running, or was cut off and must be repeated'
    fi
    docker ps --all --filter label=com.docker.compose.project=preflop --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' ;;
  'release '*)
    sha=$(commit_of "$1")
    begin_change
    write_secrets
    load_images "$sha"
    start "$sha" "$new_set" ;;
  'deploy '*)
    sha=$(commit_of "$1")
    begin_change
    [ -n "$current_set" ] || die 'no release on the server yet'
    start "$sha" "$current_set" ;;
  rollback)
    begin_change
    [ -n "$previous_sha" ] || die 'there is no previous release'
    [ -f "$CONF/sets/$previous_set/api.env" ] || die 'the secrets of the previous release are missing'
    start "$previous_sha" "$previous_set" ;;
  *) refuse ;;
esac
