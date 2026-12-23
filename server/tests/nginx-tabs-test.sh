#!/usr/bin/env bash
# The nginx template with tabs that come and go: every runner location takes any tab id; a tab that does not
# exist answers 404 (never a 502 from a missing socket), a tab whose runner is down 502, a running one is
# passed through; a tab added or removed needs no reload. A throwaway nginx and php-fpm on 127.0.0.1:18471,
# with a stand-in PHP that allows every request, in a temporary folder. Usage (root): bash nginx-tabs-test.sh [server-dir]
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
. "$(dirname "${BASH_SOURCE[0]}")/lib-kill.sh"
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
T=$(mktemp -d /tmp/aiws-ngx.XXXXXX); chmod 0755 "$T"
PORT=18471
pids=()
cleanup() { [ -f "$T/nginx.pid" ] && safe_kill "$(cat "$T/nginx.pid")"; safe_kill "${pids[@]}"; sleep 0.5; rm -rf "$T"; }
trap cleanup EXIT
mkdir -p "$T/root" "$T/run" "$T/tmp" "$T/state"; chown www-data "$T/tmp" "$T/state"
cat > "$T/root/index.php" <<'PHP'
<?php
// Stand-in site: every auth check passes; /api/<tab>/fs/file hands over to nginx's internal location.
if ($_SERVER['REQUEST_URI'] === '/whoami') { echo $_SERVER['REMOTE_ADDR'], '|', $_SERVER['AIWS_PEER_ADDR'] ?? '-'; exit; }
if (preg_match('~^/api/([a-z][a-z0-9-]{1,23})/fs/file~', $_SERVER['REQUEST_URI'], $m)) { header('X-Accel-Redirect: /_runner/' . $m[1] . '/fs/file?path=x'); exit; }
http_response_code(200);
PHP
render() { local text; text=$(cat "$SRV/nginx/aiws.conf.in")
  for kv in LISTEN=127.0.0.1:$PORT ROOT=$T/root FPM=$T/fpm.sock RUNDIR=$T/run CONFIG=$T/site.php LOGIN_RATE=1r/m ACCESS_LOG=$T/access.log; do text=${text//"@${kv%%=*}@"/"${kv#*=}"}; done
  printf '%s\n' "$text"; }
render > "$T/site.conf"
grep -q '@[A-Z_]*@' "$T/site.conf" && { echo "unrendered placeholder"; exit 1; }
# As install.sh --behind-proxy 127.0.0.1 writes it.
( . "$SRV/lib/install-options.sh"; PROXY=127.0.0.1; nginx_proxy_conf ) > "$T/proxy.conf"
cat > "$T/nginx.conf" <<EOF
user www-data;
worker_processes 1;
pid $T/nginx.pid;
error_log $T/error.log;
events {}
http {
  access_log $T/access.log;
  include $T/proxy.conf;
  client_body_temp_path $T/tmp/body; proxy_temp_path $T/tmp/proxy; fastcgi_temp_path $T/tmp/fcgi;
  uwsgi_temp_path $T/tmp/u; scgi_temp_path $T/tmp/s;
  include $T/site.conf;
}
EOF
cat > "$T/fpm.conf" <<EOF
[global]
pid = $T/fpm.pid
error_log = $T/fpm.log
daemonize = no
[t]
user = www-data
group = www-data
listen = $T/fpm.sock
listen.owner = www-data
listen.group = www-data
pm = static
pm.max_children = 2
EOF
php-fpm8.4 -y "$T/fpm.conf" -F & pids+=($!)
nginx -t -c "$T/nginx.conf" -p "$T" >/dev/null 2>&1 && ok "the rendered template passes nginx -t" || { bad "nginx -t: $(nginx -t -c "$T/nginx.conf" -p "$T" 2>&1 | tail -2)"; exit 1; }
nginx -c "$T/nginx.conf" -p "$T"
# A tab with a running runner (alpha), one whose runner is down (beta), none (gamma).
runner() { install -d -o nobody -g www-data -m 2750 "$T/run/$1"
  runuser -u nobody -- node -e "const fs=require('fs');require('http').createServer((q,r)=>{q.resume();q.on('end',()=>r.end('runner $1 '+q.method+' '+q.url))}).listen(process.argv[1],()=>fs.chmodSync(process.argv[1],0o660))" "$T/run/$1/http.sock" & pids+=($!); }
runner alpha
install -d -o nobody -g www-data -m 2750 "$T/run/beta"
for i in $(seq 1 40); do [ -S "$T/run/alpha/http.sock" ] && [ -S "$T/fpm.sock" ] && break; sleep 0.25; done
get() { curl -s -o "$T/body" -w '%{http_code}' -m 10 "$@"; }
B="http://127.0.0.1:$PORT"
want() { # name code curl-args...
  local name=$1 w=$2; shift 2; local got; got=$(get "$@")
  [ "$got" = "$w" ] && ok "$name: $w" || bad "$name: got $got, want $w ($(head -c 120 "$T/body"))"
}
for t in alpha beta gamma; do
  case $t in alpha) w=200 ;; beta) w=502 ;; gamma) w=404 ;; esac
  want "live stream, $t" $w "$B/live/$t/conversations/c1/events?after=3"
  want "upload, $t" $w -X POST --data-binary x "$B/api/$t/fs/upload?path=a"
  want "upload piece, $t" $w -X PUT --data-binary x "$B/api/$t/fs/upload/u1?offset=0"
  want "file through the internal location, $t" $w "$B/api/$t/fs/file?path=x"
