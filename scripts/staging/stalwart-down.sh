#!/usr/bin/env bash
# Stop the staging Stalwart. Its data stays; stalwart-up.sh starts it again.
#   scripts/staging/stalwart-down.sh           stop it
#   scripts/staging/stalwart-down.sh --purge   also delete its volumes and saved credentials
set -euo pipefail
NAME="aird-staging-stalwart"
STATE="${AIRD_STAGING_STATE:-$HOME/.config/aird-next/staging}"
sudo -n docker stop "$NAME" >/dev/null 2>&1 || true
if [ "${1:-}" = "--purge" ]; then
  sudo -n docker rm -f "$NAME" >/dev/null 2>&1 || true
  sudo -n docker volume rm aird-staging-stalwart-etc aird-staging-stalwart-data >/dev/null 2>&1 || true
  rm -f "$STATE/admin.env" "$STATE/stalwart.env"
  echo "stalwart-down: removed $NAME, its volumes and saved credentials"
else
  echo "stalwart-down: stopped $NAME"
fi
