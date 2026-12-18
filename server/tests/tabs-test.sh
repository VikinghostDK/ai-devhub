#!/usr/bin/env bash
# Tabs at run time: aiws-tabd (every operation, every refusal, a failure half-way undone, two requests at
# once, a peer that is not allowed), the firewall and namespaces of a tab added and removed while running,
# and install.sh's tab step (a fresh install's two tabs, run twice; a registry written by hand).
# Everything happens in a throwaway setting, never on the real tabs: a network namespace stands in for this
# machine (tt-host, with its own nftables and routes) and another for the world (tt-inet: an "internet"
# address 203.0.113.5 and a "local network" address 192.168.77.5); users are aitt-<id>, namespaces tt-<id>,
# folders under a temporary directory, the units a stand-in (tabs-systemctl.sh). Removed afterwards.
# Usage (root, from a checkout): bash server/tests/tabs-test.sh [server-dir]
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
. "$(dirname "${BASH_SOURCE[0]}")/lib-kill.sh"
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
check()  { local n=$1; shift; if "$@" >/dev/null 2>&1; then ok "$n"; else bad "$n"; fi; }
refuse() { local n=$1; shift; if "$@" >/dev/null 2>&1; then bad "$n"; else ok "$n"; fi; }

T=$(mktemp -d /tmp/aiws-tt.XXXXXX); chmod 0755 "$T"
# The tabs' throwaway users and nobody must read the scripts: run from a readable copy (a checkout in
# /root is not).
cp -r "$SRV" "$T/srv"; chmod -R a+rX "$T/srv"; SRV=$T/srv
export TT_SRV=$SRV TT_DIR=$T/state AIWS_ETC=$T/etc AIWS_HOME_ROOT=$T/home AIWS_REMOVED=$T/removed AIWS_RUN=$T/run \
  AIWS_TAB_LOG=$T/tabs.log AIWS_TAB_LOCK=$T/tabs.lock AIWS_ALLOW_LOCK=$T/allow.lock AIWS_ALLOW_LOG=$T/allow.log \
  AIWS_SYSTEMCTL=$SRV/tests/tabs-systemctl.sh AIWS_USER_PREFIX=aitt- AIWS_NETNS_PREFIX=tt- AIWS_TAB_WAIT=20
