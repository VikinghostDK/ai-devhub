#!/usr/bin/env bash
# A first run through the TLS proxy as a browser does it (cookie jar; Origin and Referer from the page):
# setup link, owner account, sign-in, session, a tab added, used, renamed, reordered and removed, an AI
# sign-in started and cancelled (never completed), the plain-HTTP answer, sign-out. For a fresh install
# behind a proxy on this machine (install.sh --behind-proxy 127.0.0.1, a proxy on 443).
# Usage (root): bash browser-walk.sh HOST   e.g. ai.example.test
set -uo pipefail
H=${1:?host}
B="https://$H"
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
J=$(mktemp); trap 'rm -f "$J" "$J.b"' EXIT
PW='correct horse battery staple 42'
c() { curl -sk --resolve "$H:443:127.0.0.1" -b "$J" -c "$J" -o "$J.b" -w '%{http_code}' "$@"; }   # body in $J.b
body() { cat "$J.b"; }
csrf_field() { grep -o 'name="csrf" value="[^"]*"' "$J.b" | head -1 | sed 's/.*value="//; s/"$//'; }
api() { # method path [json]
  local m=$1 p=$2; shift 2
  c -X "$m" -H "Origin: $B" -H "Referer: $B/chat" -H "X-CSRF-Token: ${CSRF:-}" -H 'Content-Type: application/json' ${1:+--data "$1"} "$B$p"
}

echo "setup"
link=$(/usr/local/sbin/aiws-setup-link 2>/dev/null)
if [[ $link != "$B/setup?token="* ]]; then
  echo "  (no setup link: the account exists already, from an earlier walk)"
else
ok "a setup link"
r=$(c "${link/$B/$B}"); [ "$r" = 303 ] && ok "the link moves the token into a cookie (303)" || bad "link: $r"
r=$(c -H "Referer: $link" "$B/setup"); t=$(csrf_field); [ "$r" = 200 ] && [ -n "$t" ] && ok "the setup page" || bad "setup page: $r"
r=$(c -H "Origin: $B" -H "Referer: $B/setup" --data-urlencode "username=owner" --data-urlencode "password=$PW" --data-urlencode "password2=$PW" --data-urlencode "csrf=$t" "$B/setup")
[[ $r == 30[23] ]] && ok "the owner account is made ($r)" || bad "setup post: $r $(body | head -c 300)"
r=$(c "$link"); [ "$r" = 404 ] || [ "$r" = 303 ] && r2=$(c "$B/setup") && [ "$r2" = 404 ] && ok "after setup, /setup is gone (404)" || bad "setup after: $r / ${r2:-}"
r=$(c "$B/api/session"); [ "$r" = 200 ] && ok "the setup signs the owner in" || bad "not signed in after setup: $r"
r=$(c -X POST -H "Origin: $B" -H "Referer: $B/chat" -H "X-CSRF-Token: $(jq -r .csrf "$J.b")" "$B/logout"); ok "signed out again, to sign in by hand ($r)"
fi

echo "sign in"
r=$(c "$B/login"); t=$(csrf_field); [ "$r" = 200 ] && [ -n "$t" ] && ok "the sign-in page" || bad "login page: $r"
r=$(c -H "Origin: $B" -H "Referer: $B/login" --data-urlencode "username=owner" --data-urlencode "password=wrong-password-123" --data-urlencode "csrf=$t" "$B/login")
[[ $r != 30[23] ]] && ok "a wrong password is refused ($r)" || bad "wrong password let in: $r"
r=$(c "$B/login"); t=$(csrf_field)
r=$(c -H "Origin: $B" -H "Referer: $B/login" --data-urlencode "username=owner" --data-urlencode "password=$PW" --data-urlencode "csrf=$t" "$B/login")
[[ $r == 30[23] ]] && ok "signed in ($r)" || bad "login: $r $(body | head -c 300)"
r=$(c "$B/api/session"); CSRF=$(jq -r .csrf "$J.b" 2>/dev/null)
[ "$r" = 200 ] && [ "$(jq -c '[.categories[].id]' "$J.b")" = '["work","personal"]' ] && ok "/api/session: the two tabs work and personal" || bad "session: $r $(body | head -c 300)"

