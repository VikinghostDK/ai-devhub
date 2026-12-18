#!/usr/bin/env bash
# Closing an opening must not report success while it is still open. Runs aiws-allowd directly over a
# socket pair (as root), on a throwaway nft table and folder, with a stand-in nft whose delete fails.
# Usage (root, from a checkout): bash server/tests/allowd-test.sh [server-dir]
set -uo pipefail
SRV=${1:-$(cd "$(dirname "$0")/.." && pwd)}
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
t=$(mktemp -d); export AIWS_ETC=$t AIWS_FW_TABLE=aiwsallowtest AIWS_ALLOW_LOG=$t/allow.log
touch "$t/allow-work"; chmod 0644 "$t/allow-work"
printf '{"version":1,"tabs":[{"id":"work","title":"Work","icon":"case","n":1,"order":0,"created":1}]}\n' > "$t/tabs.json"
export AIWS_ALLOW_LOCK=$t/allow.lock
nft add table inet aiwsallowtest; nft add set inet aiwsallowtest allowp_work '{ type ipv4_addr . inet_service; }'
trap 'nft delete table inet aiwsallowtest 2>/dev/null; rm -rf "$t"' EXIT
cat > "$t/nft-broken-delete" <<'NFT'
#!/bin/sh
[ "$1" = delete ] && exit 1
exec nft "$@"
NFT
chmod +x "$t/nft-broken-delete"
cat > "$t/nft-broken-all" <<'NFT'
#!/bin/sh
case "$1" in delete|get|list) exit 1 ;; esac
exec nft "$@"
NFT
chmod +x "$t/nft-broken-all"
ask() { perl "$SRV/tests/ask-allowd.pl" "$SRV/bin/aiws-allowd" "$1"; }   # the caller is root, as the socket pair says
live() { nft get element inet aiwsallowtest allowp_work '{ 192.168.77.40 . 2222 }' >/dev/null 2>&1; }
r=$(ask "open work 192.168.77.40 2222")
[[ $r == ok* ]] && live && grep -qx '192.168.77.40 2222' "$t/allow-work" && ok "open: live and written" || bad "open: $r"
r=$(AIWS_NFT=$t/nft-broken-delete ask "close work 192.168.77.40 2222")
[[ $r == refused* ]] && ok "a close the firewall did not do is reported as refused ($r)" || bad "a failed close was reported as: $r"
live && ok "...the opening is indeed still live" || bad "the opening vanished"
grep -qx '192.168.77.40 2222' "$t/allow-work" && ok "...and kept in the file for a retry" || bad "the file lost it"
grep -q 'still open in the firewall' "$t/allow.log" && ok "...and logged" || bad "not logged"
r=$(AIWS_NFT=$t/nft-broken-all ask "close work 192.168.77.40 2222")
[[ $r == refused* ]] && ok "a firewall that cannot be read is not taken for closed ($r)" || bad "unreadable firewall answered: $r"
live && grep -qx '192.168.77.40 2222' "$t/allow-work" && ok "...still open, and still in the file for a retry" || bad "...the entry was dropped"
r=$(ask "close work 192.168.77.40 2222")
[[ $r == ok* ]] && ! live && ! grep -q '192.168.77.40 2222' "$t/allow-work" && ok "the retry closes it: gone from the set and the file" || bad "retry: $r"
r=$(ask "close work 192.168.77.40 2222")
[[ $r == ok* ]] && ok "closing what is already closed is fine" || bad "closing twice: $r"
for a in 10.88.2.2 10.88.200.5 10.88.4.1; do
  r=$(ask "open work $a 22")
  [[ $r == refused* ]] && ok "an address of the tabs' networks is refused ($a)" || bad "$a was opened: $r"
done
r=$(ask "open studio 192.168.77.40 22")
[[ $r == *"unknown tab"* ]] && ok "a tab that is not in the registry is refused" || bad "unknown tab: $r"
echo; echo "allowd tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
