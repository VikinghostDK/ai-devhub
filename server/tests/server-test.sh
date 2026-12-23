#!/usr/bin/env bash
# Checks the installed server (run as root after server/install.sh, with at least two tabs): sandbox under
# the unit's hardening, the firewall from outside and inside bubblewrap, socket permissions under the real
# runner unit, ai-login's argument checks, the backup's choice of files, and what listens.
# It briefly uses real tabs (A = the first, B = the second, L = the last in the registry): their allow files
# are restored, and the last tab's runner is restarted.
# Optional: AIWS_TEST_LAN_HOST=<address> (a machine on the local network that answers HTTPS to root), for
# the checks that an allow entry or an opening really opens a local address.
set -uo pipefail
pass=0; fail=0
ok()   { pass=$((pass+1)); echo "  ok    $*"; }
bad()  { fail=$((fail+1)); echo "  FAIL  $*"; }
skip() { echo "  skip  $*"; }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
refuse() { local name=$1; shift; if "$@" >/dev/null 2>&1; then bad "$name"; else ok "$name"; fi; }
as() { local u=$1; shift; runuser -u "$u" -- "$@"; }
SANDBOX=(bwrap --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --ro-bind /etc /etc
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /home --tmpfs /run --unshare-all --share-net --die-with-parent)
. /opt/aiws/server/bin/aiws-tabs-lib.sh
mapfile -t TL < <(tabs_list)
[ ${#TL[@]} -ge 2 ] || { echo "needs at least two tabs"; exit 1; }
TABS=(); for t in "${TL[@]}"; do TABS+=("${t%% *}"); done
A=${TABS[0]}; B=${TABS[1]}; L=${TABS[-1]}; BN=$(tab_n "$B")
LAN=${AIWS_TEST_LAN_HOST:-}
GW=$(ip -4 route show default | awk '/^default via/ {print $3; exit}')
SELF=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i+1); exit}}')
lan() { curl -sk -o /dev/null -m 5 "https://$LAN/"; }
P1=192.168.77.20; P2=192.168.77.21; P3=192.168.77.30   # addresses for openings (only put in sets, never reached)

echo "sandbox"
for c in "${TABS[@]}"; do check "bwrap works under aiws@ hardening ($c)" systemctl start "aiws-check@$c"; done

echo "firewall"
check "ai-$A resolves names" as "ai-$A" getent hosts deb.debian.org
check "ai-$A reaches the internet" as "ai-$A" curl -fsS -m 10 -o /dev/null https://deb.debian.org/
check "ai-$A reaches the internet from inside bwrap" as "ai-$A" "${SANDBOX[@]}" curl -fsS -m 10 -o /dev/null https://deb.debian.org/
refuse "ai-$A cannot reach this server's nginx on loopback" as "ai-$A" curl -sS -m 5 -o /dev/null http://127.0.0.1/
refuse "ai-$A cannot reach local mail (127.0.0.1:25)" as "ai-$A" timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/25'
refuse "ai-$B cannot reach 10.0.0.1" as "ai-$B" curl -sS -m 5 -o /dev/null http://10.0.0.1/
[ -n "$GW" ] && refuse "ai-$A cannot reach the router ($GW)" as "ai-$A" curl -s -m 5 -o /dev/null "http://$GW/"
if [ -n "$LAN" ]; then
  check "root reaches the local machine ($LAN:443)" lan
  refuse "ai-$A cannot reach it" as "ai-$A" curl -sk -m 5 -o /dev/null "https://$LAN/"
  refuse "...nor from inside bwrap" as "ai-$A" "${SANDBOX[@]}" curl -sk -m 5 -o /dev/null "https://$LAN/"
  bak0=$(mktemp); cp "/etc/aiws/allow-$A" "$bak0"
  echo "$LAN" >> "/etc/aiws/allow-$A"; systemctl reload aiws-firewall
  check "a listed address opens up for that tab ($A)" as "ai-$A" curl -sk -m 5 -o /dev/null "https://$LAN/"
  check "...from inside bwrap too" as "ai-$A" "${SANDBOX[@]}" curl -sk -m 5 -o /dev/null "https://$LAN/"
  refuse "...but not for another tab ($B)" as "ai-$B" curl -sk -m 5 -o /dev/null "https://$LAN/"
  cp "$bak0" "/etc/aiws/allow-$A"; rm -f "$bak0"; systemctl reload aiws-firewall
  refuse "closed again after removing it" as "ai-$A" curl -sk -m 5 -o /dev/null "https://$LAN/"