install -d -m 0755 "$TT_DIR" "$AIWS_HOME_ROOT" "$AIWS_RUN"
install -d -m 0750 -o root -g www-data "$AIWS_ETC"      # as install.sh makes /etc/aiws
chmod +x "$AIWS_SYSTEMCTL"
printf '0.0.0.0/0\n' > "$AIWS_ETC/http-from"; printf '0.0.0.0/0\n' > "$AIWS_ETC/ssh-from"
LIS=""; lp=()
cleanup() {
  safe_kill ${LIS:-} "${lp[@]}"
  for u in $(systemctl list-units --plain --no-legend 'tt-run-*' | awk '{print $1}'); do systemctl stop "$u"; done
  systemctl reset-failed 'tt-run-*' 2>/dev/null
  for u in $(getent passwd | cut -d: -f1 | grep '^aitt-'); do safe_kill_user "$u"; userdel "$u" 2>/dev/null; done
  for g in $(getent group | cut -d: -f1 | grep '^aitt-'); do groupdel "$g" 2>/dev/null; done
  for ns in $(ip netns list | awk '{print $1}' | grep '^tt-'); do ip netns del "$ns"; done
  ip link del ttup0 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT

# The stand-in machine and the world.
ip netns add tt-host; ip netns add tt-inet
ip link add ttup0 type veth peer name ttdown0
ip link set ttup0 netns tt-host; ip link set ttdown0 netns tt-inet
ip -n tt-host link set lo up; ip -n tt-host addr add 192.168.76.1/30 dev ttup0; ip -n tt-host link set ttup0 up
ip -n tt-host route add default via 192.168.76.2
ip -n tt-inet link set lo up; ip -n tt-inet addr add 192.168.76.2/30 dev ttdown0; ip -n tt-inet link set ttdown0 up
ip -n tt-inet addr add 203.0.113.5/32 dev lo; ip -n tt-inet addr add 192.168.77.5/32 dev lo
ip netns exec tt-inet node -e "require('net').createServer(s => s.end('hi')).listen(7001)" & LIS=$!
H() { nsenter --net=/run/netns/tt-host "$@"; }                       # as "this machine"
tabd() { H perl "$SRV/bin/aiws-tabd" --local <<<"$1"; }               # one request, as root
peer() { local u=$1; shift; runuser -u "$u" -- perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-tabd" "$1"; }   # the caller is $u
j() { jq -r "$1" <<<"$2"; }
okr() { [ "$(j .ok "$1")" = true ]; }
code() { j .code "$1"; }
reach() { # tab address port: can the tab's user, inside its namespace, open a connection?
  ip netns exec "tt-$1" runuser -u "aitt-$1" -- timeout 5 bash -c "exec 3<>/dev/tcp/$2/$3" 2>/dev/null
}
rules() { H nft list ruleset; }
sleep 1

echo "add"
r=$(tabd '{"op":"add","title":"Zt Alpha","icon":"case"}')
okr "$r" && [ "$(j .tab.id "$r")" = zt-alpha ] && [ "$(j .tab.n "$r")" = 1 ] && ok "a tab is added: id from the title, network 1" || bad "add: $r"
check "...its user exists" id aitt-zt-alpha
check "...its home is the user's, 0700, with a projects folder" bash -c "[ \"\$(stat -c '%U %a' $AIWS_HOME_ROOT/aitt-zt-alpha)\" = 'aitt-zt-alpha 700' ] && [ -d $AIWS_HOME_ROOT/aitt-zt-alpha/projects ]"
check "...it may ask the allow helper (group aiws-allow)" bash -c "id -nG aitt-zt-alpha | grep -qw aiws-allow"
check "...its allow file is there" test -f "$AIWS_ETC/allow-zt-alpha"
check "...the registry has it, root 0644" bash -c "jq -e '.tabs[] | select(.id == \"zt-alpha\" and .title == \"Zt Alpha\" and .icon == \"case\" and .n == 1)' $AIWS_ETC/tabs.json && [ \"\$(stat -c '%U %a' $AIWS_ETC/tabs.json)\" = 'root 644' ]"
check "...its namespace is up" bash -c "[ -e /run/netns/tt-zt-alpha ]"
check "...its runner answers on its socket" bash -c "curl -sf --unix-socket $AIWS_RUN/zt-alpha/http.sock http://runner/activity"
check "...and the firewall has its rules" bash -c "nsenter --net=/run/netns/tt-host nft list ruleset | grep -q 'iifname \"tt-zt-alpha\"'"
r=$(tabd '{"op":"add","title":"Zt Beta","icon":"user","id":"root","n":7}')
okr "$r" && [ "$(j .tab.id "$r")" = zt-beta ] && [ "$(j .tab.n "$r")" = 2 ] && ok "a second tab: the id and number in the request are ignored" || bad "add beta: $r"

echo "a new tab's network"
check "alpha reaches the internet" reach zt-alpha 203.0.113.5 7001
check "beta reaches the internet" reach zt-beta 203.0.113.5 7001
refuse "alpha cannot reach the local network" reach zt-alpha 192.168.77.5 7001
systemd-run -q --unit tt-run-listen -p User=aitt-zt-beta -p NetworkNamespacePath=/run/netns/tt-zt-beta node -e "require('net').createServer(s => s.end('hi')).listen(7002)"
sleep 1
check "control: beta's own listener answers inside beta" reach zt-beta 10.88.2.2 7002
refuse "alpha cannot reach beta's listener" reach zt-alpha 10.88.2.2 7002
refuse "alpha cannot reach this machine on its own veth" reach zt-alpha 10.88.1.1 22
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "open zt-alpha 192.168.77.5 7001")
[[ $r == ok* ]] && ok "the allow helper opens a local address for alpha" || bad "allow open: $r"
check "...alpha reaches it now" reach zt-alpha 192.168.77.5 7001
refuse "...beta still does not" reach zt-beta 192.168.77.5 7001
cp "$AIWS_ETC/allow-zt-beta" "$T/allow-beta"; echo 192.168.77.5 >> "$AIWS_ETC/allow-zt-beta"; H "$AIWS_SYSTEMCTL" reload aiws-firewall.service
check "a whole address in beta's allow file opens it for beta" reach zt-beta 192.168.77.5 7001
cp "$T/allow-beta" "$AIWS_ETC/allow-zt-beta"; H "$AIWS_SYSTEMCTL" reload aiws-firewall.service
refuse "...and it is closed again without the entry" reach zt-beta 192.168.77.5 7001
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "open zt-gamma 192.168.77.5 7001")
[[ $r == *"unknown tab"* ]] && [ ! -e "$AIWS_ETC/allow-zt-gamma" ] && ok "the allow helper refuses a tab that is not in the registry, and writes nothing" || bad "allow unknown tab: $r"
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "open zt-alpha 192.168.76.2 7001")
[[ $r == *router* ]] && ok "...and the router, read from the default route ($r)" || bad "allow router: $r"
systemctl stop tt-run-listen

