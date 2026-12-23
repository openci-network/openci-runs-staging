#!/bin/bash
# The same checks as "a repository's own sandbox inside the job" in runner/test/command-mode.test.ts.
bad=0; ok() { local n=$1; shift; if "$@" >/tmp/o 2>&1; then echo "NESTED ok: $n"; else echo "NESTED FAIL: $n: $(tail -1 /tmp/o)"; bad=1; fi; }
command -v bwrap >/dev/null || (apt-get update && apt-get install -y bubblewrap) >/dev/null 2>&1
ok "bwrap ro" bwrap --ro-bind / / true
ok "bwrap pid net" bwrap --unshare-pid --unshare-net --ro-bind / / true
ok "bwrap all" bwrap --unshare-all --ro-bind / / --proc /proc --dev /dev true
ok "unshare -Ur" unshare -Ur true
b=0; mount -o remount,rw,bind /opt/openci 2>/dev/null && { echo BROKEN-remount; b=1; }; (echo x > /opt/openci/entry.sh) 2>/dev/null && { echo BROKEN-write; b=1; }; umount -l /opt/openci 2>/dev/null && { echo BROKEN-umount; b=1; }
nsenter -t 1 -U -m true 2>/dev/null && { echo BROKEN-nsenter; b=1; }; ls /proc/1/root/ >/dev/null 2>&1 && { echo BROKEN-root; b=1; }; [ -s /opt/openci/entry.sh ] || { echo BROKEN-gone; b=1; }
[ $b = 0 ] && echo "NESTED ok: mounts and outer layer closed" || bad=1
exit $bad