echo "a tab"
r=$(api POST /api/tabs '{"title":"Studio","icon":"star"}')
[ "$r" = 201 ] && [ "$(jq -r .tab.id "$J.b")" = studio ] && ok "Studio added (201)" || bad "add: $r $(body)"
for i in $(seq 1 60); do r=$(api GET /api/studio/state); [ "$r" = 200 ] && break; sleep 1; done
[ "$r" = 200 ] && ok "its runner answers (after ${i} s)" || bad "studio state: $r $(body | head -c 200)"
r=$(api POST /api/studio/conversations '{"title":"First"}'); conv=$(jq -r .id "$J.b" 2>/dev/null)
[[ $r == 20[01] ]] && [ -n "$conv" ] && [ "$conv" != null ] && ok "a conversation in it" || bad "conversation: $r $(body)"
r=$(api POST "/api/studio/conversations/$conv/messages" '{"text":"Hello"}')
msg=$(body | head -c 300)
if [[ $r == 4?? ]] && jq -e '.error // .message' "$J.b" >/dev/null 2>&1; then ok "a message with no AI signed in is refused cleanly ($r: $(jq -r '.message // .error' "$J.b"))"
elif [ "$r" = 202 ]; then
  for i in $(seq 1 60); do api GET "/api/studio/conversations/$conv" >/dev/null; [ "$(jq -r .conversation.busy "$J.b")" = false ] && break; sleep 1; done
  echo "  (the turn ended after ${i} s; last message: $(jq -c '.messages[-1] | {role, status, error, text: (.text // "" | .[0:160])}' "$J.b" 2>/dev/null))"
  jq -e '.. | strings | select(test("sign|not signed|log in|login"; "i"))' "$J.b" >/dev/null 2>&1 && ok "the message is taken, and the turn ends saying no AI is signed in" || bad "message accepted, no clear refusal: $(body | head -c 400)"
else bad "message: $r $msg"; fi
echo "an AI sign-in, started and cancelled"
r=$(api POST /api/studio/signin/claude); sid=$(jq -r .id "$J.b" 2>/dev/null)
[ "$r" = 201 ] && [ -n "$sid" ] && ok "a Claude sign-in starts ($(jq -r .state "$J.b"))" || bad "signin start: $r $(body)"
url=""; for i in $(seq 1 45); do api GET "/api/studio/signin/$sid" >/dev/null; url=$(jq -r '.url // empty' "$J.b"); st=$(jq -r .state "$J.b"); [ -n "$url" ] && break; [ "$st" = failed ] && break; sleep 1; done
[[ $url == https://claude.ai/* ]] && ok "it shows a claude.ai link (state $st)" || bad "signin: state $st url [$url] $(body | head -c 300)"
r=$(api DELETE "/api/studio/signin/$sid"); [[ $r == 20[04] ]] && ok "cancelled ($r)" || bad "signin cancel: $r $(body)"
echo "rename, order, remove"
r=$(api PATCH /api/tabs/studio '{"title":"Studio 2"}'); [ "$r" = 200 ] && [ "$(jq -r .tab.title "$J.b")" = "Studio 2" ] && ok "renamed" || bad "rename: $r $(body)"
r=$(api PUT /api/tabs/order '{"ids":["studio","work","personal"]}'); [ "$r" = 200 ] && [ "$(jq -c '[.tabs[].id]' "$J.b")" = '["studio","work","personal"]' ] && ok "reordered" || bad "order: $r $(body)"
r=$(api DELETE /api/tabs/studio '{"confirm":"Studio"}'); [ "$r" = 400 ] && ok "a wrong typed title is refused" || bad "wrong confirm: $r"
r=$(api POST /api/account/reauth "{\"password\":\"$PW\"}"); [[ $r == 20[04] ]] && ok "the password given again" || bad "reauth: $r $(body)"
r=$(api DELETE /api/tabs/studio '{"confirm":"Studio 2"}'); [ "$r" = 204 ] && ok "removed (204)" || bad "remove: $r $(body)"
ls -d /var/lib/aiws/removed/studio-* >/dev/null 2>&1 && ok "its home is in $(ls -d /var/lib/aiws/removed/studio-*)" || bad "no removed home"
r=$(api GET /api/session); [ "$(jq -c '[.categories[].id]' "$J.b")" = '["work","personal"]' ] && ok "the session shows work and personal again" || bad "after remove: $(body)"
echo "plain HTTP and sign-out"
r2=$(curl -s -o "$J.b" -w '%{http_code}' -H "Host: $H" http://127.0.0.1/); grep -qi https "$J.b" && [ "$r2" = 421 ] && ok "port 80 without the proxy: $r2 with a message about HTTPS ($(head -c 120 "$J.b" | tr '\n' ' '))" || bad "plain http: $r2 $(head -c 200 "$J.b")"
r=$(c -X POST -H "Origin: $B" -H "Referer: $B/chat" -H "X-CSRF-Token: $CSRF" "$B/logout"); [[ $r == 20? || $r == 30? ]] && ok "signed out ($r)" || bad "logout: $r $(body | head -c 200)"
r=$(c "$B/api/session"); [ "$r" = 401 ] && ok "and the session is gone (401)" || bad "after logout: $r"
echo; echo "browser walk: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