echo "rename and order"
r=$(tabd '{"op":"rename","id":"zt-alpha","title":"Kunder ÆØÅ"}')
okr "$r" && [ "$(j .tab.title "$r")" = "Kunder ÆØÅ" ] && [ "$(j .tab.icon "$r")" = case ] && [ "$(j .tab.id "$r")" = zt-alpha ] && ok "rename: the title changes, the id and icon stay" || bad "rename: $r"
r=$(tabd '{"op":"rename","id":"zt-alpha","icon":"star"}')
okr "$r" && [ "$(j .tab.icon "$r")" = star ] && ok "rename: the icon alone" || bad "rename icon: $r"
r=$(tabd '{"op":"order","ids":["zt-beta","zt-alpha"]}')
okr "$r" && [ "$(j '[.tabs[].id] | join(" ")' "$r")" = "zt-beta zt-alpha" ] && ok "order" || bad "order: $r"
r=$(tabd '{"op":"list"}')
[ "$(j '[.tabs[] | "\(.id):\(.order)"] | join(" ")' "$r")" = "zt-beta:0 zt-alpha:1" ] && ok "list, in the new order" || bad "list: $r"

echo "refusals"
before=$(sha256sum "$AIWS_ETC/tabs.json")
refused_as() { # name want-code request
  local r; r=$(tabd "$3")
  if ! okr "$r" && [ "$(code "$r")" = "$2" ] && [ -n "$(j .message "$r")" ]; then ok "refuses $1 ($2)"; else bad "$1: $r"; fi
}
refused_as "an empty request" bad_request ''
refused_as "what is not JSON" bad_request 'add Clients'
refused_as "a JSON list" bad_request '[1]'
refused_as "an unknown operation" bad_request '{"op":"drop"}'
refused_as "a missing title" bad_title '{"op":"add","icon":"user"}'
refused_as "a title of 25 characters" bad_title '{"op":"add","title":"abcdefghijklmnopqrstuvwxy","icon":"user"}'
refused_as "a blank title" bad_title '{"op":"add","title":"   ","icon":"user"}'
refused_as "a title with a control character" bad_title '{"op":"add","title":"a\u0007b","icon":"user"}'
refused_as "a title with a newline" bad_title '{"op":"add","title":"a\nb","icon":"user"}'
refused_as "a title that is a number" bad_title '{"op":"add","title":5,"icon":"user"}'
refused_as "an icon with other characters" bad_icon '{"op":"add","title":"X","icon":"../x"}'
refused_as "an icon of 17 letters" bad_icon '{"op":"add","title":"X","icon":"abcdefghijklmnopq"}'
refused_as "rename of a tab that does not exist" not_found '{"op":"rename","id":"zt-nope","title":"X"}'
refused_as "rename with a bad id" bad_request '{"op":"rename","id":"../etc","title":"X"}'
refused_as "rename with nothing to change" bad_request '{"op":"rename","id":"zt-alpha"}'
refused_as "rename to a bad title" bad_title '{"op":"rename","id":"zt-alpha","title":""}'
refused_as "order with a tab missing" bad_order '{"op":"order","ids":["zt-beta"]}'
refused_as "order with a tab twice" bad_order '{"op":"order","ids":["zt-beta","zt-beta"]}'
refused_as "order with an unknown tab" bad_order '{"op":"order","ids":["zt-beta","zt-alpha","zt-x"]}'
refused_as "order that is not a list" bad_order '{"op":"order","ids":"zt-beta"}'
refused_as "remove of a tab that does not exist" not_found '{"op":"remove","id":"zt-nope"}'
refused_as "remove with a bad id" bad_request '{"op":"remove","id":"x; rm -rf /"}'
refused_as "a request over 4 KB" bad_request "{\"op\":\"add\",\"title\":\"$(head -c 5000 /dev/zero | tr '\0' a)\",\"icon\":\"user\"}"
[ "$(sha256sum "$AIWS_ETC/tabs.json")" = "$before" ] && ok "...and none of them changed the registry" || bad "a refusal changed the registry"
r=$(tabd '{"op":"add","title":"$(touch /tmp/aiws-ttp)","icon":"user"}')
okr "$r" && [ "$(j .tab.title "$r")" = '$(touch /tmp/aiws-ttp)' ] && [ ! -e /tmp/aiws-ttp ] && ok "shell characters in a title stay text (id $(j .tab.id "$r"))" || bad "shell title: $r"
shellid=$(j .tab.id "$r")
r=$(tabd '{"op":"add","title":"Tabs","icon":"user"}')
okr "$r" && [ "$(j .tab.id "$r")" = tabs-2 ] && ok "an id that is one of the site's addresses is never used (Tabs -> tabs-2)" || bad "reserved id: $r"
tabsid=$(j .tab.id "$r")
r=$(tabd '{"op":"add","title":"Activity","icon":"user"}')
okr "$r" && [ "$(j .tab.id "$r")" = activity-2 ] && ok "...nor activity (the site's /api/activity)" || bad "activity id: $r"
tabd "{\"op\":\"remove\",\"id\":\"$(j .tab.id "$r")\"}" >/dev/null

