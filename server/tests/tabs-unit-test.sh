#!/usr/bin/env bash
# aiws-tabs.socket and aiws-tabs@.service as installed, under their own hardening: a throwaway copy
# (aiwstt-tabs.socket on /run/aiwstt-tabs.sock) of the real unit files, with the test's folders (/run/aiws-tt,
# /home/aiws-tt), users aiut-<id> and a stand-in for the tab units. Proves that useradd, userdel, moving a
# home and writing the registry work inside the unit, that the peer's uid decides over a real socket, and
# that two requests at once are served one after the other. Removed afterwards. Usage (root): bash tabs-unit-test.sh [server-dir]
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
. "$(dirname "${BASH_SOURCE[0]}")/lib-kill.sh"
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
R=/run/aiws-tt; HM=/home/aiws-tt; SOCK=/run/aiwstt-tabs.sock; U=/run/systemd/system
cleanup() {
  systemctl stop aiwstt-tabs.socket 2>/dev/null
  for u in $(systemctl list-units --plain --no-legend 'aiut-run-*' | awk '{print $1}'); do systemctl stop "$u"; done
  systemctl reset-failed 'aiut-run-*' 'aiwstt-tabs@*' 2>/dev/null
  for u in $(getent passwd | cut -d: -f1 | grep '^aiut-'); do safe_kill_user "$u"; userdel "$u" 2>/dev/null; done
  rm -f "$U/aiwstt-tabs.socket" "$U/aiwstt-tabs@.service"; systemctl daemon-reload
  rm -rf "$R" "$HM" "$SOCK" /run/aiwstt-lock
}
trap cleanup EXIT
install -d -m 0755 "$R" "$R/etc" "$R/run" "$HM"
cp -r "$SRV" "$R/src"; chmod -R a+rX "$R/src"
cat > "$R/systemctl" <<'EOF'
#!/bin/bash
# Stand-in for the tab units: a runner is a small node server as the tab's user; everything else succeeds.
echo "$*" >> /run/aiws-tt/systemctl.log
now=no; a=(); for x in "$@"; do case $x in -q) ;; --now) now=yes ;; *) a+=("$x") ;; esac; done
u=${a[1]:-}; u=${u%.service}
case "${a[0]} $u" in
  "enable aiws@"*) id=${u#aiws@}
    install -d -o "aiut-$id" -g www-data -m 2750 "/run/aiws-tt/run/$id"
    systemd-run -q --unit "aiut-run-$id" -p User="aiut-$id" /usr/bin/node /run/aiws-tt/src/tests/fake-runner.mjs "/run/aiws-tt/run/$id/http.sock" /nonexistent </dev/null >/dev/null 2>&1 ;;
  "disable aiws@"*) systemctl stop "aiut-run-${u#aiws@}" 2>/dev/null; systemctl reset-failed "aiut-run-${u#aiws@}" 2>/dev/null; true ;;
  *) true ;;
esac
EOF
chmod 0755 "$R/systemctl"
sed -e 's|^ListenStream=.*|ListenStream=/run/aiwstt-tabs.sock|' -e 's|^Description=.*|Description=throwaway copy of aiws-tabs.socket (tabs-unit-test)|' \
  "$SRV/systemd/aiws-tabs.socket" > "$U/aiwstt-tabs.socket"
sed -e "s|^ExecStart=.*|ExecStart=/usr/bin/perl $R/src/bin/aiws-tabd|" \
  -e "/^\[Service\]/a Environment=AIWS_ETC=$R/etc AIWS_HOME_ROOT=$HM AIWS_REMOVED=$R/removed AIWS_RUN=$R/run AIWS_TAB_LOG=$R/tabs.log AIWS_TAB_LOCK=/run/aiwstt-lock/tabs.lock AIWS_ALLOW_LOCK=/run/aiwstt-lock/allow.lock AIWS_SYSTEMCTL=$R/systemctl AIWS_USER_PREFIX=aiut- AIWS_TAB_WAIT=20\nReadWritePaths=$R" \
  -e "s|^RuntimeDirectory=aiws-lock|RuntimeDirectory=aiwstt-lock|" \
  "$SRV/systemd/aiws-tabs@.service" > "$U/aiwstt-tabs@.service"
