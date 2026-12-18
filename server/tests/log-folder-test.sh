#!/usr/bin/env bash
# The log folder after a www-data that was not to be trusted (an upgrade from the old layout, where
# /var/log/aiws was www-data's): install.sh takes it back without following a link, and the root helpers
# never block on, or write through, what was left there. On an installed machine (root); it runs install.sh
# once more with no options and leaves the install working. Usage: bash log-folder-test.sh [checkout-dir]
set -uo pipefail
SRC=$(cd "${1:-$(dirname "$0")/../..}" && pwd)
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
L=/var/log/aiws
victim=$(mktemp /root/aiws-victim.XXXXXX); echo keep > "$victim"; chown root:root "$victim"; chmod 0600 "$victim"
cleanup() { rm -f "$victim" "$L/php/trap"; }
trap cleanup EXIT
pids() { systemctl show -p MainPID --value aiws@work aiws@personal | xargs; }
p0=$(pids)

echo "what a compromised www-data could have left"
[ -e "$L/tabs.log" ] || install -o root -g root -m 0640 /dev/null "$L/tabs.log"   # root's own log, to be kept
mkfifo "$L/evil.fifo"; ln -s "$victim" "$L/old-link"; install -o www-data -g www-data -m 0644 /dev/null "$L/x.log"
mkdir "$L/d"; chown www-data "$L/d"; ln -s "$victim" "$L/d/inside"
install -o www-data -g www-data -m 0644 /dev/null "$L/php-error.log"
ln -s "$victim" "$L/php/trap"; chown -h www-data "$L/php/trap"
before_trap=$(stat -c '%i %U' "$L/php/trap")
bash "$SRC/server/install.sh" > /tmp/aiws-log-folder-install.log 2>&1 && ok "install.sh runs again over it" || bad "install.sh failed: $(tail -3 /tmp/aiws-log-folder-install.log)"
for e in evil.fifo old-link x.log d php-error.log; do [ ! -e "$L/$e" ] && [ ! -L "$L/$e" ] && ok "$e is gone" || bad "$e is still there"; done
[ -f "$L/tabs.log" ] && [ "$(stat -c %U "$L/tabs.log")" = root ] && ok "root's own tabs.log is kept" || bad "tabs.log: $(ls -l "$L/tabs.log" 2>&1)"
[ -d "$L/php" ] && [ ! -L "$L/php" ] && [ "$(stat -c '%U %a' "$L/php")" = "www-data 750" ] && ok "php/ is a real folder, www-data 0750" || bad "php/: $(ls -ld "$L/php")"
[ "$(stat -c '%i %U' "$L/php/trap")" = "$before_trap" ] && ok "nothing inside php/ was touched (a link there stays a link, its own owner)" || bad "php/trap changed"
[ "$(stat -c '%U %a' "$victim")" = "root 600" ] && [ "$(cat "$victim")" = keep ] && ok "no link was followed: the target is as it was" || bad "victim now $(stat -c '%U %a' "$victim")"
[ "$(stat -c '%U:%G %a' "$L")" = "root:root 755" ] && ok "the folder is root's, 0755" || bad "folder $(stat -c '%U:%G %a' "$L")"
sleep 2; for t in work personal; do curl -sf -m 5 --unix-socket "/run/aiws/$t/http.sock" http://runner/activity >/dev/null && ok "aiws@$t is running and answers" || bad "aiws@$t does not answer"; done

echo "the helpers never block on a FIFO in their log's place"
rm -f "$L/tabs.log"; mkfifo "$L/tabs.log"
t0=$(date +%s)
r=$(echo '{"op":"rename","id":"work","title":"Work FIFO"}' | timeout 20 perl /opt/aiws/server/bin/aiws-tabd --local)
[ "$(jq -r .ok <<<"$r" 2>/dev/null)" = true ] && [ $(( $(date +%s) - t0 )) -lt 10 ] && ok "aiws-tabd answers at once ($r)" || bad "aiws-tabd with a FIFO log: [$r]"
[ -p "$L/tabs.log" ] && ok "...and leaves the FIFO alone (no log line goes into it)" || bad "tabs.log is no longer the FIFO"
echo '{"op":"rename","id":"work","title":"Work"}' | timeout 20 perl /opt/aiws/server/bin/aiws-tabd --local >/dev/null
rm -f "$L/tabs.log"
rm -f "$L/allow.log"; mkfifo "$L/allow.log"
t0=$(date +%s)
r=$(timeout 20 /usr/local/sbin/aiws-allow close work 172.31.255.20 9 2>&1)
[[ $r == ok* ]] && [ $(( $(date +%s) - t0 )) -lt 10 ] && ok "aiws-allowd answers at once ($r)" || bad "aiws-allowd with a FIFO log: [$r]"
rm -f "$L/allow.log"
echo '{"op":"list"}' | perl /opt/aiws/server/bin/aiws-tabd --local | jq -e '[.tabs[].title] == ["Work","Personal"]' >/dev/null && ok "the tabs are as before" || bad "tabs changed"
echo; echo "log folder tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