echo "a peer that is not allowed"
r=$(peer nobody '{"op":"list"}'); [ "$(code "$r")" = not_allowed ] && ok "nobody is refused" || bad "nobody: $r"
r=$(peer aitt-zt-alpha '{"op":"remove","id":"zt-beta"}'); [ "$(code "$r")" = not_allowed ] && ok "a tab's own user is refused" || bad "tab user: $r"
journalctl -t aiws-tabs --since "-2 min" --no-pager 2>/dev/null | grep 'nobody: refused: not allowed' >/dev/null && ok "...and logged (here the helper runs as the caller, so to the journal only)" || bad "refusal not logged"
r=$(peer www-data '{"op":"list"}'); okr "$r" && ok "www-data (the site) is served" || bad "www-data: $r"
r=$(perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-tabd" '{"op":"list"}'); okr "$r" && ok "root over the socket is served" || bad "root: $r"

echo "a failure half-way is undone"
# The tabs in the registry (last_n moves on even after a failed add: that number is not given out again soon).
snap() { echo "$(jq -c .tabs "$AIWS_ETC/tabs.json" | sha256sum) $(getent passwd | grep -c '^aitt-') $(ls "$AIWS_HOME_ROOT" | wc -l) $(ls "$AIWS_ETC" | wc -l) $(ip netns list | grep -c '^tt-') $(H ip -br link | wc -l) $(rules | wc -l)"; }
s0=$(snap)
rm -f "$TT_DIR/failed"; r=$(TT_FAIL="enable --now aiws@zt-half" tabd '{"op":"add","title":"Zt Half","icon":"user"}')
[ "$(code "$r")" = failed ] && [[ $(j .message "$r") != *"Not everything"* ]] && ok "the runner does not start: refused ($(j .message "$r"))" || bad "half add: $r"
[ "$(snap)" = "$s0" ] && ok "...registry, user, home, allow file, namespace, veth and firewall are as before" || bad "left over: $s0 -> $(snap)"
grep -Eq 'add zt-half \(n [0-9]+\): undone' "$AIWS_TAB_LOG" && ok "...and the undoing is logged" || bad "undo not logged"
r=$(TT_MUTE=1 AIWS_TAB_WAIT=2 tabd '{"op":"add","title":"Zt Mute","icon":"user"}')
[ "$(code "$r")" = failed ] && ok "a runner that never answers: refused after the wait" || bad "mute add: $r"
[ "$(snap)" = "$s0" ] && ! systemctl is-active -q tt-run-zt-mute && ok "...everything undone, the runner stopped" || bad "left over after mute: $(snap)"
rm -f "$TT_DIR/failed"; r=$(TT_FAIL="reload-or-restart aiws-firewall" tabd '{"op":"remove","id":"zt-beta"}')
[ "$(code "$r")" = failed ] && [[ $(j .message "$r") != *"Not everything"* ]] && ok "a removal whose firewall reload fails: refused, and all undone" || bad "half remove: $r"
for i in $(seq 1 20); do curl -sf --unix-socket "$AIWS_RUN/zt-beta/http.sock" http://runner/activity >/dev/null && break; sleep 0.5; done
jq -e '.tabs[] | select(.id == "zt-beta")' "$AIWS_ETC/tabs.json" >/dev/null && id aitt-zt-beta >/dev/null 2>&1 && [ -d "$AIWS_HOME_ROOT/aitt-zt-beta" ] \
  && [ -f "$AIWS_ETC/allow-zt-beta" ] && reach zt-beta 203.0.113.5 7001 && curl -sf --unix-socket "$AIWS_RUN/zt-beta/http.sock" http://runner/activity >/dev/null \
  && ok "...beta is whole again: registry, user, home, allow file, network and runner" || bad "beta after the failed removal"

echo "remove"
touch "$TT_DIR/busy-zt-alpha"
r=$(tabd '{"op":"remove","id":"zt-alpha"}')
[ "$(code "$r")" = busy ] && id aitt-zt-alpha >/dev/null 2>&1 && ok "refused while something runs in it" || bad "busy remove: $r"
rm -f "$TT_DIR/busy-zt-alpha"
runuser -u aitt-zt-alpha -- bash -c "echo keep > $AIWS_HOME_ROOT/aitt-zt-alpha/projects/keep.txt"
r=$(tabd '{"op":"remove","id":"zt-alpha"}')
okr "$r" && ok "removed when idle" || bad "remove: $r"
refuse "...no user left" id aitt-zt-alpha
refuse "...no group left" getent group aitt-zt-alpha
check "...not in the registry" bash -c "! jq -e '.tabs[] | select(.id == \"zt-alpha\")' $AIWS_ETC/tabs.json"
refuse "...no allow file" test -e "$AIWS_ETC/allow-zt-alpha"
check "...no namespace and no veth" bash -c "! [ -e /run/netns/tt-zt-alpha ] && ! nsenter --net=/run/netns/tt-host ip link show tt-zt-alpha"
check "...no firewall rule or set mentions it" bash -c "! nsenter --net=/run/netns/tt-host nft list ruleset | grep -q 'zt.alpha'"
check "...no runner and no socket folder" bash -c "! systemctl is-active -q tt-run-zt-alpha && [ ! -e $AIWS_RUN/zt-alpha ]"
check "...no unit enabled" bash -c "! ls $TT_DIR | grep -q 'enabled-aiws.*zt-alpha'"
moved=$(ls -d "$AIWS_REMOVED"/zt-alpha-* 2>/dev/null)
[[ $moved =~ /zt-alpha-[0-9]{8}T[0-9]{6}Z$ ]] && [ "$(cat "$moved/projects/keep.txt" 2>/dev/null)" = keep ] && ok "...its home was moved, whole, to removed/zt-alpha-<UTC time>" || bad "moved home: $moved"
[ "$(stat -c '%U %a' "$AIWS_REMOVED")" = "root 700" ] && ok "...in a root-only folder" || bad "removed folder mode"
check "beta still reaches the internet" reach zt-beta 203.0.113.5 7001
r=$(tabd '{"op":"add","title":"Zt Next","icon":"user"}')
okr "$r" && [ "$(j .tab.n "$r")" != 1 ] && ok "the next tab does not get alpha's network number 1 back (it gets $(j .tab.n "$r"))" || bad "next tab after alpha: $r"
tabd '{"op":"remove","id":"zt-next"}' >/dev/null
grep -q "remove zt-alpha: done; home kept in $moved" "$AIWS_TAB_LOG" && ok "the removal is logged with where the home went" || bad "removal log"

echo "the backup covers removed tabs for 7 days"
bk=$(mktemp -d)
AIWS_BACKUP_DIR=$bk AIWS_BACKUP_MIN_FREE_GB=0 bash "$SRV/bin/aiws-backup" >/dev/null 2>&1
b="$bk/$(ls "$bk")"
tar -tzf "$b/removed/$(basename "$moved")/projects.tar.gz" 2>/dev/null | grep -q keep.txt && ok "the removed tab's projects are in the night's backup" || bad "removed tab not backed up"
[ -f "$b/zt-beta/projects.tar.gz" ] && ok "...and a live tab's, from the registry" || bad "live tab not backed up"
old="$AIWS_REMOVED/zt-old-20200101T000000Z"; mkdir -p "$old/projects"; rm -rf "$bk"/*
AIWS_BACKUP_DIR=$bk AIWS_BACKUP_MIN_FREE_GB=0 bash "$SRV/bin/aiws-backup" >/dev/null 2>&1
[ ! -e "$bk/$(ls "$bk")/removed/zt-old-20200101T000000Z" ] && ok "...not one removed more than 7 days ago" || bad "an old removed tab was backed up"
rm -rf "$bk"

echo "two requests at once"
tabd '{"op":"add","title":"Zt Same","icon":"user"}' > "$T/a1" & p1=$!
tabd '{"op":"add","title":"Zt Same","icon":"user"}' > "$T/a2" & p2=$!
wait "$p1" "$p2"
a1=$(cat "$T/a1"); a2=$(cat "$T/a2")
okr "$a1" && okr "$a2" && [ "$(j .tab.id "$a1") $(j .tab.n "$a1")" != "$(j .tab.id "$a2") $(j .tab.n "$a2")" ] \
  && [ "$(echo "$(j .tab.id "$a1") $(j .tab.id "$a2")" | tr ' ' '\n' | sort | xargs)" = "zt-same zt-same-2" ] \
  && ok "both are made, one after the other: zt-same and zt-same-2, different networks" || bad "two at once: $a1 / $a2"
ps=(); for t in zt-same zt-same-2 "$shellid" "$tabsid"; do tabd "{\"op\":\"remove\",\"id\":\"$t\"}" >/dev/null & ps+=($!); done; wait "${ps[@]}"
[ "$(j '[.tabs[].id] | join(" ")' "$(tabd '{"op":"list"}')")" = zt-beta ] && ok "four removals at once: only beta is left" || bad "after removals: $(tabd '{"op":"list"}')"

echo "a removed tab's number is not given out again soon"
ns_now=$(jq -r '[.tabs[].n] | map(tostring) | join(" ")' "$AIWS_ETC/tabs.json")
[[ " $ns_now " != *" 1 "* ]] && [ "$(jq .last_n "$AIWS_ETC/tabs.json")" -gt 2 ] && ok "after alpha (network 1) went, no new tab got 1 (in use: $ns_now; last given $(jq .last_n "$AIWS_ETC/tabs.json"))" || bad "network numbers: $ns_now, $(jq -c . "$AIWS_ETC/tabs.json")"

echo "names that look alike"
for title in "Dev Tools" "Dev" "Work 2" "Work"; do r=$(tabd "{\"op\":\"add\",\"title\":\"$title\",\"icon\":\"user\"}"); okr "$r" || bad "add $title: $r"; done
check "dev-tools and dev each have their own namespace" bash -c "[ -e /run/netns/tt-dev-tools ] && [ -e /run/netns/tt-dev ]"
check "work-2 and work each have their own namespace" bash -c "[ -e /run/netns/tt-work-2 ] && [ -e /run/netns/tt-work ]"
for t in dev-tools dev work-2 work; do check "$t reaches the internet" reach "$t" 203.0.113.5 7001; done
H "$AIWS_SYSTEMCTL" disable --now aiws-netns@dev.service >/dev/null; H "$AIWS_SYSTEMCTL" enable --now aiws-netns@dev.service >/dev/null
check "dev's namespace comes back after a restart while dev-tools has one" bash -c "[ -e /run/netns/tt-dev ] && ip netns exec tt-dev ip -4 addr show eth0 | grep -q 'inet 10.88'"
# A tab whose id is p<k>, next to the tab whose network number is k: restarting the latter leaves the former alone.
k=$(jq -r '.tabs[] | select(.id == "dev") | .n' "$AIWS_ETC/tabs.json")
r=$(tabd "{\"op\":\"add\",\"title\":\"P$k\",\"icon\":\"user\"}")
okr "$r" && [ "$(j .tab.id "$r")" = "p$k" ] && ok "a tab p$k next to dev (network $k)" || bad "add p$k: $r"
H "$AIWS_SYSTEMCTL" disable --now aiws-netns@dev.service >/dev/null; H "$AIWS_SYSTEMCTL" enable --now aiws-netns@dev.service >/dev/null
check "...after dev's namespace is restarted, p$k still reaches the internet" reach "p$k" 203.0.113.5 7001
check "...and so does dev" reach dev 203.0.113.5 7001
for t in dev-tools dev work-2 work "p$k"; do r=$(tabd "{\"op\":\"remove\",\"id\":\"$t\"}"); okr "$r" || bad "remove $t: $r"; done

echo "a tab never reaches this machine"
r=$(tabd '{"op":"add","title":"Zt Host","icon":"user"}'); hn=$(j .tab.n "$r")
lp=(); for port in 22 80 443; do ip netns exec tt-host node -e "require('net').createServer(s => s.end('hi')).listen($port) /* aiws-tt-hostport */" & lp+=($!); done; sleep 1
for port in 22 80 443; do
  refuse "port $port of this machine (its veth address) is refused to a tab, though ssh-from and http-from say 0.0.0.0/0" reach zt-host "10.88.$hn.1" $port
  refuse "...nor on its outside address" reach zt-host 192.168.76.1 $port
done
check "control: from the world, port 80 of this machine answers" ip netns exec tt-inet timeout 5 bash -c 'exec 3<>/dev/tcp/192.168.76.1/80'
check "...and the tab still reaches the internet" reach zt-host 203.0.113.5 7001
safe_kill "${lp[@]}"; lp=()
tabd '{"op":"remove","id":"zt-host"}' >/dev/null
[ "$(stat -c '%a %U:%G' "$AIWS_ETC")" = "750 root:www-data" ] && ok "after every firewall reload so far, the settings folder is still 0750 root:www-data" || bad "settings folder is now $(stat -c '%a %U:%G' "$AIWS_ETC")"

echo "logs and locks cannot be turned against root"
echo keep > "$T/victim"; rm -f "$AIWS_TAB_LOG"; ln -s "$T/victim" "$AIWS_TAB_LOG"
r=$(tabd '{"op":"rename","id":"zt-beta","title":"x /dev/shm/a.so y"}')
okr "$r" && [ "$(cat "$T/victim")" = keep ] && ok "a log that is a link is never written through" || bad "victim now: $(cat "$T/victim")"
rm -f "$AIWS_TAB_LOG"; touch "$AIWS_TAB_LOG"; chown nobody "$AIWS_TAB_LOG"
tabd '{"op":"rename","id":"zt-beta","title":"Second"}' >/dev/null
[ ! -s "$AIWS_TAB_LOG" ] && ok "a log file someone else owns is not written either" || bad "a foreign log was written: $(cat "$AIWS_TAB_LOG")"
rm -f "$AIWS_TAB_LOG"
tabd '{"op":"rename","id":"zt-beta","title":"a\" b; #x"}' >/dev/null
grep -qF 'title "a\" b; #x"' "$AIWS_TAB_LOG" && [ "$(wc -l < "$AIWS_TAB_LOG")" = 1 ] && ok "a title goes into the log JSON-quoted, on one line" || bad "log line: $(cat "$AIWS_TAB_LOG")"
tabd '{"op":"rename","id":"zt-beta","title":"Zt Beta"}' >/dev/null
rm -f "$AIWS_TAB_LOCK"; ln -s "$T/victim" "$AIWS_TAB_LOCK"
r=$(tabd '{"op":"rename","id":"zt-beta","title":"Y"}')
[ "$(code "$r")" = failed ] && [ "$(cat "$T/victim")" = keep ] && ok "a lock file that is a link is refused" || bad "lock link: $r"
rm -f "$AIWS_TAB_LOCK"
d=$(mktemp -d); chown nobody "$d"
r=$(AIWS_TAB_LOCK=$d/tabs.lock tabd '{"op":"rename","id":"zt-beta","title":"Y"}')
[ "$(code "$r")" = failed ] && ok "a lock in a folder someone else owns is refused" || bad "lock in a foreign folder: $r"
rm -rf "$d"
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "open zt-beta 192.168.77.9 22")
rm -f "$AIWS_ALLOW_LOG"; ln -s "$T/victim" "$AIWS_ALLOW_LOG"
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "close zt-beta 192.168.77.9 22")
[[ $r == ok* ]] && [ "$(cat "$T/victim")" = keep ] && ok "the allow helper never writes through a link either" || bad "allow log link: $r, victim $(cat "$T/victim")"
rm -f "$AIWS_ALLOW_LOG"
rm -f "$AIWS_ALLOW_LOCK"; ln -s "$T/victim" "$AIWS_ALLOW_LOCK"
r=$(H perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "open zt-beta 192.168.77.9 22")
[[ $r == *"no lock"* ]] && ok "...nor takes a lock that is a link" || bad "allow lock link: $r"
rm -f "$AIWS_ALLOW_LOCK"

