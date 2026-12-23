#!/usr/bin/env bash
# tag-bin-for-review.sh — flag every clip in a bin "Green" (skipping already-Green).
#
# Usage:
#   ./tag-bin-for-review.sh <bin-name>

set -euo pipefail

BIN="${1:?Usage: $0 <bin-name>}"

dvr doctor --format json | jq -e '.bridgeStatus == "ok"' >/dev/null || {
  echo "ERROR: DaVinci Resolve bridge is not ready." >&2
  exit 2
}

IDS=$(dvr media list --bin "$BIN" --format json \
        | jq -r '.[] | select(.flags | index("Green") | not) | .id')

if [ -z "$IDS" ]; then
  echo "Nothing to tag in '$BIN' (already Green, or bin is empty)."
  exit 0
fi

# shellcheck disable=SC2086
RESULT=$(dvr media tag $IDS --color Green --format json)
tagged=$(echo "$RESULT" | jq '.tagged | length')
failed=$(echo "$RESULT" | jq '.failed | length')
echo "Tagged $tagged clips Green in '$BIN' (failures: $failed)."
