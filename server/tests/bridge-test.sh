#!/usr/bin/env bash
# No allow entry can bridge two tabs. Puts the second tab's network and a port into the first tab's allow
# list for a moment, starts a listener in the second tab's namespace, and checks that the first cannot reach
# it. Restores the allow file and the firewall afterwards. Needs two tabs.
# Usage (root, installed server): bash server/tests/bridge-test.sh [server-dir-with-firewall-to-add]
#   With a server dir, that dir's aiws-firewall is loaded as a second table (aiwsbridgetest) beside the
#   installed one, so a checkout can be tested before it is installed.
set -uo pipefail
EXTRA=${1:-}
pass=0; fail=0
. "$(dirname "${BASH_SOURCE[0]}")/lib-kill.sh"
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
. /opt/aiws/server/bin/aiws-tabs-lib.sh
mapfile -t T < <(tabs_list)
[ ${#T[@]} -ge 2 ] || { echo "  needs two tabs"; exit 1; }
read -r A _ <<<"${T[0]}"; read -r B BN <<<"${T[1]}"
bak=$(mktemp); cp -a "/etc/aiws/allow-$A" "$bak"
listener=""
cleanup() {
  safe_kill ${listener:-}
  cp -a "$bak" "/etc/aiws/allow-$A"; rm -f "$bak"; systemctl reload aiws-firewall
  [ -n "$EXTRA" ] && AIWS_FW_TABLE=aiwsbridgetest bash "$EXTRA/bin/aiws-firewall" remove >/dev/null
}
trap cleanup EXIT
printf '10.88.%s.0/24\n10.88.%s.2 5598\n' "$BN" "$BN" >> "/etc/aiws/allow-$A"
systemctl reload aiws-firewall
[ -n "$EXTRA" ] && AIWS_FW_TABLE=aiwsbridgetest bash "$EXTRA/bin/aiws-firewall" apply >/dev/null
ip netns exec "aiws-$B" runuser -u "ai-$B" -- node -e "require('net').createServer(s => s.end('hi')).listen(5598)" & listener=$!
sleep 1
if ip netns exec "aiws-$B" runuser -u "ai-$B" -- timeout 3 bash -c "exec 3<>/dev/tcp/10.88.$BN.2/5598"; then ok "control: $B's listener answers on its own address"; else bad "control: no listener"; fi
if ip netns exec "aiws-$A" runuser -u "ai-$A" -- timeout 6 bash -c "exec 3<>/dev/tcp/10.88.$BN.2/5598" 2>/dev/null; then
  bad "$A reached $B through its allow list"
else
  ok "with $B's network and port in $A's allow list, $A still cannot reach it"
fi
echo; echo "bridge tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
