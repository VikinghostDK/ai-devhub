#!/usr/bin/env bash
# install.sh's options (server/lib/install-options.sh): nothing names a place unless the options do; a
# later run with no options keeps what the earlier one chose; an install from before install.conf keeps
# what its site.php says; site.php gets site_url and trusted_proxy and keeps everything else.
# Temporary folders only. Usage: bash install-options-test.sh [server-dir]   (needs php-cli)
set -uo pipefail
SRV=$(cd "${1:-$(dirname "$0")/..}" && pwd)
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export AIWS_ETC=$T
run() { # options... -> "HOST MODE PROXY BLENDER CRAFT SITE_URL OPTIONS_CHANGED", or "refused <code>"
  ( . "$SRV/lib/install-options.sh"; if resolve_options "$@" 2>/dev/null; then save_options; echo "$HOST $MODE ${PROXY:--} $BLENDER $CRAFT $SITE_URL $OPTIONS_CHANGED"; else echo "refused $?"; fi )
}
site() { AIWS_F=$T/site.php php -r '$c = include getenv("AIWS_F"); echo json_encode($c);'; }
is() { [ "$2" = "$3" ] && ok "$1" || bad "$1: got [$2], want [$3]"; }

is "a first install without --host stops" "$(run)" "refused 2"
is "...and with a host that is not a DNS name" "$(run --host 'a b;c')" "refused 2"
is "...and behind a proxy that is not an address" "$(run --host ai.example.com --behind-proxy proxy.lan)" "refused 2"
is "an unknown option stops" "$(run --host ai.example.com --colour)" "refused 2"
is "two ways in at once stop (certbot and a proxy)" "$(run --host ai.example.com --tls certbot --behind-proxy 10.0.0.5)" "refused 2"
is "...in either order" "$(run --host ai.example.com --behind-proxy 10.0.0.5 --tls off)" "refused 2"
[ ! -e "$T/install.conf" ] && ok "...and a refused run writes nothing" || bad "a refused run wrote install.conf"
is "--host alone stops: a way in must be named (no silent plain HTTP)" "$(run --host ai.example.com)" "refused 2"
is "--tls off names the local trial" "$(run --host AI.Example.com --tls off)" "ai.example.com plain - no no http://ai.example.com yes"
is "a later run with no options keeps it" "$(run)" "ai.example.com plain - no no http://ai.example.com no"
is "--behind-proxy" "$(run --behind-proxy 10.0.0.5)" "ai.example.com proxy 10.0.0.5 no no https://ai.example.com yes"
is "...kept" "$(run)" "ai.example.com proxy 10.0.0.5 no no https://ai.example.com no"
is "--tls certbot replaces the proxy" "$(run --tls certbot --with-blender)" "ai.example.com certbot - yes no https://ai.example.com yes"
is "Blender stays once chosen" "$(run)" "ai.example.com certbot - yes no https://ai.example.com no"
is "Craft is kept when it is installed already" "$(HAVE_CRAFT=yes run)" "ai.example.com certbot - yes yes https://ai.example.com no"
is "...and stays" "$(run)" "ai.example.com certbot - yes yes https://ai.example.com no"
is "a new host" "$(run --host other.example.org --tls off)" "other.example.org plain - yes yes http://other.example.org yes"
is "an IPv6 proxy is written in one normal form" "$(run --behind-proxy 2001:DB8:0:0::0:1)" "other.example.org proxy 2001:db8::1 yes yes https://other.example.org yes"
is "an IPv4 proxy with a leading zero is refused" "$(run --behind-proxy 10.0.0.05)" "refused 2"
is "nginx takes the visitor's address from that proxy only" "$( . "$SRV/lib/install-options.sh"; PROXY=2001:db8::1; nginx_proxy_conf | grep -v '^#' | xargs)" "set_real_ip_from 2001:db8::1; real_ip_header X-Forwarded-For; real_ip_recursive off;"
# An install from before install.conf: its site.php decides.
rm -f "$T/install.conf"
cat > "$T/site.php" <<'PHP'
<?php
// my own notes
return ['auth' => 'oidc', 'site_url' => 'https://old.example.net', 'issuer' => 'https://id.example.net', 'client_id' => 'c', 'client_secret' => 's', 'trusted_proxy' => '10.1.2.3'];
PHP
is "an older install keeps its host and proxy from site.php" "$(run)" "old.example.net proxy 10.1.2.3 no no https://old.example.net no"
( . "$SRV/lib/install-options.sh"; resolve_options --behind-proxy 10.1.2.4 && site_set )
is "site_set changes site_url and trusted_proxy only" "$(site)" '{"auth":"oidc","site_url":"https:\/\/old.example.net","issuer":"https:\/\/id.example.net","client_id":"c","client_secret":"s","trusted_proxy":"10.1.2.4"}'
cp "$SRV/site.example.php" "$T/site.php"; rm -f "$T/install.conf"
is "the example settings name no place" "$(run)" "refused 2"
( umask 000; . "$SRV/lib/install-options.sh"; resolve_options --host ai.example.com --tls off && site_set )
is "site.php is written 0640 from the first byte, whatever the caller's umask" "$(stat -c %a "$T/site.php")" 640
is "a fresh site.php gets the host from the options" "$(AIWS_F=$T/site.php php -r '$c = include getenv("AIWS_F"); echo $c["site_url"], " ", $c["auth"], " [", $c["trusted_proxy"], "]";')" "http://ai.example.com password []"
( . "$SRV/lib/install-options.sh"; resolve_options --host ai.example.com --behind-proxy "10.0.0.9" && SITE_URL="https://ai.example.com'; system('id'); '" && site_set )
[ "$(AIWS_F=$T/site.php php -r '$c = include getenv("AIWS_F"); echo is_array($c) ? $c["site_url"] : "broken";')" = "https://ai.example.com'; system('id'); '" ] \
  && ok "a value with quotes is written as data, never as code" || bad "quoting: $(cat "$T/site.php")"
echo; echo "install options tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
