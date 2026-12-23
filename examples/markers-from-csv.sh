#!/usr/bin/env bash
# markers-from-csv.sh — drop markers on the current timeline from a CSV of (timecode,label).
#
# Usage:
#   ./markers-from-csv.sh <chapters.csv> [color]
#
# CSV format (no header, one row per marker):
#   00:00:00:00,intro
#   00:01:30:00,demo
#   00:04:15:00,outro

set -euo pipefail

CSV="${1:?Usage: $0 <chapters.csv> [color]}"
COLOR="${2:-Sky}"

[ -f "$CSV" ] || { echo "ERROR: $CSV not found." >&2; exit 1; }

dvr doctor --format json | jq -e '.bridgeStatus == "ok"' >/dev/null || {
  echo "ERROR: DaVinci Resolve bridge is not ready." >&2
  exit 2
}

added=0
while IFS=, read -r tc label; do
  # skip empty/comment rows
  [ -z "$tc" ] && continue
  [[ "$tc" =~ ^# ]] && continue
  dvr timeline marker add --at "$tc" --name "$label" --color "$COLOR" --format json >/dev/null
  added=$((added + 1))
done < "$CSV"

echo "Added $added markers (color: $COLOR)."
dvr timeline marker list --format json | jq -r '.[] | "  \(.timecode) → \(.name)"'
