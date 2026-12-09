#!/usr/bin/env bash
# Run pytest from this checkout without installing anything into Aird's venv.
#
#   scripts/pytest-next.sh                 tests/next
#   scripts/pytest-next.sh tests/test_pwa.py -k manifest
#
# Uses the interpreter in AIRD_TEST_PYTHON (default: the deployed Aird's venv, so
# tests run on the same Python and packages as production) plus the test-only
# packages it lacks, installed once into AIRD_TEST_EXTRAS (default
# ~/.cache/aird-next/pyextras). This checkout comes first on the path, so the code
# under test is this checkout's, never the deployed copy. Runs niced with two
# workers, because the server also runs production.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
python="${AIRD_TEST_PYTHON:-$HOME/aird/.venv/bin/python}"
extras="${AIRD_TEST_EXTRAS:-$HOME/.cache/aird-next/pyextras}"
workers="${AIRD_TEST_WORKERS:-2}"

if [ ! -x "$python" ]; then
  echo "pytest-next: no interpreter at $python (set AIRD_TEST_PYTHON)" >&2
  exit 2
fi
case "$extras" in
  "$root"/*) echo "pytest-next: AIRD_TEST_EXTRAS must be outside the checkout" >&2; exit 2 ;;
esac

stamp="$extras/.ready-v1"
if [ ! -f "$stamp" ]; then
  mkdir -p "$extras"
  uv pip install --quiet --python "$python" --target "$extras" --no-deps \
    "pytest-xdist==3.8.0" "execnet==2.1.2" "fastjsonschema==2.21.2"
  touch "$stamp"
fi

cd "$root"
[ "$#" -gt 0 ] || set -- tests/next
export PYTHONPATH="$root:$extras${PYTHONPATH:+:$PYTHONPATH}"
exec nice -n 10 ionice -c3 "$python" -m pytest -o addopts='' -p xdist -n "$workers" -m "not slow" "$@"
