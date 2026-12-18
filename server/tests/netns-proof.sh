#!/usr/bin/env bash
# Each tab in its own network namespace: own loopback and abstract sockets, a filtered way out. Runs from a
# checkout as root, under throwaway names (tabs alpha and beta in a temporary registry, users aipr-alpha
# and aipr-beta, namespaces awp-*, nft table aiwsproof, 10.89.x), so an installed system is not touched;
# afterwards everything it made is gone. Usage: bash server/tests/netns-proof.sh [server-dir]
# Optional: AIWS_TEST_LAN_HOST=<address> AIWS_TEST_LAN_PORT=<port>, a machine on the local network that
# answers on that TCP port, for the check that an allow entry opens it.
set -uo pipefail
SRV=${1:-$(cd "$(dirname "$0")/.." && pwd)}
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
check()  { local n=$1; shift; if "$@" >/dev/null 2>&1; then ok "$n"; else bad "$n"; fi; }
refuse() { local n=$1; shift; if "$@" >/dev/null 2>&1; then bad "$n"; else ok "$n"; fi; }
export AIWS_NETNS_PREFIX=awp- AIWS_NET_BASE=10.89 AIWS_FW_TABLE=aiwsproof AIWS_USER_PREFIX=aipr-
etc=$(mktemp -d); export AIWS_ETC=$etc
LAN=${AIWS_TEST_LAN_HOST:-}; LANPORT=${AIWS_TEST_LAN_PORT:-443}
GW=$(ip -4 route show default | awk '/^default via/ {print $3; exit}')
SELF=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i+1); exit}}')
printf '{"version":1,"tabs":[{"id":"alpha","title":"Alpha","icon":"case","n":2,"order":0,"created":1},{"id":"beta","title":"Beta","icon":"user","n":4,"order":1,"created":1}]}\n' > "$etc/tabs.json"
printf '0.0.0.0/0\n' > "$etc/http-from"; printf '0.0.0.0/0\n' > "$etc/ssh-from"
# For alpha: the local machine (when given); and, as an attempt to bridge two tabs, beta's whole network (it must not work).
{ [ -n "$LAN" ] && printf '%s %s\n' "$LAN" "$LANPORT"; printf '10.89.4.0/24\n10.89.4.2 5555\n'; } > "$etc/allow-alpha"
for u in aipr-alpha aipr-beta; do id "$u" >/dev/null 2>&1 || useradd --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --user-group "$u"; done
fw_was=$(sysctl -n net.ipv4.ip_forward)
units() { systemctl stop aiws-netns-proof-a aiws-netns-proof-b 2>/dev/null; systemctl reset-failed aiws-netns-proof-a aiws-netns-proof-b 2>/dev/null; true; }
cleanup() {
  units
  bash "$SRV/bin/aiws-firewall" remove >/dev/null
  for c in alpha beta; do bash "$SRV/bin/aiws-netns" down "$c" >/dev/null; done
  for u in aipr-alpha aipr-beta; do userdel "$u" 2>/dev/null; done
  sysctl -qw net.ipv4.ip_forward="$fw_was"; rm -rf "$etc"
}
trap cleanup EXIT
units
for c in alpha beta; do bash "$SRV/bin/aiws-netns" up "$c" >/dev/null || { echo "netns up failed"; exit 1; }; done
bash "$SRV/bin/aiws-firewall" apply >/dev/null || { echo "firewall render failed"; exit 1; }
# A process of a tab, inside its namespace, the way the runner unit runs (systemd NetworkNamespacePath).
as_tab() { local c=$1; shift; systemd-run --wait --pipe -q -p CollectMode=inactive-or-failed -p NetworkNamespacePath=/run/netns/awp-$c -p User=aipr-$c -- "$@"; }
echo "the way out"
# On a machine where AI DevHub is installed, its own firewall drops every network it does not know, these
# test networks included (that is right). There server-test.sh proves the way out on the real networks.
INSTALLED=0; nft list table inet aiws >/dev/null 2>&1 && INSTALLED=1
open_way() { if [ "$INSTALLED" = 1 ]; then echo "  skip  $1 (installed: see server-test.sh)"; elif [ "$2" = lan ] && [ -z "$LAN" ]; then echo "  skip  $1 (no AIWS_TEST_LAN_HOST)"; else local n=$1; shift 2; check "$n" "$@"; fi; }
open_way "alpha reaches the internet from its namespace" net as_tab alpha curl -fsS -m 10 -o /dev/null https://deb.debian.org/
open_way "...and resolves names through the resolver" net as_tab alpha getent hosts deb.debian.org
check "bubblewrap still works inside the namespace" as_tab alpha bwrap --ro-bind / / --unshare-all --share-net --die-with-parent true
open_way "the allow list opens the local machine for alpha (by interface)" lan as_tab alpha timeout 6 bash -c "exec 3<>/dev/tcp/$LAN/$LANPORT"
[ -n "$LAN" ] && refuse "...but not for beta" as_tab beta timeout 6 bash -c "exec 3<>/dev/tcp/$LAN/$LANPORT"
[ -n "$GW" ] && refuse "the router ($GW) is refused" as_tab alpha curl -s -m 6 -o /dev/null "http://$GW/"
[ -n "$SELF" ] && refuse "this machine's nginx on its own address is refused" as_tab alpha curl -s -m 6 -o /dev/null "http://$SELF/"
refuse "this machine's nginx on the veth address is refused" as_tab alpha curl -s -m 6 -o /dev/null http://10.89.2.1/
refuse "another tab's namespace is refused" as_tab alpha timeout 5 bash -c 'exec 3<>/dev/tcp/10.89.4.2/5555'
echo "loopback and abstract sockets"
lis="const net=require('net'); const a=process.argv[1]; net.createServer(s=>s.end('hi')).listen(/^[0-9]+$/.test(a) ? Number(a) : {path: String.fromCharCode(0) + a});"
systemd-run -q -p NetworkNamespacePath=/run/netns/awp-beta -p User=aipr-beta --unit aiws-netns-proof-a node -e "$lis" 5555
systemd-run -q -p NetworkNamespacePath=/run/netns/awp-beta -p User=aipr-beta --unit aiws-netns-proof-b node -e "$lis" aiws-netns-proof
sleep 1
check "control: inside beta, its own loopback listener answers" as_tab beta timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5555'
check "control: the listener also answers on beta's own network address" as_tab beta timeout 5 bash -c 'exec 3<>/dev/tcp/10.89.4.2/5555'
refuse "even with beta's network and port in alpha's allow list, alpha cannot reach it" as_tab alpha timeout 6 bash -c 'exec 3<>/dev/tcp/10.89.4.2/5555'
refuse "from alpha, beta's loopback listener is not there" as_tab alpha timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5555'
refuse "from the host namespace, it is not there either" timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5555'
check "control: a closed port on the host's loopback refuses at once (the reset is not swallowed)" bash -c "timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5556'; [ \$? = 1 ]"
abs="const s=require('net').connect({path: String.fromCharCode(0) + 'aiws-netns-proof'}); s.on('data',()=>process.exit(0)); s.on('error',()=>process.exit(1));"
check "control: inside beta, its abstract socket answers" as_tab beta node -e "$abs"
refuse "from alpha, beta's abstract socket does not exist" as_tab alpha node -e "$abs"
check "...and alpha's namespace lists no abstract sockets at all" bash -c "[ -z \"\$(ip netns exec awp-alpha ss -xlH | awk '\$5 ~ /^@/')\" ]"
echo; echo "netns proof: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