done
grep -q 'runner alpha GET /conversations/c1/events?after=3' "$T/body" 2>/dev/null || get "$B/live/alpha/conversations/c1/events?after=3" >/dev/null
grep -q 'runner alpha GET /conversations/c1/events?after=3' "$T/body" && ok "the live stream reaches the tab's own runner, path intact" || bad "live body: $(cat "$T/body")"
want "a long tab id (24 characters) is taken" 404 "$B/live/abcdefghijklmnopqrstuvwx/conversations/c1/events"
get "$B/live/Alpha/conversations/c1/events" >/dev/null; ! grep -q runner "$T/body" && ok "an id that is not a tab id never reaches a runner (it goes to the site)" || bad "Alpha reached a runner"
want "the internal location stays internal" 404 "$B/_runner/alpha/fs/file"
# A tab added and one removed while nginx runs, with no reload.
runner delta
for i in $(seq 1 40); do [ -S "$T/run/delta/http.sock" ] && break; sleep 0.25; done
want "a tab added at run time is served without a reload" 200 "$B/live/delta/conversations/c1/events"
safe_kill "${pids[-1]}"; sleep 0.3; rm -rf "$T/run/delta"
want "a tab removed at run time answers 404 without a reload" 404 "$B/live/delta/conversations/c1/events"
echo "the first-run link and the visitor's address"
get "$B/setup?token=SECRETTOKEN123" >/dev/null; get "$B/whoami?probe=LOGGEDPROBE" >/dev/null; sleep 0.5
grep -q LOGGEDPROBE "$T/access.log" && ! grep -q SECRETTOKEN123 "$T/access.log" && ok "/setup and its token never reach the access log (other pages do)" || bad "access log: $(tail -3 "$T/access.log")"
get -H 'X-Forwarded-For: 203.0.113.9' "$B/whoami" >/dev/null
[ "$(cat "$T/body")" = "203.0.113.9|127.0.0.1" ] && ok "behind the trusted proxy PHP gets the visitor as REMOTE_ADDR and the proxy as AIWS_PEER_ADDR" || bad "whoami: $(cat "$T/body")"
for i in $(seq 1 30); do get -H 'X-Forwarded-For: 203.0.113.10' "$B/login" >/dev/null; done
want "one visitor hammering /login is held back" 429 -H 'X-Forwarded-For: 203.0.113.10' "$B/login"
want "...while another visitor behind the same proxy still gets in" 200 -H 'X-Forwarded-For: 203.0.113.11' "$B/login"
# Let's Encrypt's challenge path is served from /var/lib/aiws/acme (made here for a moment if missing).
acme=/var/lib/aiws/acme; made=()
for d in "$acme" "$acme/.well-known" "$acme/.well-known/acme-challenge"; do [ -d "$d" ] || { mkdir "$d"; made=("$d" "${made[@]}"); }; done
echo tok-ok > "$acme/.well-known/acme-challenge/aiws-test-tok"
want "the ACME challenge path answers" 200 "$B/.well-known/acme-challenge/aiws-test-tok"
grep -q tok-ok "$T/body" && ok "...with the challenge file" || bad "acme body: $(cat "$T/body")"
want "...and nothing else under /.well-known" 404 "$B/.well-known/other"
rm -f "$acme/.well-known/acme-challenge/aiws-test-tok"; for d in "${made[@]}"; do rmdir "$d"; done   # only what was made here
echo; echo "nginx tabs tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
