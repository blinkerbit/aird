#!/usr/bin/env bash
# Start the throwaway staging Stalwart, shared by every aird-next worktree.
#
#   scripts/staging/stalwart-up.sh             create it, or start it if it exists
#   scripts/staging/stalwart-up.sh --recreate  make the container again from this script
#                                              (keeps its data and credentials; ~10 s outage
#                                              for every worktree, so check no one is mid-test)
#   scripts/staging/stalwart-up.sh --reset     delete it and all its data, then create it
#
# Published like production's listeners (no 587 or 143 there: 587 is the host's
# Outlook proxy): HTTP/JMAP 28080, SMTP 28025 (MX, no AUTH), submission 28465
# (implicit TLS, AUTH), IMAPS 28993.
#
# Same image as production, pinned by image id, with its own volumes. Published
# only on 127.0.0.1, ports 28xxx (the staging guard in aird/next/core/staging.py
# allows nothing else). Admin credentials are made here, kept in $STATE (mode 600)
# and never printed. Docker needs root on this server, so every call is
# `sudo -n docker`, and only on names starting aird-staging-.
#
# A staging Aird reaches it with:
#   AIRD_STAGING=1 AIRD_STALWART_URL=http://127.0.0.1:28080 AIRD_STALWART_TOKEN=<from setup>
#   AIRD_MAIL_ENV=<a staging mail.env that exists>
# (Set both Stalwart variables explicitly: mail.env never overrides a variable that
# is already set, and a missing AIRD_MAIL_ENV file falls back to production's.)
set -euo pipefail

IMAGE="sha256:7e81ee9912eb3b45eee2e5b75c3c85b316162fdb88257c22a891506d19e4ffa2"
NAME="aird-staging-stalwart"
ETC_VOLUME="aird-staging-stalwart-etc"
DATA_VOLUME="aird-staging-stalwart-data"
STATE="${AIRD_STAGING_STATE:-$HOME/.config/aird-next/staging}"
HOSTNAME_FQDN="mail.staging.test"
HTTP_PORT=28080
# container port -> 127.0.0.1 port
PORTS=("8080:${HTTP_PORT}" "25:28025" "465:28465" "993:28993")

docker() { sudo -n docker "$@"; }

exists() { docker container inspect "$NAME" >/dev/null 2>&1; }

wait_healthy() {
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${HTTP_PORT}/healthz/live" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "stalwart-up: $NAME did not answer on 127.0.0.1:${HTTP_PORT} within 60 s" >&2
  return 1
}

# The administrator is Stalwart's recovery admin (STALWART_RECOVERY_ADMIN), with a
# random password made here. It lives in two mode-600 files: stalwart.env, which
# docker reads at start, and admin.env, for scripts. It is never printed.
make_admin_credentials() {
  mkdir -p "$STATE"
  chmod 700 "$STATE"
  if [ -s "$STATE/stalwart.env" ] && [ -s "$STATE/admin.env" ]; then
    return 0
  fi
  local secret
  secret="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)"
  (
    umask 077
    printf 'STALWART_RECOVERY_ADMIN=admin:%s\n' "$secret" >"$STATE/stalwart.env"
    printf 'STALWART_URL=http://127.0.0.1:%s\nSTALWART_ADMIN_USER=admin\nSTALWART_ADMIN_PASSWORD=%s\n' \
      "$HTTP_PORT" "$secret" >"$STATE/admin.env"
  )
}

# Sign in as the admin; the password goes to curl on stdin, not in its arguments.
check_admin() {
  local password
  password="$(sed -n 's/^STALWART_ADMIN_PASSWORD=//p' "$STATE/admin.env")"
  if printf 'user = "admin:%s"\n' "$password" |
    curl -fsS -o /dev/null -K - "http://127.0.0.1:${HTTP_PORT}/jmap/session"; then
    echo "stalwart-up: admin sign-in works (credentials in $STATE/admin.env)"
  else
    echo "stalwart-up: admin sign-in failed" >&2
    return 1
  fi
}

# The published ports as "container:host" lines, sorted, from docker or from PORTS.
published_ports() {
  docker container inspect "$NAME" --format \
    '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{$p}} {{.HostPort}}{{"\n"}}{{end}}{{end}}' |
    sed -n 's#^\([0-9]*\)/tcp \([0-9]*\)$#\1:\2#p' | sort
}
wanted_ports() { printf '%s\n' "${PORTS[@]}" | sort; }

if [ "${1:-}" = "--recreate" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "stalwart-up: removed the $NAME container; its volumes and credentials stay"
elif [ "${1:-}" = "--reset" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$ETC_VOLUME" "$DATA_VOLUME" >/dev/null 2>&1 || true
  rm -f "$STATE/admin.env" "$STATE/stalwart.env"
  echo "stalwart-up: removed $NAME, its volumes and its credentials"
fi

if exists; then
  docker start "$NAME" >/dev/null
  wait_healthy
  check_admin
  if [ "$(published_ports)" != "$(wanted_ports)" ]; then
    echo "stalwart-up: $NAME publishes $(published_ports | tr '\n' ' ')but this script wants" \
      "$(wanted_ports | tr '\n' ' ')- run stalwart-up.sh --recreate when no one is using it" >&2
  fi
  echo "stalwart-up: $NAME is running on 127.0.0.1:${HTTP_PORT}"
  exit 0
fi

make_admin_credentials
docker volume create "$ETC_VOLUME" >/dev/null
docker volume create "$DATA_VOLUME" >/dev/null
# Store-only config, like production's: everything else lives in the database.
printf '%s\n' '{"@type":"RocksDb","path":"/var/lib/stalwart/","blobSize":4096,"bufferSize":134217728,"poolWorkers":null,"cacheSize":null}' |
  docker run --rm -i --network none -v "$ETC_VOLUME:/etc/stalwart" --entrypoint /bin/sh "$IMAGE" \
    -c 'umask 077 && cat > /etc/stalwart/config.json'

publish=()
for pair in "${PORTS[@]}"; do
  publish+=(-p "127.0.0.1:${pair#*:}:${pair%%:*}")
done

docker run -d --name "$NAME" --hostname "$HOSTNAME_FQDN" \
  --label aird.staging=1 \
  --restart unless-stopped \
  --memory 1g --cpus 1 --pids-limit 512 \
  -e STALWART_HOSTNAME="$HOSTNAME_FQDN" \
  -e STALWART_HEALTHCHECK_URL="http://127.0.0.1:8080/healthz/live" \
  --env-file "$STATE/stalwart.env" \
  -v "$ETC_VOLUME:/etc/stalwart" \
  -v "$DATA_VOLUME:/var/lib/stalwart" \
  "${publish[@]}" \
  "$IMAGE" >/dev/null

wait_healthy
check_admin
echo "stalwart-up: $NAME is running: HTTP/JMAP 127.0.0.1:${HTTP_PORT}, SMTP 28025, submission 28465 (TLS), IMAPS 28993"
