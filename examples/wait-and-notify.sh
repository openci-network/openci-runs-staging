#!/usr/bin/env bash
# wait-and-notify.sh — block on a render job and post a native macOS notification.
#
# Usage:
#   ./wait-and-notify.sh <jobId> [poll-interval-seconds]
#
# Lives well in a `&` background pipeline:
#   JOB=$(dvr render submit … --format json | jq -r .jobId)
#   ./wait-and-notify.sh "$JOB" &

set -euo pipefail

JOB="${1:?Usage: $0 <jobId> [poll-interval-seconds]}"
INTERVAL="${2:-2}"

RESULT=$(dvr render wait "$JOB" --interval "$INTERVAL" --format json)
STATUS=$(echo "$RESULT" | jq -r .status)
PROGRESS=$(echo "$RESULT" | jq -r .progress)

case "$STATUS" in
  completed) MSG="Render $JOB completed (100%)." ;;
  failed)    MSG="Render $JOB FAILED at $PROGRESS%." ;;
  cancelled) MSG="Render $JOB was cancelled at $PROGRESS%." ;;
  *)         MSG="Render $JOB ended in unknown state '$STATUS' at $PROGRESS%." ;;
esac

echo "$MSG"

if [ "$(uname)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
  osascript -e "display notification \"$MSG\" with title \"dvr render\""
fi

[ "$STATUS" = "completed" ] || exit 1
