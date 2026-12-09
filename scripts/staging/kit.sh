#!/usr/bin/env bash
# scripts/staging/kit.sh <up|down|seed|status|info|prove-no-outbound|record-jmap-fixtures> [<checkout>] [options]
# See scripts/staging/README.md.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
py="${AIRD_STAGING_PYTHON:-$HOME/aird/.venv/bin/python}"
exec "$py" -E -s "$here/kit.py" "$@"
