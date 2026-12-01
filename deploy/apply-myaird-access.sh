#!/usr/bin/env bash
# Run on the edge VPS: Caddy host myaird.com + Authentik Forward-auth for https://myaird.com
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EDGE_CADDY="/opt/edge/caddy/Caddyfile"
COMPOSE_DIR="/opt/edge"

if [[ ! -f "$EDGE_CADDY" ]]; then
  echo "missing $EDGE_CADDY — run this on the edge host" >&2
  exit 1
fi

python3 "$ROOT/deploy/patch-edge-caddy-myaird.py"
python3 "$ROOT/deploy/setup-authentik-myaird.py"

if docker ps --format '{{.Names}}' | grep -qx edge-caddy-1; then
  docker exec edge-caddy-1 caddy reload --config /etc/caddy/Caddyfile 2>/dev/null \
    || docker restart edge-caddy-1
  echo "caddy reloaded"
else
  echo "edge-caddy-1 not running; start it from $COMPOSE_DIR" >&2
  exit 1
fi

echo "verify: curl -sI -H 'Host: myaird.com' http://127.0.0.1/ | head"
curl -sI -H 'Host: myaird.com' http://127.0.0.1/ | head -n 15
echo "verify: curl -sI -H 'Host: dx6si.aiccloud.online' http://127.0.0.1/ | head"
curl -sI -H 'Host: dx6si.aiccloud.online' http://127.0.0.1/ | head -n 15