echo "the registry is never rebuilt from a broken one"
cp "$AIWS_ETC/tabs.json" "$T/good.json"; printf '{"version":1,"tabs":[{"id":"x"' > "$AIWS_ETC/tabs.json"
r=$(tabd '{"op":"add","title":"Zt X","icon":"user"}'); [ "$(code "$r")" = registry ] && ok "a broken registry is refused" || bad "broken: $r"
r=$(H bash "$SRV/bin/aiws-firewall" apply 2>&1); rc=$?; [ "$rc" -ne 0 ] && rules | grep 'tt-zt-beta' >/dev/null && ok "...and the firewall keeps its last rules instead of dropping every tab" || bad "firewall with a broken registry: rc $rc, $r; rules: $(rules | grep -c 'iifname')"
cp "$T/good.json" "$AIWS_ETC/tabs.json"
python3 - "$AIWS_ETC/tabs.json" <<'PY'
import json, sys
p = sys.argv[1]; r = json.load(open(p))
r["tabs"] += [{"id": "full%d" % i, "title": "F", "icon": "user", "n": 100 + i, "order": 10 + i, "created": 1} for i in range(11)]
json.dump(r, open(p, "w"))
PY
r=$(tabd '{"op":"add","title":"Zt Thirteen","icon":"user"}'); [ "$(code "$r")" = too_many ] && ok "a 13th tab is refused" || bad "13th: $r"
cp "$T/good.json" "$AIWS_ETC/tabs.json"
tabd '{"op":"remove","id":"zt-beta"}' >/dev/null

