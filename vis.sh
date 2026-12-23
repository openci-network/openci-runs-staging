#!/bin/bash
# Where does the published run.sh put a job whose directory is in memory? One run per value of OPENCI_VISIBILITY.
set -u; m=/var/tmp/vmem; mkdir -p $m; mount -t tmpfs -o size=5g,mode=755 tmpfs $m || { echo VIS mount-failed; exit 1; }
df -PTm $m /data /home /var/lib /mnt 2>/dev/null | sed 's/^/VIS df /'
one() { # name [value]
  local d=$m/$1; mkdir -m 700 $d; cp openci/{run.sh,sandbox.sh,provision.sh,docker-shim.sh,report.mjs,batch.js} $d/; : >seen.txt; touch on
  ( while [[ -e on ]]; do for w in /data/openci.* /home/openci.* /var/lib/openci.* /mnt/openci.*; do [[ -d $w ]] && echo "disk $w"; done; [[ -L $d/work ]] && echo link; [[ -d $d/work && ! -L $d/work ]] && echo memory; sleep 0.2; done >>seen.txt 2>/dev/null ) & local s=$!
  local -a v=(); (($# > 1)) && v=("OPENCI_VISIBILITY=$2")
  env -u OPENCI_VISIBILITY "${v[@]}" OPENCI_REPO=openci-network/openci-runs-staging OPENCI_SHA=a53e982f8bf09b84f6c979ede95325c7c2518b94 OPENCI_RUN_ID=$(cat /proc/sys/kernel/random/uuid) OPENCI_TIMEOUT_SEC=300 OPENCI_COMMAND_B64= OPENCI_JOB_B64= OPENCI_PROXY_TOKEN= GITHUB_RUN_ID=$RANDOM$RANDOM GITHUB_RUN_ATTEMPT=1 bash $d/run.sh >$1.log 2>&1
  echo "VIS $1 exit $? | $(sed 's#openci\.[A-Za-z0-9]*#openci.X#' seen.txt | sort | uniq -c | tr '\n' ';') | $(sed -n 's/^OPENCI_REPORT://p' $1.log | base64 -d | grep -o '"status":"[a-z]*"')"
  rm -f on; wait $s; w=$(readlink -f $d/work); chmod -R u+w $d $w 2>/dev/null; rm -rf $d $w
}
one public public; one none; one empty ""; one private private; one other PUBLIC
umount $m || true
