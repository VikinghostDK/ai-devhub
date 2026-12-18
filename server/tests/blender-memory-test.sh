#!/usr/bin/env bash
# Under the real runner unit (aiws@<the last tab>, with a stand-in ExecStart): a 3 GB Blender job runs; a job past
# the tab's 4 GB cap is killed by the kernel, and never the runner; the unit keeps running; the
# container stays usable meanwhile. Run as root after install.sh --with-blender. Leaves the runner as it was.
set -uo pipefail
pass=0; fail=0
ok() { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
. /opt/aiws/server/bin/aiws-tabs-lib.sh
c=$(tabs_list | tail -1 | cut -d' ' -f1); u=ai-$c; out=/home/$u/run/oom-test
cg=/sys/fs/cgroup/system.slice/system-aiws.slice/aiws@$c.service
[ -d "$cg" ] || cg=$(dirname "$(find /sys/fs/cgroup -path "*aiws@$c.service/memory.max" | head -1)")
d=/run/systemd/system/aiws@$c.service.d
mkdir -p "$d"
printf '[Service]\nExecStart=\nExecStart=/usr/bin/bash /opt/aiws/server/tests/blender-oom-job.sh\n' > "$d/oom-test.conf"
systemctl daemon-reload
systemctl restart "aiws@$c"
cg=$(dirname "$(find /sys/fs/cgroup -path "*aiws@$c.service/memory.max" | head -1)")
echo "  cap: $(cat "$cg/memory.max") bytes, swap cap $(cat "$cg/memory.swap.max")"
# Meanwhile: how long does nginx take to answer, and how much memory is left on the whole container?
worst=0; minavail=999999; t0=$(date +%s)
while [ ! -f "$out/done" ] && [ $(( $(date +%s) - t0 )) -lt 400 ]; do
  ms=$(curl -s -o /dev/null -m 10 -w '%{time_total}' http://127.0.0.1/ | awk '{printf "%d", $1*1000}')
  [ "${ms:-10000}" -gt "$worst" ] && worst=$ms
  av=$(awk '/MemAvailable/ {printf "%d", $2/1024}' /proc/meminfo); [ "$av" -lt "$minavail" ] && minavail=$av
  sleep 0.5
done
code() { cat "$out/$1.code" 2>/dev/null || echo none; }
[ -f "$out/done" ] && ok "all three jobs finished within the time" || bad "the jobs did not finish"
[ "$(code fits3g)" = 0 ] && grep -q 'allocated 3000 MB' "$out/fits3g.log" && ok "a 3 GB Blender job runs to the end under the unit" || bad "the 3 GB job: exit $(code fits3g): $(tail -2 "$out/fits3g.log" | tr '\n' ' ')"
secs() { cat "$out/$1.secs" 2>/dev/null || echo 999; }
# Killed for memory: the wrapper says so (it saw SIGKILL), or the direct run ends with 137 (SIGKILL); and fast.
{ grep -q 'ran out of memory' "$out/over-wrapped.log" && [ "$(secs over-wrapped)" -lt 60 ]; } \
  && ok "past the cap through the wrapper: the kernel kills Blender after $(secs over-wrapped) s" || bad "wrapped job over the cap: exit $(code over-wrapped) after $(secs over-wrapped) s: $(tail -1 "$out/over-wrapped.log")"
{ [ "$(code over-direct)" = 137 ] && [ "$(secs over-direct)" -lt 60 ]; } \
  && ok "past the cap, Blender started directly: killed by the kernel after $(secs over-direct) s" || bad "direct job over the cap: exit $(code over-direct) after $(secs over-direct) s"
pid=$(cat "$out/standin.pid" 2>/dev/null)
[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && ok "the runner stand-in (300 MB) is still alive" || bad "the runner stand-in was killed"
systemctl is-active -q "aiws@$c" && ok "the unit keeps running (OOMPolicy=continue)" || bad "the unit stopped"
kills=$(awk '/^oom_kill / {print $2}' "$cg/memory.events")
[ "${kills:-0}" -ge 2 ] && ok "the kernel's OOM killer acted inside the unit's cgroup ($kills kills), nowhere else" || bad "oom_kill count $kills"
klog=$(journalctl -k --since "-10 min" --no-pager 2>/dev/null | grep -i "killed process")
if [ -z "$klog" ]; then echo "  info  the kernel log is not readable in this container; the stand-in's survival above is the evidence"
elif echo "$klog" | grep -vq blender; then bad "the kernel killed something other than Blender: $klog"; else ok "every kernel kill was a Blender process"; fi
[ "$worst" -lt 2000 ] && ok "nginx answered within ${worst} ms at worst during the jobs" || bad "nginx took ${worst} ms"
[ "$minavail" -gt 512 ] && ok "the container kept at least ${minavail} MB available" || bad "available memory fell to ${minavail} MB"
rm -rf "$d"; systemctl daemon-reload; systemctl restart "aiws@$c"; rm -rf "$out"
systemctl is-active -q "aiws@$c" && ok "aiws@$c is back on the real runner" || bad "aiws@$c did not come back"
echo; echo "blender memory tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
