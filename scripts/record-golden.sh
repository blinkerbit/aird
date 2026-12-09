#!/usr/bin/env bash
# Record the golden fixtures from another commit, normally main: the kept
# engines' behaviour and wire formats as they are there (plan: "Golden tests
# recorded from main must pass"). Writes tests/js/golden/fixtures/*.json and
# tests/next/golden/*.json; review the diff and commit them.
#
#   scripts/record-golden.sh [ref]      # default: main
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ref="${1:-main}"
commit="$(git -C "$root" rev-parse --verify --quiet "${ref}^{commit}")" || {
  echo "record-golden: unknown ref ${ref}" >&2
  exit 2
}
tree="$root/node_modules/.cache/aird-golden/$commit"
rm -rf "$tree"
mkdir -p "$tree"
trap 'rm -rf "$tree"' EXIT
git -C "$root" archive "$commit" aird | tar -x -C "$tree"
cd "$root"
GOLDEN_RECORD=1 GOLDEN_FROM="$tree/aird/static/js" nice -n 10 npx vitest run tests/js/golden
GOLDEN_RECORD=1 GOLDEN_FROM="$tree" nice -n 10 scripts/pytest-next.sh tests/next/test_next_golden_wire.py -q -p no:cacheprovider
for dir in tests/js/golden/fixtures tests/next/golden; do
  printf '{\n  "ref": "%s",\n  "commit": "%s"\n}\n' "$ref" "$commit" > "$dir/SOURCE.json"
done
echo "record-golden: recorded from ${ref} (${commit})"
