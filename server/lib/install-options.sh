# Sourced by server/install.sh: the installer's options, and what earlier runs chose.
#   install.sh --host NAME (--tls certbot | --behind-proxy ADDRESS | --tls off) [--with-blender] [--with-craft]
# The choices are kept in $AIWS_ETC/install.conf (root 0644), so a later run with no options keeps them.
# An install made before that file existed keeps what its site.php says (site_url, trusted_proxy).
# Nothing names a real place by default, and nothing is plain HTTP by default: without --host and a way
# in (--tls certbot, --behind-proxy, or --tls off for a trial on this machine), and no earlier choice, it stops.
# Sets: HOST, MODE (plain|certbot|proxy), PROXY, BLENDER (yes|no), CRAFT (yes|no), SITE_URL,
#       OPTIONS_CHANGED (yes|no: HOST, MODE or PROXY differ from the earlier run), WAS_HOST/MODE/PROXY.
# The caller may set HAVE_BLENDER=yes / HAVE_CRAFT=yes when they are installed already (they are kept).
AIWS_ETC=${AIWS_ETC:-/etc/aiws}
HOST_RE='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
IP4_RE='^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$'
IP6_RE='^[0-9a-f:]*:[0-9a-f:]*$'

options_usage() {
  echo "usage: install.sh --host NAME (--tls certbot | --behind-proxy ADDRESS | --tls off) [--with-blender] [--with-craft]" >&2
  echo "  --host NAME             the name people use for this site, e.g. ai.example.com" >&2
  echo "  --tls certbot           nginx gets a certificate from Let's Encrypt itself (ports 80 and 443;" >&2
  echo "                          NAME must point at this machine and port 80 must be reachable)" >&2
  echo "  --behind-proxy ADDRESS  a reverse proxy at ADDRESS ends TLS (it must speak HTTPS to visitors);" >&2
  echo "                          nginx listens on port 80 for that address only" >&2
  echo "  --tls off               no TLS at all, reachable from nobody else: only to check an install. The site" >&2
  echo "                          answers every page with \"HTTPS required\" (its cookies need HTTPS), so nobody" >&2
  echo "                          can sign in until it runs with --tls certbot or --behind-proxy" >&2
  echo "One of --tls certbot, --behind-proxy or --tls off is needed on the first install." >&2
  echo "  --with-blender          headless Blender as a tool for the AIs" >&2
  echo "  --with-craft            the Craft apps as tools for the AIs" >&2
  echo "A later run with no options keeps what the earlier one chose." >&2
}

conf_get() { # key -> the value an earlier run wrote, or nothing
  local f="$AIWS_ETC/install.conf"
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  sed -n "s/^$1=\\(.*\\)\$/\\1/p" "$f" | tail -1
}
site_get() { # key -> a string value from an existing site.php, or nothing (read by PHP, never sourced)
  local f="$AIWS_ETC/site.php"
  [ -f "$f" ] && command -v php >/dev/null || return 0
  AIWS_SITE_FILE=$f AIWS_KEY=$1 php -r '$c = @include getenv("AIWS_SITE_FILE"); $v = is_array($c) ? ($c[getenv("AIWS_KEY")] ?? "") : ""; echo is_string($v) ? $v : "";' 2>/dev/null || true
}

# ip_normal ADDRESS: the one written form of an IP address (IPv6 compressed, lower case), or failure.
ip_normal() { AIWS_IP=$1 php -r '$b = @inet_pton(getenv("AIWS_IP")); if ($b === false) exit(1); echo inet_ntop($b);'; }

