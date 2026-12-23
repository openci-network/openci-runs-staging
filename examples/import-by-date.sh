#!/usr/bin/env bash
# import-by-date.sh — import each YYYY-MM-DD subfolder of a footage root into a per-date bin.
#
# Usage:
#   ./import-by-date.sh [footage-root]
# Default root: ~/footage
#
# Expected layout:
#   ~/footage/
#     2026-05-15/  ← becomes bin "2026-05-15"
#       shot_001.mov
#       shot_002.mov
#     2026-05-16/

set -euo pipefail

ROOT="${1:-$HOME/footage}"
[ -d "$ROOT" ] || { echo "ERROR: $ROOT is not a directory." >&2; exit 1; }

dvr doctor --format json | jq -e '.bridgeStatus == "ok"' >/dev/null || {
  echo "ERROR: DaVinci Resolve bridge is not ready." >&2
  exit 2
}

shopt -s nullglob
for day_dir in "$ROOT"/*/; do
  day=$(basename "$day_dir")
  count=$(dvr media import "$day_dir" --bin "$day" --recursive --format json | jq '.imported | length')
  echo "$day: imported $count clips"
done
