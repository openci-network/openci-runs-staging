#!/bin/bash
# usage: box-run.sh <publication dir> <owner/name> <sha> [job_b64]   Runs one job as the workflow does and prints its report as JSON.
# <publication dir> holds openci/ (run.sh, batch.js, ...). BOX_TMP names the directory of the job (default: a new one in /var/tmp).
set -u
src=$1 repo=$2 sha=$3 job_b64=${4-}
dir=$(mktemp -d "${BOX_TMP:-/var/tmp}/box.XXXXXX") || exit 2
cp "$src"/openci/{run.sh,sandbox.sh,provision.sh,docker-shim.sh,report.mjs,batch.js} "$dir/" || exit 2
OPENCI_REPO=$repo OPENCI_SHA=$sha OPENCI_RUN_ID=$(cat /proc/sys/kernel/random/uuid) OPENCI_TIMEOUT_SEC=${BOX_TIMEOUT:-1800} \
  OPENCI_COMMAND_B64= OPENCI_JOB_B64=$job_b64 OPENCI_PROXY_TOKEN= OPENCI_VISIBILITY=public \
  GITHUB_RUN_ID=$(date +%s)$RANDOM GITHUB_RUN_ATTEMPT=1 bash "$dir/run.sh" >"$dir.log" 2>&1
echo "exit $?  log $dir.log"
sed -n 's/^OPENCI_REPORT://p' "$dir.log" | base64 -d; echo
work=$(readlink -f "$dir/work" || true)
chmod -R u+w "$dir" ${work:+"$work"} 2>/dev/null; rm -rf "$dir" ${work:+"$work"}