resolve_options() {
  local host="" mode="" proxy="" blender=no craft=no ways=0
  while [ $# -gt 0 ]; do
    case "$1" in --tls|--behind-proxy) ways=$((ways + 1)) ;; esac
    if [ "$ways" -gt 1 ]; then echo "install.sh: give one way in only (--tls certbot, --behind-proxy or --tls off)" >&2; options_usage; return 2; fi
    case "$1" in
      --host) [ $# -ge 2 ] || { options_usage; return 2; }; host=$2; shift 2 ;;
      --tls) [ $# -ge 2 ] || { options_usage; return 2; }
             case "$2" in certbot) mode=certbot ;; off) mode=plain ;; *) options_usage; return 2 ;; esac; proxy=""; shift 2 ;;
      --behind-proxy) [ $# -ge 2 ] || { options_usage; return 2; }; mode=proxy; proxy=$2; shift 2 ;;
      --with-blender) blender=yes; shift ;;
      --with-craft) craft=yes; shift ;;
      -h|--help) options_usage; return 2 ;;
      *) echo "install.sh: unknown option $1" >&2; options_usage; return 2 ;;
    esac
  done
  local was_host was_mode was_proxy old_url
  was_host=$(conf_get HOST); was_mode=$(conf_get MODE); was_proxy=$(conf_get PROXY)
  WAS_HOST=; WAS_MODE=; WAS_PROXY=
  if [ -z "$was_host" ]; then
    # An install from before install.conf: what its site.php says.
    old_url=$(site_get site_url)
    if [[ $old_url =~ ^https?://([a-z0-9.-]+)/?$ ]]; then
      was_host=${BASH_REMATCH[1]}
      was_proxy=$(site_get trusted_proxy)
      if [ -n "$was_proxy" ]; then was_mode=proxy; elif [[ $old_url == https://* ]]; then was_mode=certbot; else was_mode=plain; fi
    fi
  fi
  HOST=${host:-$was_host}
  [ -n "$HOST" ] || { echo "install.sh: --host is needed on the first install" >&2; options_usage; return 2; }
  HOST=${HOST,,}
  [[ $HOST =~ $HOST_RE ]] && [ ${#HOST} -le 253 ] || { echo "install.sh: --host must be a DNS name, like ai.example.com" >&2; return 2; }
  if [ -n "$mode" ]; then MODE=$mode; PROXY=$proxy; else MODE=$was_mode; PROXY=$was_proxy; fi
  [ -n "$MODE" ] || { echo "install.sh: say how people reach the site: --tls certbot, --behind-proxy ADDRESS, or --tls off" >&2; options_usage; return 2; }
  case "$MODE" in plain|certbot) PROXY="" ;; proxy) ;; *) echo "install.sh: install.conf has an unknown MODE" >&2; return 2 ;; esac
  if [ "$MODE" = proxy ]; then
    PROXY=${PROXY,,}
    # (AIWS_OPTIONS_DRY: the check before anything is installed, when PHP may not be there yet.)
    { [[ $PROXY =~ $IP4_RE ]] || [[ $PROXY =~ $IP6_RE ]]; } && { [ -n "${AIWS_OPTIONS_DRY:-}" ] || PROXY=$(ip_normal "$PROXY"); } \
      || { echo "install.sh: --behind-proxy needs the proxy's IP address" >&2; return 2; }
  fi
  BLENDER=no; CRAFT=no
  { [ "$blender" = yes ] || [ "$(conf_get BLENDER)" = yes ] || [ "${HAVE_BLENDER:-no}" = yes ]; } && BLENDER=yes
  { [ "$craft" = yes ] || [ "$(conf_get CRAFT)" = yes ] || [ "${HAVE_CRAFT:-no}" = yes ]; } && CRAFT=yes
  case "$MODE" in plain) SITE_URL="http://$HOST" ;; *) SITE_URL="https://$HOST" ;; esac
  WAS_HOST=$was_host; WAS_MODE=$was_mode; WAS_PROXY=$was_proxy
  OPTIONS_CHANGED=no
  [ "$HOST" = "$was_host" ] && [ "$MODE" = "$was_mode" ] && [ "$PROXY" = "$was_proxy" ] || OPTIONS_CHANGED=yes
  return 0
}

save_options() { # writes install.conf atomically
  local f="$AIWS_ETC/install.conf"
  [ ! -L "$f" ] || { echo "install.sh: $f is a link" >&2; return 1; }
  printf '# Written by server/install.sh: what its options chose. A run with options changes it.\nHOST=%s\nMODE=%s\nPROXY=%s\nBLENDER=%s\nCRAFT=%s\n' \
    "$HOST" "$MODE" "$PROXY" "$BLENDER" "$CRAFT" > "$f.new"
  chmod 0644 "$f.new"; mv -f "$f.new" "$f"
}

# site_set: put site_url and trusted_proxy into site.php (everything else in it is kept). PHP reads the
# values from the environment, so they never become code.
site_set() {
  local f="$AIWS_ETC/site.php"
  AIWS_SITE_FILE=$f AIWS_SITE_URL=$SITE_URL AIWS_TRUSTED_PROXY=$PROXY php -r '
    umask(027);   // 0640 from the first byte: the file holds the single sign-on client secret
    $f = getenv("AIWS_SITE_FILE");
    $c = include $f;
    if (!is_array($c)) { fwrite(STDERR, "$f does not return an array\n"); exit(1); }
    $c["site_url"] = getenv("AIWS_SITE_URL");
    $c["trusted_proxy"] = getenv("AIWS_TRUSTED_PROXY");
    $text = "<?php\n// /etc/aiws/site.php: root:www-data 0640. site_url and trusted_proxy are written by server/install.sh.\nreturn " . var_export($c, true) . ";\n";
    $tmp = "$f.new";
    @unlink($tmp);
    $fh = @fopen($tmp, "x");
    if ($fh === false || fwrite($fh, $text) !== strlen($text) || !fclose($fh) || !rename($tmp, $f)) { fwrite(STDERR, "cannot write $f\n"); exit(1); }
  '
}

# nginx_proxy_conf: with --behind-proxy, nginx takes the visitor's address from X-Forwarded-For, from the
# trusted proxy only (realip), so its limits count visitors, not the proxy. PHP then gets the visitor as
# REMOTE_ADDR and the proxy's own address (the TCP peer) as AIWS_PEER_ADDR (see aiws.conf.in).
nginx_proxy_conf() {
  printf '# Written by server/install.sh (--behind-proxy): the visitor address comes from this proxy only.\n'
  printf 'set_real_ip_from %s;\nreal_ip_header X-Forwarded-For;\nreal_ip_recursive off;\n' "$PROXY"
}

# way_in MODE PROXY: the way in, in words.
way_in() { case "$1" in plain) echo "plain HTTP, this machine only (--tls off)" ;; certbot) echo "TLS by certbot" ;; proxy) echo "behind the proxy $2" ;; *) echo "(none yet)" ;; esac; }