echo "install.sh's tab step: a fresh install"
rm -f "$AIWS_ETC/tabs.json"
out=$(H bash "$SRV/bin/aiws-tabs-setup" 2>&1); echo "$out" | sed 's/^/        /'
[ "$(jq -c '[.tabs[] | [.id, .title, .icon, .n, .order]]' "$AIWS_ETC/tabs.json")" = '[["work","Work","case",1,0],["personal","Personal","user",2,1]]' ] \
  && ok "two tabs: work \"Work\" (case) and personal \"Personal\" (user)" || bad "fresh tabs: $(cat "$AIWS_ETC/tabs.json")"
check "...each with its user, namespace, runner and rules" bash -c "id aitt-work && id aitt-personal && [ -e /run/netns/tt-personal ] && curl -sf --unix-socket $AIWS_RUN/personal/http.sock http://runner/activity && nsenter --net=/run/netns/tt-host nft list ruleset | grep -q 'iifname \"tt-personal\"'"
check "...made the way the helper makes tabs (its log)" grep -q 'add personal (n 2): title "Personal", icon "user"' "$AIWS_TAB_LOG"
check "work reaches the internet" reach work 203.0.113.5 7001
refuse "work cannot reach personal" reach work 10.88.2.2 22
state() { echo "$(sha256sum < "$AIWS_ETC/tabs.json") $(getent passwd | grep '^aitt-') $(stat -c '%i %Y' "$AIWS_HOME_ROOT"/aitt-*) $(systemctl show -p MainPID --value tt-run-work tt-run-personal | xargs)"; }
s1=$(state); : > "$TT_DIR/systemctl.log"
H bash "$SRV/bin/aiws-tabs-setup" >/dev/null 2>&1 && ok "run again" || bad "second run failed"
[ "$(state)" = "$s1" ] && ok "...nothing changed: registry, users, homes, runners (same processes)" || bad "the second run changed something"
! grep -Eq '^(enable|start|restart|stop|disable)' "$TT_DIR/systemctl.log" && ok "...and no unit was enabled, started or stopped" || bad "second run touched units: $(cat "$TT_DIR/systemctl.log" | xargs)"

