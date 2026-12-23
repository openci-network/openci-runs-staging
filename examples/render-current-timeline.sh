#!/usr/bin/env bash
# render-current-timeline.sh — render the currently open timeline as 1080p H.264 mp4.
#
# Usage:
#   ./render-current-timeline.sh [output-path]
# Default output: ~/Renders/<projectname>-<timestamp>.mp4

set -euo pipefail

OUT="${1:-$HOME/Renders/$(dvr project current --format json | jq -r .name)-$(date +%Y%m%d-%H%M%S).mp4}"
mkdir -p "$(dirname "$OUT")"

# Preflight
dvr doctor --format json | jq -e '.bridgeStatus == "ok"' >/dev/null || {
  echo "ERROR: DaVinci Resolve bridge is not ready. Open Resolve and try again." >&2
  exit 2
}

# Find an H.264 preset (matches "H.264 Master" / "H.264 Master 1080p" / etc.)
PRESET=$(dvr render presets --format json | jq -r '.[] | select(test("H\\.264"; "i"))' | head -1)
[ -n "$PRESET" ] || { echo "ERROR: no H.264 preset available in this project." >&2; exit 1; }

echo "Submitting render with preset: $PRESET → $OUT"
JOB=$(dvr render submit --preset "$PRESET" --timeline cur --output "$OUT" --start --format json | jq -r .jobId)

echo "Waiting on job $JOB …"
dvr render wait "$JOB" --format json | jq -r '"status: \(.status)  progress: \(.progress)%"'