else
  skip "allow-file checks on a local machine (no AIWS_TEST_LAN_HOST)"
fi
check "SSH is accepted only from the addresses in /etc/aiws/ssh-from" bash -c "nft list chain inet aiws input | grep -q 'ip saddr @ssh4 tcp dport 22 accept'"

echo "runner unit: socket folder and permissions (a stand-in ExecStart for aiws@$L)"
mkdir -p /run/systemd/system/aiws@$L.service.d
cat > /run/systemd/system/aiws@$L.service.d/test.conf <<'CONF'
[Service]
ExecStart=
ExecStart=/usr/bin/node -e "const fs=require('fs');require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({uid:process.getuid(),home:fs.readdirSync('/home')}))}).listen(process.env.AIWS_SOCKET,()=>fs.chmodSync(process.env.AIWS_SOCKET,0o660))"
CONF
systemctl daemon-reload; systemctl restart aiws@$L; sleep 1
check "the unit runs" systemctl is-active aiws@$L
check "socket folder is ai-$L:www-data 2750" bash -c "[ \"\$(stat -c '%U:%G %a' /run/aiws/$L)\" = 'ai-$L:www-data 2750' ]"
check "socket is group www-data" bash -c "[ \"\$(stat -c %G /run/aiws/$L/http.sock)\" = www-data ]"
check "www-data (PHP, nginx) can talk to it" as www-data curl -fsS --unix-socket /run/aiws/$L/http.sock http://runner/
refuse "another tab's user cannot" as "ai-$A" curl -fsS --unix-socket /run/aiws/$L/http.sock http://runner/
check "the runner sees only its own home" bash -c "[ \"\$(curl -s --unix-socket /run/aiws/$L/http.sock http://runner/ | jq -c .home)\" = '[\"ai-$L\"]' ]"
systemctl stop aiws@$L; rm -rf /run/systemd/system/aiws@$L.service.d; systemctl daemon-reload; systemctl start aiws@$L

echo "ai-login"
refuse "refuses an unknown tab" /usr/local/sbin/ai-login evil claude
refuse "refuses an unknown AI" /usr/local/sbin/ai-login "$A" grok
refuse "refuses a non-root caller" runuser -u www-data -- /usr/local/sbin/ai-login "$A" claude

echo "backup (on a scratch home, never a real one)"
root=$(mktemp -d); chmod 755 "$root"; h="$root/ai-$L"
install -d -o "ai-$L" -g "ai-$L" -m 0700 "$h" "$h/data" "$h/work/c1" "$h/.claude"
as "ai-$L" sqlite3 "$h/data/runner.sqlite" "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('kept');" >/dev/null
as "ai-$L" bash -c "echo hello > '$h/work/c1/note.txt'; echo do-not-copy > '$h/.claude/.credentials.json'"
dest=$(mktemp -d)
# (The other tabs have no home here, so this day is marked as not complete; its status file is a scratch one too.)
install -d -m 0755 "$root/var"
AIWS_HOME_ROOT=$root AIWS_BACKUP_DIR=$dest AIWS_VAR=$root/var /opt/aiws/server/bin/aiws-backup >/dev/null 2>&1
day=$(ls "$dest")
check "the database is dumped" bash -c "zcat '$dest/$day/$L/data/runner.sqlite.sql.gz' | grep -q kept"
check "conversation files are kept" bash -c "tar -tzf '$dest/$day/$L/work.tar.gz' | grep -q work/c1/note.txt"
refuse "AI logins are never copied" grep -rq do-not-copy "$dest"
check "no root-owned WAL files were left behind" bash -c "! find '$h/data' -user root | grep -q ."
rm -rf "$dest" "$root"

