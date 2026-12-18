#!/usr/bin/env bash
# The nightly updater's accounts. aiws-cliupd may reach DNS and the internet only; aiws-clicheck nothing
# at all; neither the local network, this machine's loopback services nor a tab's namespace.
# The local-network check uses AIWS_TEST_LAN_HOST (a machine that answers HTTPS to root) when given,
# the router otherwise. Loads the firewall from this checkout as a second table (aiwsupdtest) next to
# the installed one, then removes it. Usage (root, after install.sh): bash server/tests/updater-users-test.sh [server-dir]
set -uo pipefail
SRV=${1:-$(cd "$(dirname "$0")/.." && pwd)}
pass=0; fail=0
. "$(dirname "${BASH_SOURCE[0]}")/lib-kill.sh"
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
check()  { local n=$1; shift; if "$@" >/dev/null 2>&1; then ok "$n"; else bad "$n"; fi; }
refuse() { local n=$1; shift; if "$@" >/dev/null 2>&1; then bad "$n"; else ok "$n"; fi; }
for u in aiws-cliupd aiws-clicheck; do id "$u" >/dev/null 2>&1 || { echo "  $u is missing: run install.sh first"; exit 1; }; done
export AIWS_FW_TABLE=aiwsupdtest
listener=""
cleanup() { safe_kill ${listener:-}; bash "$SRV/bin/aiws-firewall" remove >/dev/null; }
trap cleanup EXIT
bash "$SRV/bin/aiws-firewall" apply >/dev/null || { echo "firewall did not load"; exit 1; }
. "$SRV/bin/aiws-tabs-lib.sh"
read -r TAB TN < <(tabs_list | head -1)
[ -n "${TAB:-}" ] || { echo "  needs a tab"; exit 1; }
# A real service in the first tab's namespace, so "refused" means the firewall and not an empty port.
ip netns exec "aiws-$TAB" runuser -u "ai-$TAB" -- node -e "require('net').createServer(s => s.end('hi')).listen(5599)" & listener=$!
sleep 1
as() { local u=$1; shift; runuser -u "$u" -- env HOME=/tmp "$@"; }
LAN=${AIWS_TEST_LAN_HOST:-$(ip -4 route show default | awk '/^default via/ {print $3; exit}')}
echo "aiws-cliupd: DNS and the internet only"
check  "resolves names" as aiws-cliupd getent hosts registry.npmjs.org
check  "reaches the internet (registry.npmjs.org)" as aiws-cliupd curl -fsS -m 10 -o /dev/null https://registry.npmjs.org/
refuse "not the local network ($LAN)" as aiws-cliupd curl -sk -m 5 -o /dev/null https://$LAN/
refuse "not this machine's nginx on loopback" as aiws-cliupd curl -s -m 5 -o /dev/null http://127.0.0.1/
refuse "not local mail on loopback" as aiws-cliupd timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/25'
refuse "not a tab's namespace (a listener in $TAB)" as aiws-cliupd timeout 5 bash -c "exec 3<>/dev/tcp/10.88.$TN.2/5599"
check  "control: root does reach that listener" bash -c "exec 3<>/dev/tcp/10.88.$TN.2/5599"
echo "aiws-clicheck: nothing"
refuse "no DNS" as aiws-clicheck getent hosts registry.npmjs.org
refuse "no internet" as aiws-clicheck curl -sS -m 5 -o /dev/null https://1.1.1.1/
refuse "not the local network" as aiws-clicheck curl -sk -m 5 -o /dev/null https://$LAN/
refuse "not this machine's nginx on loopback" as aiws-clicheck curl -s -m 5 -o /dev/null http://127.0.0.1/
refuse "not a tab's namespace" as aiws-clicheck timeout 5 bash -c "exec 3<>/dev/tcp/10.88.$TN.2/5599"
install -d -o aiws-clicheck -g aiws-clicheck -m 0700 /var/lib/aiws-clicheck
for n in claude codex agy; do
  p=$(readlink -f "/usr/local/bin/$n")
  check "...and its check still passes for $n" bash -c "runuser -u aiws-clicheck -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/aiws-clicheck LANG=C.UTF-8 timeout 300 node /opt/aiws/runner/dev/cli-check.ts $n $p 2>/dev/null | tail -1 | jq -e .ok"
done
echo; echo "updater account tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
