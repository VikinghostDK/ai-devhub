#!/usr/bin/env bash
# aiws-opsd, the Server page's root helper: who may ask, what it refuses, every rule behind the page's
# notes, runners that are dead, slow or lying, and the unit's own hardening. All in throwaway folders with
# stand-ins for systemctl, nft and df; the last part starts a throwaway copy of the socket and its unit
# (aiwsot-*) and reads the installed system once, changing nothing. Usage (root): bash opsd-test.sh [server-dir]
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
T=$(mktemp -d /tmp/aiwsot.XXXXXX) || exit 1
chmod 0755 "$T"; R=$T/root; U=/run/systemd/system; pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
  systemctl stop aiwsot-ops.socket 2>/dev/null
  rm -f "$U"/aiwsot-ops.socket "$U"/aiwsot-ops@.service "$U"/aiwsot-job.service; systemctl daemon-reload
  systemctl reset-failed 'aiwsot-*' 2>/dev/null
  rm -f /run/aiwsot-ops.sock; rm -rf "${T:?}"
}
trap cleanup EXIT

# --- the stand-ins ---
cat > "$T/systemctl" <<'S'
#!/bin/bash
# show: every unit is up (timers and sockets too) except what $T/units says: "<unit> <Key=value> ..."
T=$(dirname "$0")
echo "$*" >> "$T/systemctl.log"
[ -e "$T/no-systemd" ] && exit 1
[ -e "$T/slow-systemd" ] && exec sleep 60
if [ "$1" = start ]; then [ ! -e "$T/refuse-start" ]; exit; fi
on=no
for u in "$@"; do
  [ "$u" = -- ] && { on=yes; continue; }; [ $on = yes ] || continue
  declare -A p=([LoadState]=loaded [ActiveState]=active [SubState]=running [UnitFileState]=enabled [ActiveEnterTimestamp]=@1766000000 [MemoryCurrent]=500000000 [MemoryMax]=4294967296 [TasksCurrent]=12 [ControlGroup]="/system.slice/$u")
  case $u in aiws-tool@*|aiws-backup.service|aiws-offsite.service|aiws-*update.service) p[ActiveState]=inactive; p[SubState]=dead ;; esac
  for kv in $(sed -n "s/^$u //p" "$T/units" 2>/dev/null); do p[${kv%%=*}]=${kv#*=}; done
  echo "Id=$u"; for k in "${!p[@]}"; do echo "$k=${p[$k]}"; done; echo
done
S
printf '#!/bin/bash\ncat "$(dirname "$0")/tables"\n' > "$T/nft"
printf '#!/bin/bash\ncat "$(dirname "$0")/disk"\n' > "$T/df"
chmod 0755 "$T/systemctl" "$T/nft" "$T/df"
export AIWS_OPS_ROOT=$R AIWS_SYSTEMCTL=$T/systemctl AIWS_NFT=$T/nft AIWS_DF=$T/df
GB=$((1024**3)); now=$(date +%s)
iso() { date -u -d "@$(( now - $1 * 3600 ))" +%Y-%m-%dT%H:%M:%SZ; }   # so many hours ago
day() { date -u -d "@$(( now - $1 * 3600 ))" +%F; }
status_file() { cat > "$R/var/lib/aiws/$1-status.json"; }
good_backup() { status_file backup <<<"{\"version\":1,\"last\":{\"day\":\"$(day "${1:-5}")\",\"started\":\"$(iso "${1:-5}")\",\"finished\":\"$(iso "${1:-5}")\",\"ok\":true,\"verified\":true,\"bytes\":5000,\"tabs\":[{\"id\":\"work\",\"ok\":true,\"bytes\":5000}]},\"lastGood\":{\"day\":\"$(day "${1:-5}")\",\"finished\":\"$(iso "${1:-5}")\"},\"days\":7,\"freeBytes\":9000,\"running\":false}"; }
# A healthy server: two tabs, every tool, a backup five hours old, installed a month ago.
healthy() {
  rm -f "$T/units" "$T/no-systemd" "$T/slow-systemd" "$T/refuse-start"
  rm -rf "${R:?}/var" "${R:?}/opt" "${R:?}/usr" "${R:?}/etc"
  mkdir -p "$R"/{home,etc/aiws,run/aiws/work,run/aiws/home,var/lib/aiws,proc,opt/aiws/runner,opt/craft/photocraft,opt/aiws-blender,usr/local/bin,usr/bin,usr/lib/python3/dist-packages}
  echo '{"version":1,"tabs":[{"id":"home","title":"Hjem Æ","n":2,"order":1},{"id":"work","title":"Work","n":1,"order":0}]}' > "$R/etc/aiws/tabs.json"
  touch -d "@$((now - 30*86400))" "$R/etc/aiws/install.conf"
  echo '{"name":"aiws-runner","version":"1.8.0"}' > "$R/opt/aiws/runner/package.json"
  for f in claude codex agy; do touch "$R/usr/local/bin/$f"; done
  for f in python3 tesseract pdftotext magick rg file unzip; do touch "$R/usr/bin/$f"; done
  mkdir -p "$R"/usr/lib/python3/dist-packages/{PIL,numpy,openpyxl,docx,pypdf}
  ln -sfn 1.0.0 "$R/opt/craft/photocraft/current"
  printf 'blender-mcp 1.0.3 (commit x)\nBlender 5.3.1 (sha256 x)\n' > "$R/opt/aiws-blender/VERSIONS"
  echo '{"claude":{"result":"current","current":"2.1.0"},"codex":{"result":"switched","current":"0.180.0"},"agy":{"result":"current","current":"1.6.2"}}' > "$R/var/lib/aiws/cli-status.json"
  printf '90061.5 1.0\n' > "$R/proc/uptime"; printf '0.42 0.1 0.1 1/200 99\n' > "$R/proc/loadavg"
  printf 'processor\t: 0\nprocessor\t: 1\n' > "$R/proc/cpuinfo"; printf 'MemTotal: 8000 kB\nMemFree: 10 kB\nMemAvailable: 6000 kB\n' > "$R/proc/meminfo"
  printf 'table inet filter\ntable inet aiws\n' > "$T/tables"
  disk 100 60
  good_backup
}
disk() { printf '1B-blocks Avail\n%s %s\n%s %s\n' $((200*GB)) $((190*GB)) "$(awk "BEGIN{printf \"%d\", $1*$GB}")" "$(awk "BEGIN{printf \"%d\", $2*$GB}")" > "$T/disk"; }
stop_runners() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done; pids=(); rm -f "${R:?}"/run/aiws/*/http.sock; }
runners() { # "<tab>=<how>" ...: new stand-in runners
  stop_runners
  local a=() x; for x in "$@"; do mkdir -p "$R/run/aiws/${x%%=*}"; a+=("$R/run/aiws/${x%%=*}/http.sock=${x#*=}"); done
  node "$SRV/tests/ops-runners.mjs" "${a[@]}" & pids=($!)
  for x in "${a[@]}"; do for _ in $(seq 100); do [ -S "${x%%=*}" ] && break; sleep 0.05; done; done; sleep 0.1
}
ask() { perl "$SRV/bin/aiws-opsd" --local <<<"$1"; }
j() { jq -r "$1" <<<"$D" 2>/dev/null; }
is() { # what, jq filter, wanted
  local got; got=$(j "$2"); [ "$got" = "$3" ] && ok "$1" || bad "$1: got '$got', wanted '$3'"; }
look() { D=$(ask '{"op":"status"}'); }
level() { is "$1" '[.level, (.notes[] | .level + ":" + .code)] | join(" ")' "$2"; }   # the level and every note, in order

echo "-- a healthy server"
healthy; runners work=good home=busy; look
level "all well: no notes" "ok"
is "the tabs are in their order, with version, schema and state" '[.tabs[] | "\(.id) \(.state) \(.version) \(.current) \(.schema) \(.busy)"] | join(", ")' "work running 1.8.0 true 14 false, home running 1.8.0 true 14 true"
is "a tab's numbers come from systemd" '.tabs[0] | "\(.since) \(.memory) \(.memoryMax) \(.tasks) \(.home)"' "1766000000 500000000 4294967296 12 null"
is "the machine: the fuller disk, the memory that is really used" '.server | "\(.uptime) \(.cpus) \(.load1) \(.memTotal) \(.memUsed) \(.diskTotal/1073741824) \(.diskFree/1073741824)"' "90061 2 0.42 8192000 2048000 100 60"
is "the keys of the answer are the agreed ones" 'keys | join(" ")' "at backup installed level notes offsite ok server services tabs tools upgrade"
is "every service runs" '[.services[].state] | unique | join(" ")' running
is "every tool is there" '[.tools[] | "\(.id) \(.state) \(.version) \(.installable)"] | join(", ")' "programs ok null false, blender ok 5.3.1 false, craft ok null false, documents ok null false"
is "a missing status file is null" '"\(.offsite) \(.upgrade)"' "null null"
is "a backup's times are seconds since 1970" ".backup.lastGood.finished == $((now - 5*3600))" true
grep -q leak-me <<<"$D" && bad "a runner's own words got through" || ok "nothing else a runner says goes on"

echo "-- problems"
healthy; echo "aiws@work.service ActiveState=inactive SubState=dead" > "$T/units"; look; level "a stopped tab" "problem problem:tab_down"
is "...is named by its title, with the command" '.notes[0].text' "“Work” is not running. Start it on the server: systemctl restart aiws@work"
echo "aiws@work.service ActiveState=activating SubState=auto-restart" > "$T/units"; look; level "a tab that keeps falling over" "problem problem:tab_down"; is "...has failed" '.tabs[0].state' failed
healthy; echo "aiws-firewall.service ActiveState=inactive SubState=dead" > "$T/units"; look; level "the firewall off" "problem problem:firewall_off"
healthy; echo "table inet filter" > "$T/tables"; look; level "the firewall's unit is up but its rules are gone" "problem problem:firewall_off"
healthy; disk 100 4.9; look; level "under 5 GB free (and not also 'getting full')" "problem problem:disk_full"
healthy; good_backup 51; look; level "the last good backup 51 hours old" "problem problem:backup_old"
healthy; good_backup 49; look; level "...49 hours old is well" "ok"
healthy; rm "$R/var/lib/aiws/backup-status.json"; look; level "no backup, a month after the install" "problem problem:backup_none"
touch -d "@$((now - 27*3600))" "$R/etc/aiws/install.conf"; look; level "...27 hours after it" "problem problem:backup_none"
touch -d "@$((now - 25*3600))" "$R/etc/aiws/install.conf"; look; level "a fresh install without a backup yet is not broken" "ok"; is "...and has none to show" '.backup' null
status_file backup <<<'{"version":1,"last":null,"lastGood":null,"days":0,"freeBytes":1,"running":true}'; look; level "...nor while its first one runs" "ok"

echo "-- attention"
healthy; runners work=old home=good; look; level "a tab on an older version" "attention attention:tab_version"
is "...still runs, its version unknown" '.tabs[0] | "\(.state) \(.version) \(.current)"' "running null false"
runners work=good home=good
failed_backup() { status_file backup <<<"{\"version\":1,\"last\":{\"day\":\"$(day 2)\",\"started\":$((now-7200)),\"finished\":$((now-7100)),\"ok\":false,\"verified\":false,\"bytes\":0,\"message\":\"Too little space.\",\"tabs\":[]},\"lastGood\":$1,\"days\":3,\"freeBytes\":9000,\"running\":false}"; }
healthy; failed_backup "{\"day\":\"$(day 26)\",\"finished\":\"$(iso 26)\"}"; look; level "the last backup failed, an earlier one is good" "attention attention:backup_failed"
is "...with its own words" '.notes[0].text' "The last backup did not work. It said: Too little space."
is "...seconds are read as well as dates" ".backup.last.finished == $((now-7100))" true
failed_backup null; look; level "every backup failed: one note, not two" "problem problem:backup_none"
healthy; jq '.codex.result="failed" | .agy.result="kept"' "$R/var/lib/aiws/cli-status.json" > "$T/x"; cp "$T/x" "$R/var/lib/aiws/cli-status.json"; look
level "a program's update failed" "attention attention:program_failed"; is "...which ones" '.notes[0].text' "The last update of Codex and Antigravity did not work. The version you had stays in use."
is "...and it can be tried again" '.tools[0] | "\(.state) \(.installable)"' "failed true"
healthy; rm "$R/usr/local/bin/codex"; look; level "a program missing" "attention attention:program_missing"
healthy; rm "$R/usr/bin/tesseract"; rmdir "$R/usr/lib/python3/dist-packages/docx"; look; level "a core tool missing" "attention attention:tool_missing"
is "...and can be installed" '.tools[3] | "\(.state) \(.installable) \(.message)"' "missing true Missing: Tesseract, python-docx."
healthy; disk 100 14; look; level "under 15 % free" "attention attention:disk_low"
healthy; disk 100 16; look; level "...16 % is well" "ok"
offsite() { status_file offsite <<<"{\"version\":1,\"configured\":$1,\"to\":\"nas\",\"last\":$2,\"lastGood\":$3,\"running\":false}"; }
healthy; offsite true null "{\"day\":\"$(day 51)\",\"finished\":\"$(iso 51)\"}"; look; level "the copy elsewhere 51 hours old" "attention attention:offsite_old"
offsite true null "{\"day\":\"$(day 40)\",\"finished\":\"$(iso 40)\"}"; look; level "...40 hours old is well" "ok"
offsite false null null; look; level "no copy elsewhere set up is no warning" "ok"
offsite true null null; look; level "...nor is one set up just now" "ok"
offsite true "{\"day\":\"$(day 1)\",\"finished\":\"$(iso 1)\",\"ok\":false,\"message\":\"no answer\"}" null; look; level "...but one that never got there is" "attention attention:offsite_none"
healthy; echo "aiws@work.service MemoryCurrent=4000000000" > "$T/units"; look; level "a tab at 93 % of its memory" "attention attention:tab_memory"
cg="$R/sys/fs/cgroup/system.slice/aiws@work.service"; mkdir -p "$cg"; printf 'anon 1\ninactive_file 1000000000\nactive_file 1000000000\nshmem 5\n' > "$cg/memory.stat"
look; level "...but not when half of it is files the kernel can let go" "ok"; is "...which is what the page gets" '.tabs[0].memory' 2000000000; rm "$cg/memory.stat"
healthy; echo "aiws-tabs.socket ActiveState=failed SubState=failed" > "$T/units"; look; level "a helper that is down" "attention attention:service_down"
healthy; good_backup 60; disk 100 10; echo "aiws@work.service ActiveState=failed SubState=failed" > "$T/units"; look
level "several at once: the worst first" "problem problem:tab_down problem:backup_old attention:disk_low"

echo "-- not installed is off, not a fault"
healthy; rm "$R/opt/craft/photocraft/current" "$R/opt/aiws-blender/VERSIONS"; rmdir "$R/opt/craft/photocraft" "$R/opt/craft" "$R/opt/aiws-blender"
printf 'aiws-craft-update.timer ActiveState=inactive SubState=dead UnitFileState=disabled\naiws-cli-update.timer ActiveState=inactive SubState=dead UnitFileState=disabled\n' > "$T/units"; look
level "no Blender, no Craft, no nightly updates" "ok"
is "...are off" '[(.services[] | select(.state != "running") | .id + " " + .state), (.tools[] | select(.state != "ok") | .id + " " + .state)] | join(", ")' "updates off, craft-updates off, blender off, craft off"
[ "$(uname -m)" != x86_64 ] || is "...and can be installed" '[.tools[1,2].installable | tostring] | join(" ")' "true true"
for i in programs blender craft documents; do echo "aiws-tool@$i.service LoadState=not-found"; done >> "$T/units"; look; is "...but not when the install command is not there" '[.tools[].installable | tostring] | unique | join(" ")' false
echo '{"blender":{"running":false,"ok":false,"at":"x","message":"No room."}}' > "$R/var/lib/aiws/tool-status.json"; look; is "an install that failed says why" '.tools[1] | "\(.state) \(.message)"' "failed No room."
echo "aiws-tool@blender.service ActiveState=activating SubState=start" > "$T/units"; look; is "...and one that runs is working" '.tools[1] | "\(.state) \(.installable) \(.message)"' "working false null"
echo '{"blender":{"running":true,"ok":null,"at":"x","message":""}}' > "$R/var/lib/aiws/tool-status.json"; echo "aiws-craft-update.timer UnitFileState=disabled" > "$T/units"; look; is "a flag left by a power cut is not believed" '.tools[1].state' off
jq '.running=true' "$R/var/lib/aiws/backup-status.json" > "$T/x"; cp "$T/x" "$R/var/lib/aiws/backup-status.json"; look; is "...nor for a backup" '.backup.running' false
echo "aiws-backup.service ActiveState=activating SubState=start" > "$T/units"; look; is "a backup that runs is shown" '.backup.running' true

echo "-- runners that are dead, slow or lying"
healthy; echo '{"version":1,"tabs":['"$(for i in $(seq 12); do printf '{"id":"t%s","title":"T%s","n":%s,"order":%s},' "$i" "$i" "$i" "$i"; done | sed 's/,$//')"']}' > "$R/etc/aiws/tabs.json"
runners t1=good t2=mute t3=drip t4=huge t5=liar t6=broken t7=mute t8=mute t9=mute t10=mute t11=mute
mkdir -p "$R/run/aiws/t12"; ln -s ../t1/http.sock "$R/run/aiws/t12/http.sock"
t0=$(date +%s%N); look; ms=$(( ($(date +%s%N) - t0) / 1000000 ))
[ $ms -lt 4000 ] && ok "ten silent runners: an answer in $ms ms" || bad "it took $ms ms"
is "who answers and who does not" '[.tabs[] | select(.state == "running") | .id] | join(" ")' "t1 t5"
is "...a link in the place of a socket is not followed" '.tabs[11].state' "not answering"
is "...and a lie is null" '.tabs[4] | "\(.version) \(.schema)"' "null null"
is "one note for all of them" '[.notes[].code] | join(" ")' "tab_mute tab_version"
stop_runners; healthy; chown nobody "$R/run/aiws/work"
runuser -u nobody -- node - "$R/run/aiws/work/http.sock=good" < "$SRV/tests/ops-runners.mjs" 2>/dev/null & pids=($!)
for _ in $(seq 100); do [ -S "$R/run/aiws/work/http.sock" ] && break; sleep 0.05; done; sleep 0.1; look
[ -S "$R/run/aiws/work/http.sock" ] && is "a socket held by another user than the tab's is not asked" '.tabs[0].state' "not answering" || bad "no foreign runner to test with"
runners work=good home=good; chown root "$R/run/aiws/work"

echo "-- damaged files"
for x in '' 'not json' '[]' '{"last":7,"lastGood":"x","days":"many","running":3}' '{"last":{"day":"../../etc","finished":{},"ok":"yes","tabs":[1,{"id":5},{"id":"work","ok":1,"bytes":-4}]},"lastGood":{"day":"x"}}'; do
  healthy; for f in backup offsite upgrade cli tool; do status_file $f <<<"$x"; done
  look; is "a damaged status file (${x:0:24}) is no error" '.ok' true
done
is "...and only checked values go on" '.backup.last | "\(.day) \(.finished) \(.ok) \(.tabs | length) \(.tabs[0].bytes)"' "null null false 1 null"
healthy; echo "{\"at\":\"$(iso 3)\",\"version\":1,\"from\":\"1.7.0\",\"to\":\"1.8.0\",\"ok\":true,\"message\":\"a\\nb\\u202e<i>\"}" > "$R/var/lib/aiws/upgrade-status.json"; look; is "a message is one plain line" '.upgrade.message' "a b <i>"
rm "$R/var/lib/aiws/upgrade-status.json"; ln -s "$R/var/lib/aiws/backup-status.json" "$R/var/lib/aiws/upgrade-status.json"; look; is "a link is not read" '"\(.ok) \(.upgrade)"' "true null"
healthy; echo broken > "$R/etc/aiws/tabs.json"; look; is "a tab list that cannot be read is said, not guessed" '"\(.ok) \(.code)"' "false registry"
healthy; touch "$T/no-systemd"; look; is "...and so is a systemd that does not answer" '"\(.ok) \(.code)"' "false failed"
healthy; touch "$T/slow-systemd"; t0=$(date +%s); look; [ $(( $(date +%s) - t0 )) -lt 8 ] && [ "$(j .code)" = failed ] && ok "...or takes too long" || bad "a slow systemctl holds it"

echo "-- requests"
healthy; : > "$T/systemctl.log"
D=$(ask '{"op":"backup"}'); is "a backup is started" .ok true
D=$(ask '{"op":"tool","id":"blender"}'); is "a tool is started" .ok true
[ "$(cat "$T/systemctl.log")" = "start --no-block --no-ask-password -- aiws-backup.service
start --no-block --no-ask-password -- aiws-tool@blender.service" ] && ok "...by exactly these two commands" || bad "commands: $(cat "$T/systemctl.log")"
: > "$T/systemctl.log"
refused() { D=$(ask "$2"); is "refused: $1" '"\(.ok) \(.code)"' "false $3"; }
refused "a tool that is not on the list" '{"op":"tool","id":"nginx"}' not_found
refused "a shell trick" '{"op":"tool","id":"blender; reboot"}' not_found
refused "a line break in the id" '{"op":"tool","id":"blender\n"}' not_found
refused "a list as the id" '{"op":"tool","id":["blender"]}' not_found
refused "no id" '{"op":"tool"}' not_found
refused "an unknown operation" '{"op":"stop"}' bad_request
refused "no object" '["status"]' bad_request
refused "no JSON" 'status' bad_request
refused "a request over 4 KB" "{\"op\":\"status\",\"x\":\"$(head -c 5000 /dev/zero | tr '\0' x)\"}" bad_request
[ ! -s "$T/systemctl.log" ] && ok "...and none of them started anything" || bad "started: $(cat "$T/systemctl.log")"
touch "$T/refuse-start"; refused "systemd says no" '{"op":"backup"}' failed

echo "-- under its own unit"
cat > "$T/real-systemctl" <<S
#!/bin/bash
# The real systemctl, only that a start goes to a throwaway unit.
if [ "\$1" = start ]; then exec systemctl start --no-block aiwsot-job.service; fi
exec systemctl "\$@"
S
chmod 0755 "$T/real-systemctl"; cp -r "$SRV/bin" "$T/bin"; chmod -R a+rX "$T/bin"
printf '[Service]\nType=oneshot\nExecStart=/usr/bin/touch %s/job-ran\n' "$T" > "$U/aiwsot-job.service"
sed -e 's|^ListenStream=.*|ListenStream=/run/aiwsot-ops.sock|' "$SRV/systemd/aiws-ops.socket" > "$U/aiwsot-ops.socket"
# PrivateTmp hides the test's folder: it is shown to the unit read-only.
sed -e "s|^ExecStart=.*|ExecStart=/usr/bin/perl $T/bin/aiws-opsd|" -e "/^\[Service\]/a Environment=AIWS_SYSTEMCTL=$T/real-systemctl\nBindReadOnlyPaths=$T" "$SRV/systemd/aiws-ops@.service" > "$U/aiwsot-ops@.service"
systemctl daemon-reload; systemctl start aiwsot-ops.socket
CLIENT='$s=IO::Socket::UNIX->new(Peer=>"/run/aiwsot-ops.sock") or die "connect: $!\n"; print $s "$ARGV[0]\n"; print scalar(<$s>) // "no answer\n"'
over() { runuser -u "$1" -- perl -MIO::Socket::UNIX -e "$CLIENT" "$2" 2>&1; }
[ "$(stat -c '%U:%G %a' /run/aiwsot-ops.sock)" = 'root:www-data 660' ] && ok "the socket is root:www-data 0660" || bad "socket mode"
D=$(over www-data '{"op":"status"}'); is "www-data gets the state of the installed system" .ok true
is "...its firewall, as the kernel has it" '.services[] | select(.id == "firewall") | .state' "$(nft list table inet aiws >/dev/null 2>&1 && echo running || echo stopped)"
is "...its tabs, answering through their own folders" '[.tabs[] | select(.state == "running") | .id] | sort | join(" ")' "$(for t in $(jq -r '.tabs[].id' /etc/aiws/tabs.json | sort); do curl -s -m 3 --unix-socket "/run/aiws/$t/http.sock" http://r/activity >/dev/null && echo "$t"; done | paste -sd' ')"
is "...its disk and memory" '(.server.diskTotal > 0) and (.server.memTotal > 0) and (.server.uptime > 0)' true
D=$(over www-data '{"op":"backup"}'); is "www-data may start the backup" .ok true
for _ in $(seq 50); do [ -e "$T/job-ran" ] && break; sleep 0.1; done; [ -e "$T/job-ran" ] && ok "...and the job really runs, outside this unit" || bad "the job did not run"
r=$(over nobody '{"op":"status"}'); [[ $r == *"Permission denied"* ]] && ok "nobody cannot even connect" || bad "nobody: $r"
D=$(runuser -u nobody -g www-data -- perl -MIO::Socket::UNIX -e "$CLIENT" '{"op":"status"}' 2>&1)
is "someone else in the group www-data is refused (uid)" '"\(.ok) \(.code)"' "false not_allowed"
sleep 0.5; [ -z "$(systemctl list-units --failed --plain --no-legend 'aiwsot-ops@*')" ] && ok "no failed request units left behind" || bad "failed units"
echo; echo "opsd tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
