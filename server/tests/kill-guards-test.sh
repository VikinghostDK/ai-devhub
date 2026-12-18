#!/usr/bin/env bash
# No target can widen into "everything": the tests' kill guards refuse empty, odd, negative, 0, 1 and own
# pids, and users that are missing, odd, root or system accounts; and the shipped root helpers never kill
# by name, pattern or computed pid at all. Nothing is killed here: kill and pkill are stand-ins that record.
# Usage: bash server/tests/kill-guards-test.sh [server-dir]
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
. "$SRV/tests/lib-kill.sh"
SENT=()
kill()  { SENT+=("kill $*"); }
pkill() { SENT+=("pkill $*"); }
id() { # a stand-in for id -u: two known users
  case "${*: -1}" in alice) echo 1001 ;; root) echo 0 ;; daemon) echo 1 ;; *) return 1 ;; esac
}
refused() { SENT=(); "$@" 2>/dev/null; [ ${#SENT[@]} -eq 0 ]; }
for t in "" "-1" "0" "1" "-9" "abc" "1 2" "12a" "+5" "$$" "-$$" "0012"; do
  refused safe_kill "$t" && ok "safe_kill refuses [$t]" || bad "safe_kill sent ${SENT[*]} for [$t]"
done
SENT=(); safe_kill 4242 2>/dev/null
[ "${SENT[*]}" = "kill 4242" ] && ok "safe_kill sends exactly one plain pid" || bad "safe_kill 4242 sent [${SENT[*]}]"
SENT=(); safe_kill 4242 "" -1 4343 2>/dev/null
[ "${SENT[*]}" = "kill 4242 kill 4343" ] && ok "...and drops the bad ones of a list" || bad "list sent [${SENT[*]}]"
for u in "" "-1" "root" "daemon" "nosuch-user" "a b" "*" "." "-u" "alice;id" "ALICE"; do
  refused safe_kill_user "$u" && ok "safe_kill_user refuses [$u]" || bad "safe_kill_user sent ${SENT[*]} for [$u]"
done
SENT=(); safe_kill_user alice 2>/dev/null
[ "${SENT[*]}" = "pkill -u 1001" ] && ok "safe_kill_user kills a real user by number only" || bad "alice sent [${SENT[*]}]"
unset -f kill pkill id
for f in aiws-tabd aiws-allowd aiws-netns aiws-tabs-setup aiws-tabs-lib.sh aiws-firewall aiws-backup ai-login ai-login-all aiws-recheck; do
  if grep -nE '(^|[^a-z_-])(kill|pkill|killall)([^a-z_-]|$)' "$SRV/bin/$f" | grep -v '^[0-9]*:\s*#' >/dev/null; then
    bad "$f kills something: $(grep -nE '(^|[^a-z_-])(kill|pkill|killall)([^a-z_-]|$)' "$SRV/bin/$f" | head -2)"
  else ok "$f never kills by name, pattern or pid"; fi
done
grep -q 'kill "\$SSH_AGENT_PID"' "$SRV/bin/sandbox-check" && grep -q '\[\[ ${SSH_AGENT_PID:-} =~ \^\[1-9\]\[0-9\]\*\$ \]\]' "$SRV/bin/sandbox-check" \
  && ok "sandbox-check kills only the agent it started, after checking its pid" || bad "sandbox-check's kill is not guarded"
for f in "$SRV"/tests/*.sh; do
  case "$(basename "$f")" in lib-kill.sh|kill-guards-test.sh) continue ;; esac
  if grep -nE '(^|[^a-z_-])(pkill|killall)([^a-z_-]|$)|(^|[;&|{ ]\s*)kill +["$0-9]' "$f" | grep -v '^[0-9]*:\s*#' | grep -q .; then
    bad "$(basename "$f") kills outside the guards: $(grep -nE '(^|[^a-z_-])(pkill|killall)([^a-z_-]|$)|(^|[;&|{ ]\s*)kill +["$0-9]' "$f" | head -1)"
  else ok "$(basename "$f") stops processes only through the guards"; fi
done
echo; echo "kill guard tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