echo "install.sh's tab step: a registry written by hand"
python3 - "$AIWS_ETC/tabs.json" <<'PY'
import json, sys
p = sys.argv[1]; r = json.load(open(p))
r["tabs"].append({"id": "studio", "title": "Studio", "icon": "star", "n": 3, "order": 2, "created": 1797550000})
json.dump(r, open(p, "w"))
PY
s2=$(sha256sum < "$AIWS_ETC/tabs.json"); homes=$(stat -c '%i %Y' "$AIWS_HOME_ROOT"/aitt-work "$AIWS_HOME_ROOT"/aitt-personal)
H bash "$SRV/bin/aiws-tabs-setup" >/dev/null 2>&1 && ok "a hand-added tab is accepted" || bad "setup with a hand-written registry"
[ "$(sha256sum < "$AIWS_ETC/tabs.json")" = "$s2" ] && ok "...the registry is kept exactly as written" || bad "the registry was rewritten"
check "...the new tab gets its user, home, projects folder, allow file and namespace" bash -c "id aitt-studio && [ -d $AIWS_HOME_ROOT/aitt-studio/projects ] && [ -f $AIWS_ETC/allow-studio ] && [ -e /run/netns/tt-studio ]"
[ "$(stat -c '%i %Y' "$AIWS_HOME_ROOT"/aitt-work "$AIWS_HOME_ROOT"/aitt-personal)" = "$homes" ] && ok "...the others are left as they were" || bad "existing homes were touched"
for t in work personal studio; do H bash "$SRV/tests/tabs-systemctl.sh" disable --now "aiws@$t.service" >/dev/null; done
for t in work personal studio; do r=$(tabd "{\"op\":\"remove\",\"id\":\"$t\"}"); okr "$r" || bad "remove $t: $r"; done
[ "$(jq '.tabs | length' "$AIWS_ETC/tabs.json")" = 0 ] && ! getent passwd | grep -q '^aitt-' && ok "all removed again, no user left" || bad "cleanup by the helper"

echo; echo "tabs tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