systemctl daemon-reload; systemctl start aiwstt-tabs.socket
ask() { local u=$1; shift; runuser -u "$u" -- perl -MIO::Socket::UNIX -e '$s=IO::Socket::UNIX->new(Peer=>$ARGV[0]) or die "connect: $!\n"; print $s "$ARGV[1]\n"; $s->shutdown(1); print scalar(<$s>) // "no answer\n"' "$SOCK" "$1"; }
j() { jq -r "$1" <<<"$2" 2>/dev/null; }
[ "$(stat -c '%U:%G %a' $SOCK)" = 'root:www-data 660' ] && ok "the socket is root:www-data 0660" || bad "socket mode $(stat -c '%U:%G %a' $SOCK)"
r=$(ask www-data '{"op":"add","title":"Ut Alpha","icon":"case"}')
[ "$(j .ok "$r")" = true ] && id aiut-ut-alpha >/dev/null 2>&1 && ok "www-data adds a tab through the unit: user, home, registry ($(j .tab.id "$r"))" || bad "add over the unit: $r $(journalctl -u 'aiwstt-tabs@*' -n 5 --no-pager -o cat 2>/dev/null)"
[ "$(stat -c '%U %a' "$HM/aiut-ut-alpha" 2>/dev/null)" = "aiut-ut-alpha 700" ] && [ -d "$HM/aiut-ut-alpha/projects" ] && ok "...its home is 0700 with a projects folder" || bad "home"
r=$(ask nobody '{"op":"list"}' 2>&1); [[ $r == *"Permission denied"* ]] && ok "nobody cannot even connect (the socket is root:www-data 0660)" || bad "nobody: $r"
useradd --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin -G www-data aiut-peer
r=$(ask aiut-peer '{"op":"list"}'); [ "$(j .code "$r")" = not_allowed ] && ok "a user in group www-data, but not www-data itself, is refused by the daemon (uid)" || bad "peer in group: $r"
r=$(ask aiut-ut-alpha '{"op":"list"}' 2>&1); [ "$(j .code "$r")" = not_allowed ] || [[ $r == *"connect"* ]] && ok "a tab's user is refused (or cannot even connect: the socket is www-data's)" || bad "tab user: $r"
grep -q 'aiut-peer: refused: not allowed' "$R/tabs.log" && ok "...refusals are logged by the unit" || bad "no refusal in the log"
r=$(ask root '{"op":"list"}'); [ "$(j '.tabs[0].id' "$r")" = ut-alpha ] && ok "root lists the tabs" || bad "root list: $r"
ask www-data '{"op":"add","title":"Ut Two","icon":"user"}' > "$R/a1" & p1=$!
ask www-data '{"op":"add","title":"Ut Three","icon":"user"}' > "$R/a2" & p2=$!
wait "$p1" "$p2"
[ "$(j .ok "$(cat "$R/a1")")" = true ] && [ "$(j .ok "$(cat "$R/a2")")" = true ] && [ "$(jq '.tabs | length' "$R/etc/tabs.json")" = 3 ] \
  && ok "two adds at once over the socket: both made, the registry has three" || bad "two at once: $(cat "$R/a1") $(cat "$R/a2")"
runuser -u aiut-ut-alpha -- bash -c "echo keep > $HM/aiut-ut-alpha/projects/keep.txt"
r=$(ask www-data '{"op":"remove","id":"ut-alpha"}')
moved=$(ls -d "$R"/removed/ut-alpha-* 2>/dev/null)
[ "$(j .ok "$r")" = true ] && ! id aiut-ut-alpha >/dev/null 2>&1 && [ "$(cat "$moved/projects/keep.txt" 2>/dev/null)" = keep ] \
  && ok "remove over the unit: user deleted, home moved whole" || bad "remove: $r"
for t in ut-two ut-three; do ask www-data "{\"op\":\"remove\",\"id\":\"$t\"}" >/dev/null; done
[ "$(stat -c '%a %U' /run/aiwstt-lock 2>/dev/null)" = "700 root" ] && [ -f /run/aiwstt-lock/tabs.lock ] && ok "the lock is in a root-only folder the unit makes (RuntimeDirectory)" || bad "lock folder: $(ls -ld /run/aiwstt-lock 2>&1)"
grep -q 'title "Ut Alpha", icon "case"' "$R/tabs.log" && ok "the unit writes its log (root's own file)" || bad "unit log: $(cat "$R/tabs.log" 2>&1 | head -3)"
[ -z "$(systemctl list-units --failed --plain --no-legend 'aiwstt-tabs@*')" ] && ok "no failed request units left behind" || bad "failed units"
echo; echo "tabs unit tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