echo "loopback and local sockets"
refuse "ai-$A cannot reach PHP-FPM's socket" as "ai-$A" curl -s -m 3 --unix-socket /run/php/aiws.sock http://x/
refuse "ai-$A cannot reach the allow helper's socket from inside bwrap (no /run there)" as "ai-$A" "${SANDBOX[@]}" test -S /run/aiws-allow.sock
refuse "ai-$A cannot reach the tabs helper's socket (root:www-data 0660)" as "ai-$A" perl -MIO::Socket::UNIX -e 'IO::Socket::UNIX->new(Peer => "/run/aiws-tabs.sock") or exit 1'
check "www-data lists the tabs through the tabs helper" bash -c "printf '{\"op\":\"list\"}\n' | runuser -u www-data -- perl -MIO::Socket::UNIX -e '\$s=IO::Socket::UNIX->new(Peer=>q(/run/aiws-tabs.sock)) or die; print \$s <STDIN>; \$s->shutdown(1); print scalar <\$s>' | jq -e '.ok and (.tabs | length) >= 2'"
abstract=$(ss -xlH | awk '$5 ~ /^@/ {print $5}' | xargs)
check "no abstract unix sockets listen on the host (found: ${abstract:-none})" test -z "$abstract"

echo "allow helper (as the tab's own user, through the socket unit)"
allow() { local u=$1; shift; runuser -u "$u" -- /usr/local/sbin/aiws-allow "$@"; }
S=$(tab_setname "$B")
inset() { nft list set inet aiws "allowp_$S" | grep -q "$1 . $2"; }
bak=$(mktemp); cp -a "/etc/aiws/allow-$B" "$bak"
check "$B opens $P1 port 2222" allow "ai-$B" open "$B" "$P1" 2222
check "...it is in $B's set" inset "$P1" 2222
check "...and in $B's allow file" grep -qx "$P1 2222" "/etc/aiws/allow-$B"
check "opening twice is fine and writes one line" bash -c "runuser -u ai-$B -- /usr/local/sbin/aiws-allow open $B $P1 2222 && [ \$(grep -cx '$P1 2222' /etc/aiws/allow-$B) = 1 ]"
check "...survives a firewall reload (rebuilt from the file)" bash -c "systemctl reload aiws-firewall && nft list set inet aiws allowp_$S | grep -q '$P1 . 2222'"
check "...and what a reboot does (table gone, firewall unit started again) brings it back" bash -c "nft delete table inet aiws && systemctl reload aiws-firewall && nft list set inet aiws allowp_$S | grep -q '$P1 . 2222'"
check "...and a runner restart does not touch it" bash -c "systemctl restart aiws@$B && sleep 1 && nft list set inet aiws allowp_$S | grep -q '$P1 . 2222'"
if [ -n "$LAN" ]; then
  check "...and the local machine opens for $B on exactly that port" bash -c "runuser -u ai-$B -- /usr/local/sbin/aiws-allow open $B $LAN 443 && runuser -u ai-$B -- curl -sk -m 5 -o /dev/null https://$LAN/ && runuser -u ai-$B -- /usr/local/sbin/aiws-allow close $B $LAN 443"
  refuse "...closed again" as "ai-$B" curl -sk -m 5 -o /dev/null "https://$LAN/"
