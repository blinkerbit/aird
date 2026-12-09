#!/usr/bin/env bash
# scripts/staging/down.sh [<checkout>] [options]: see scripts/staging/README.md.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
py="${AIRD_STAGING_PYTHON:-$HOME/aird/.venv/bin/python}"
exec "$py" -E -s "$here/kit.py" down "$@"
