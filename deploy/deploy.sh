#!/usr/bin/env bash
# Put the live demo on a Linux host that has Docker with the compose plugin.
#
#   deploy/deploy.sh <ssh-host> [remote-dir]
#
# remote-dir defaults to giveswipe, relative to the remote home. The script:
#   1. copies this working tree to <remote-dir>/src with rsync. It leaves out
#      .git, node_modules, the native folders and databases, and deletes
#      nothing on the host.
#   2. makes sure <remote-dir>/src/deploy/.env has an ADMIN_TOKEN. A new one is
#      generated on the host and never shown; an existing one is left alone.
#   3. builds and starts deploy/compose.live.yml as the compose project
#      "giveswipe". The database lives in <remote-dir>/src/deploy/data.
#   4. waits for /api/health on the host's loopback port (8797 unless
#      GIVESWIPE_PORT says otherwise) and prints what it answers.
#
# Safe to re-run. GIVESWIPE_PORT, CASHU_MINT_URL, PAYOUT_MIN_CENTS,
# SETTLE_INTERVAL_MS and TRUST_PROXY are passed to the host when set here. To
# make one stick for later runs, put it in deploy/.env on the host instead.
set -euo pipefail

usage() {
  echo "usage: deploy/deploy.sh <ssh-host> [remote-dir]" >&2
  exit 2
}

if [ $# -lt 1 ] || [ $# -gt 2 ]; then usage; fi
host=$1
dir=${2:-giveswipe}

case $host in '' | -*) usage ;; esac
# The remote dir ends up inside remote commands, so keep it to plain characters.
plain_path='^[A-Za-z0-9._/][A-Za-z0-9._/-]*$'
if [[ ! $dir =~ $plain_path ]]; then
  echo "remote-dir may only contain letters, digits, dots, dashes, underscores and slashes" >&2
  exit 2
fi
for tool in ssh rsync; do
  if ! command -v "$tool" >/dev/null; then
    echo "$tool is needed on this machine" >&2
    exit 1
  fi
done

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# What runs on the host. The settings travel as the first lines of the script,
# so nothing depends on how the remote login shell handles quotes.
remote_script() {
  local name
  printf 'dir=%q\n' "$dir"
  for name in GIVESWIPE_PORT CASHU_MINT_URL PAYOUT_MIN_CENTS SETTLE_INTERVAL_MS TRUST_PROXY; do
    if [ -n "${!name:-}" ]; then printf 'export %s=%q\n' "$name" "${!name}"; fi
  done
  cat <<'REMOTE'
set -euo pipefail

dc() { docker compose -f deploy/compose.live.yml -p giveswipe "$@" </dev/null; }

# GET http://<host>:<port><path> from this machine and print the body.
# Fails unless the answer is a 200.
get() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 5 "http://$1:$2$3"
    return
  fi
  # No curl here. bash can speak enough HTTP by itself.
  local answer
  answer=$( (exec 3<>"/dev/tcp/$1/$2" && printf 'GET %s HTTP/1.0\r\nHost: %s\r\n\r\n' "$3" "$1" >&3 && cat <&3) 2>/dev/null) || return 1
  case $answer in
    HTTP/1.?\ 200*) printf '%s\n' "${answer##*$'\r\n\r\n'}" ;;
    *) return 1 ;;
  esac
}

main() {
  cd -- "$dir/src"
  if ! docker compose version >/dev/null 2>&1; then
    echo "this host needs Docker with the compose plugin (docker compose)" >&2
    exit 1
  fi

  mkdir -p deploy/data
  if [ -f deploy/.env ] && grep -Eq '^(export +)?ADMIN_TOKEN=.+' deploy/.env; then
    echo "    deploy/.env already has an ADMIN_TOKEN; left as it is"
  else
    local token
    token=$(openssl rand -base64 24)
    if [ "${#token}" -lt 32 ]; then
      echo "openssl did not return a token" >&2
      exit 1
    fi
    (
      umask 077
      # Keep whatever else is in the file, and start on a line of its own.
      if [ -s deploy/.env ] && [ -n "$(tail -c 1 deploy/.env)" ]; then echo >>deploy/.env; fi
      printf 'ADMIN_TOKEN=%s\n' "$token" >>deploy/.env
    )
    chmod 600 deploy/.env
    echo "    made a new ADMIN_TOKEN in deploy/.env on the host (not shown here)"
  fi

  echo "==> building the image"
  dc build

  # The image runs as uid 1000. If that user cannot write to the data folder
  # (the login here has another uid), hand the folder over to it.
  if ! dc run --rm --no-deps -T --entrypoint sh app -c 'test -w /data'; then
    echo "    deploy/data is not writable by the container's user; giving it to uid 1000"
    dc run --rm --no-deps -T --user 0:0 --entrypoint chown app -R node:node /data
  fi

  echo "==> starting"
  dc up -d

  local addr body tries=0
  addr=$(dc port app 8787 2>/dev/null) || addr=
  if [ -z "$addr" ]; then addr="127.0.0.1:${GIVESWIPE_PORT:-8797}"; fi
  echo "==> waiting for http://$addr/api/health"
  until body=$(get "${addr%:*}" "${addr##*:}" /api/health 2>/dev/null) && [ -n "$body" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      echo "no answer after two minutes. The container's last lines:" >&2
      dc logs --no-color --tail 40 app >&2 || true
      exit 1
    fi
    sleep 2
  done
  printf '%s\n' "$body"
  echo "==> GiveSwipe answers on http://$addr on the host (loopback only)"
}

main
REMOTE
}

echo "==> copying the working tree to $host:$dir/src"
ssh "$host" "mkdir -p -- '$dir/src'"
rsync -az \
  --exclude=/.git \
  --exclude=node_modules \
  --exclude=/ios \
  --exclude=/android \
  --exclude=/.expo \
  --exclude=/dist \
  --exclude=/backend \
  --exclude=/video \
  --exclude=/.claude \
  --exclude='*.db' \
  --exclude='*.db-shm' \
  --exclude='*.db-wal' \
  --exclude=/server/public/app \
  --exclude=/deploy/.env \
  --exclude=/deploy/data \
  --exclude=.DS_Store \
  "$root/" "$host:$dir/src/"

echo "==> setting up on $host"
remote_script | ssh "$host" bash -s

echo "==> done. Point your reverse proxy or tunnel at that address on $host."
echo "    The admin token is the ADMIN_TOKEN line of $dir/src/deploy/.env there."