fi
check "close removes it from set and file" bash -c "runuser -u ai-$B -- /usr/local/sbin/aiws-allow close $B $P1 2222 && ! grep -q '$P1 2222' /etc/aiws/allow-$B && ! nft list set inet aiws allowp_$S | grep -q 2222"
for b in "open $A $P1 22|another tab" "open $B $GW 22|the router" "open $B $SELF 22|this machine" \
  "open $B 8.8.8.8 53|a public address" "open $B 127.0.0.1 22|loopback" "open $B 192.168.77.0/24 22|a range" "open $B 192.168.77.0 22|a network address" \
  "open $B 0x0A.0.0.1 22|hex" "open $B 010.0.0.1 22|octal (leading zero)" "open $B 192.168.077.20 22|leading zero" "open $B 3232255252 22|a single number" \
  "open $B fd00::1 22|IPv6" "open $B nas.local 22|a name" "open $B $P1 0|port 0" "open $B $P1 65536|port 65536" \
  "open $B $P1 22;id|shell characters" "open $B $P1 \$(id)|command substitution" "drop $B $P1 22|unknown verb" \
  "open $B 172.32.0.1 22|outside 172.16/12" "open $B $P1|missing port" "open nosuchtab $P1 22|a tab that is not in the registry"; do
  args=${b%%|*}; why=${b##*|}
  refuse "refuses $why ($args)" bash -c "runuser -u ai-$B -- /usr/local/sbin/aiws-allow $(printf '%q ' $args)"
done
refuse "refuses a forged request line straight to the socket (newline smuggling)" bash -c "printf 'open $B $P1 22\nopen $A $P1 22\n' | runuser -u ai-$B -- perl -MIO::Socket::UNIX -e '\$s=IO::Socket::UNIX->new(Peer=>q(/run/aiws-allow.sock)) or die; print \$s <STDIN>; \$s->shutdown(1); \$a=<\$s>; print \$a; exit(\$a=~/^ok/?0:1)' && grep -q '$P1 22' /etc/aiws/allow-$A"
refuse "www-data cannot use the helper at all" runuser -u www-data -- /usr/local/sbin/aiws-allow open "$B" "$P1" 22
check "root may open for any tab" /usr/local/sbin/aiws-allow open "$A" "$P2" 22
/usr/local/sbin/aiws-allow close "$A" "$P2" 22 >/dev/null 2>&1
real=$(mktemp); mv "/etc/aiws/allow-$B" "$real"; ln -s /etc/passwd "/etc/aiws/allow-$B"
refuse "refuses when the allow file is a link (and leaves the target alone)" allow "ai-$B" open "$B" "$P1" 22
check "...the link target is untouched" bash -c "! grep -q '$P1' /etc/passwd"
rm -f "/etc/aiws/allow-$B"; mv "$real" "/etc/aiws/allow-$B"; chown root:root "/etc/aiws/allow-$B"; chmod 0644 "/etc/aiws/allow-$B"
ps=(); for i in $(seq 1 50); do runuser -u "ai-$B" -- /usr/local/sbin/aiws-allow open "$B" "$P3" $((3000+i)) >/dev/null 2>&1 & ps+=($!); done; wait "${ps[@]}"
check "50 openings at once: all 50 in the file, each once" bash -c "[ \$(grep -c '^$P3 ' /etc/aiws/allow-$B) = 50 ] && [ \$(grep '^$P3 ' /etc/aiws/allow-$B | sort -u | wc -l) = 50 ]"
check "...and all 50 in the set" bash -c "[ \$(nft list set inet aiws allowp_$S | grep -o '$P3 . [0-9]*' | wc -l) = 50 ]"
ps=(); for i in $(seq 1 50); do runuser -u "ai-$B" -- /usr/local/sbin/aiws-allow close "$B" "$P3" $((3000+i)) >/dev/null 2>&1 & ps+=($!); done; wait "${ps[@]}"
check "50 closings at once leave nothing behind" bash -c "! grep -q '^$P3 ' /etc/aiws/allow-$B && ! nft list set inet aiws allowp_$S | grep -q '$P3'"
check "every change is logged" grep -q "ai-$B: open $B $P3" /var/log/aiws/allow.log
cp -a "$bak" "/etc/aiws/allow-$B"; rm -f "$bak"; systemctl reload aiws-firewall
check "refusals leave no failed units behind" bash -c "[ -z \"\$(systemctl list-units --failed --plain --no-legend 'aiws-allow@*' 'aiws-tabs@*')\" ]"

echo "AI logins: same places as the adapters, found by a turn, kept across a runner restart"
if [ -f /opt/aiws/runner/src/main.ts ]; then
  cat=$L; u=ai-$L
  lookup() { runuser -u "$u" -- env -i HOME=/home/$u PATH=/usr/local/bin:/usr/bin:/bin node /opt/aiws/server/tests/keyring-turn.mjs; }
  systemctl stop "aiws@$cat"
  secret="test-$(date +%s%N)"
  check "ai-login (runner stopped) stores a test secret in the tab's keyring" bash -c "printf %s '$secret' | AIWS_LOGIN_TEST=1 /usr/local/sbin/ai-login $cat keyring-test"
  systemctl start "aiws@$cat"; sleep 2
  curl -s -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' --unix-socket /run/aiws/$cat/http.sock http://runner/state/refresh
  check "a turn's box (runner's launcher, agy's binds) finds it through the runner's bus" bash -c "[ \"\$(runuser -u $u -- env -i HOME=/home/$u PATH=/usr/local/bin:/usr/bin:/bin node /opt/aiws/server/tests/keyring-turn.mjs)\" = '$secret' ]"
  secret2="test2-$(date +%s%N)"
  check "ai-login with the runner running uses the runner's bus (no second keyring)" bash -c "printf %s '$secret2' | AIWS_LOGIN_TEST=1 /usr/local/sbin/ai-login $cat keyring-test 2>&1 | grep -q \"running runner's keyring\""
  check "...and only one gnome-keyring runs for $u" bash -c "[ \$(pgrep -u $u -c gnome-keyring) = 1 ]"
  systemctl restart "aiws@$cat"; sleep 2
  curl -s -o /dev/null -X POST -H 'Content-Type: application/json' -d '{}' --unix-socket /run/aiws/$cat/http.sock http://runner/state/refresh
  check "after a runner restart the turn still finds the newest login" bash -c "[ \"\$(runuser -u $u -- env -i HOME=/home/$u PATH=/usr/local/bin:/usr/bin:/bin node /opt/aiws/server/tests/keyring-turn.mjs)\" = '$secret2' ]"
  check "ai-login uses CLAUDE_CONFIG_DIR and CODEX_HOME like the adapters" bash -c "grep -q 'CLAUDE_CONFIG_DIR=\"\$home/.claude\"' /usr/local/sbin/ai-login && grep -q 'CODEX_HOME=\"\$home/.codex\"' /usr/local/sbin/ai-login && grep -rq \"stateFolder(deps, '.claude')\" /opt/aiws/runner/src/adapters/claude.ts && grep -rq 'CODEX_HOME' /opt/aiws/runner/src/adapters/codex.ts"
  abstract=$(ss -xlH | awk '$5 ~ /^@/ {print $5}' | xargs)
  check "with a runner and its keyring up, still no abstract sockets (found: ${abstract:-none})" test -z "$abstract"
  runuser -u "$u" -- env -i HOME=/home/$u DBUS_SESSION_BUS_ADDRESS=unix:path=/home/$u/state/keyring/bus PATH=/usr/bin:/bin secret-tool clear aiws login-test >/dev/null 2>&1 || true
else
  bad "the runner is not installed, so the login proof could not run"
fi

echo "namespaces, the updater, backups, bridges"
ns_of() { readlink "/proc/$(systemctl show -p MainPID --value "aiws@$1")/ns/net"; }
host_ns=$(readlink /proc/1/ns/net)
all=""
for c in "${TABS[@]}"; do n=$(ns_of "$c"); all="$all $n"; [ -n "$n" ] && [ "$n" != "$host_ns" ] && ok "aiws@$c runs in its own network namespace" || bad "aiws@$c shares the host's network namespace"; done
[ "$(echo $all | tr ' ' '\n' | sort -u | wc -l)" = ${#TABS[@]} ] && ok "...all different" || bad "namespaces are shared: $all"
inns() { local c=$1; shift; ip netns exec "aiws-$c" runuser -u "ai-$c" -- "$@"; }
check "a runner's namespace reaches the internet" inns "$A" curl -fsS -m 10 -o /dev/null https://deb.debian.org/
check "...and finds names" inns "$A" getent hosts deb.debian.org
[ -n "$GW" ] && refuse "...not the router" inns "$A" curl -s -m 4 -o /dev/null "http://$GW/"
[ -n "$SELF" ] && refuse "...nor this machine on its own address" inns "$A" curl -s -m 4 -o /dev/null "http://$SELF/"
refuse "...nor this machine on the inner address" inns "$A" curl -s -m 4 -o /dev/null "http://10.88.$(tab_n "$A").1/"
refuse "...nor another tab" inns "$A" timeout 5 bash -c "exec 3<>/dev/tcp/10.88.$BN.2/5555"
if [ -n "$LAN" ]; then
  refuse "...nor the local machine" inns "$A" curl -sk -m 5 -o /dev/null "https://$LAN/"
  runuser -u "ai-$A" -- /usr/local/sbin/aiws-allow open "$A" "$LAN" 443 >/dev/null
  check "an opened address is reached from the tab's own network" inns "$A" curl -sk -m 5 -o /dev/null "https://$LAN/"
  refuse "...and from no other tab" inns "$B" curl -sk -m 4 -o /dev/null "https://$LAN/"
  runuser -u "ai-$A" -- /usr/local/sbin/aiws-allow close "$A" "$LAN" 443 >/dev/null
  refuse "...and is gone when closed" inns "$A" curl -sk -m 4 -o /dev/null "https://$LAN/"
fi
check "the nightly CLI update is on" systemctl is-enabled -q aiws-cli-update.timer
check "own loopback and abstract sockets per tab, filtered way out (netns-proof.sh)" bash "$(dirname "$0")/netns-proof.sh" "$(dirname "$0")/.."
check "a close the firewall did not do is never reported as done (allowd-test.sh)" bash "$(dirname "$0")/allowd-test.sh" "$(dirname "$0")/.."
check "the Server page's helper: who may ask, every rule, silent runners (opsd-test.sh)" bash "$(dirname "$0")/opsd-test.sh" "$(dirname "$0")/.."
check "projects are backed up and come back with a restore (backup-test.sh)" bash "$(dirname "$0")/backup-test.sh" "$(dirname "$0")/.."
check "a tab and the site are put back, and a failed restore is undone (restore-test.sh)" bash "$(dirname "$0")/restore-test.sh" "$(dirname "$0")/.."
check "the encrypted copy on another machine, there and back (offsite-test.sh)" bash "$(dirname "$0")/offsite-test.sh" "$(dirname "$0")/.."
check "an upgrade that fails is undone (upgrade-test.sh)" bash "$(dirname "$0")/upgrade-test.sh" "$(dirname "$0")/.."
check "aiws-tool's results and status (tool-test.sh)" bash "$(dirname "$0")/tool-test.sh" "$(dirname "$0")/.."
check "the updater's accounts: aiws-cliupd only DNS and the internet, aiws-clicheck nothing" bash "$(dirname "$0")/updater-users-test.sh" "$(dirname "$0")/.."
check "no allow entry can bridge two tabs (bridge-test.sh)" bash "$(dirname "$0")/bridge-test.sh"
check "tabs added and removed at run time (tabs-test.sh)" bash "$(dirname "$0")/tabs-test.sh" "$(dirname "$0")/.."
check "the tabs helper under its own unit (tabs-unit-test.sh)" bash "$(dirname "$0")/tabs-unit-test.sh" "$(dirname "$0")/.."
check "nginx: tabs come and go without a reload (nginx-tabs-test.sh)" bash "$(dirname "$0")/nginx-tabs-test.sh" "$(dirname "$0")/.."
check "install.sh's options (install-options-test.sh)" bash "$(dirname "$0")/install-options-test.sh" "$(dirname "$0")/.."

echo "listening"
# What this install listens on: nginx on 80 (and 443 with --tls certbot), sshd, mail on loopback. A proxy
# on this machine (behind-proxy 127.0.0.1) has its own ports; those are its business, not checked here.
ngx=$(ss -Hltnp | awk '/"nginx"/ {print $4}' | sed 's/.*://' | sort -un | xargs)
want_ngx="80"; [ -f /etc/nginx/conf.d/aiws-tls.conf ] && want_ngx="80 443"
check "nginx listens on exactly $want_ngx: $ngx" bash -c "[ '$ngx' = '$want_ngx' ]"
ours=$(ss -Hltnp | grep -E '"(node|php-fpm8.4|claude|codex|agy|bwrap)"' | awk '{print $4}' | xargs)
check "no runner, PHP or AI program listens on a TCP port (found: ${ours:-none})" test -z "$ours"
check "port 25 is loopback only" bash -c "! ss -Hltn | awk '{print \$4}' | grep -q '^0.0.0.0:25\|^\*:25'"

echo
echo "server tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
