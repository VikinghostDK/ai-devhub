#!/usr/bin/env bash
# Installs, or updates, AI DevHub on this machine (Debian 13, root, systemd, nftables, unprivileged user
# namespaces for bubblewrap). Run as root from a copy of the repository:
#
#   bash server/install.sh --host ai.example.com (--tls certbot | --behind-proxy ADDRESS | --tls off) [--with-blender] [--with-craft]
#
# What it does: code in /opt/aiws (root-owned), /etc/aiws, the firewall (before anything listens), packages,
# Node 24 and the three vendor programs, the PHP pool, nginx, systemd units, the tabs (a fresh install gets "Work" and "Personal"), a
# sandbox check under the runner's hardening, timers, then a smoke test, and last the first-run setup link.
# Running it again updates in place: accounts, tabs and settings are kept, and a run with no options keeps
# what the earlier run chose (/etc/aiws/install.conf). Secrets are never written here.
set -euo pipefail
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OPT=/opt/aiws
FPM_SOCK=/run/php/aiws.sock
STEP=start
step() { STEP=$*; printf '\n== %s\n' "$*"; }
# A step that fails says which one, where and what.
trap 'rc=$?; echo "install.sh: FAILED in step \"$STEP\" (line $LINENO: $BASH_COMMAND, exit $rc)" >&2' ERR
# The options first, with nothing installed or changed: --help and wrong options leave the machine as it is.
. "$SRC/server/lib/install-options.sh"
AIWS_OPTIONS_DRY=1 resolve_options "$@" >/dev/null || exit $?
[ "$(id -u)" -eq 0 ] || { echo "install.sh: run as root" >&2; exit 1; }
render() { # template output key=value...
  local tpl=$1 out=$2; shift 2
  local text; text=$(cat "$tpl")
  for kv in "$@"; do text=${text//"@${kv%%=*}@"/"${kv#*=}"}; done
  if grep -q '@[A-Z_]*@' <<<"$text"; then echo "unrendered placeholder in $tpl" >&2; exit 1; fi
  printf '%s\n' "$text" > "$out.new" && mv "$out.new" "$out"
}
replace_dir() { # src dst: swap a root-owned copy into place
  local src=$1 dst=$2
  rm -rf "$dst.new" && cp -r "$src" "$dst.new"
  chown -R root:root "$dst.new" && chmod -R u=rwX,go=rX "$dst.new"
  rm -rf "$dst.old"; [ -e "$dst" ] && mv "$dst" "$dst.old"; mv "$dst.new" "$dst"; rm -rf "$dst.old"
}
lan_nets() { ip -4 -o route show scope link | awk '$1 ~ /\// && $0 !~ / dev aiws-/ {print $1}' | sort -u; }
has_v6() { [ -e /proc/net/if_inet6 ]; }

step "options"
export DEBIAN_FRONTEND=noninteractive
# What the steps before "packages" need (the options, the firewall, the helpers' accounts), on a minimal
# Debian too.
need=(); for p in php:php8.4-cli nft:nftables jq:jq perl:perl ip:iproute2 sysctl:procps curl:curl; do command -v "${p%%:*}" >/dev/null || need+=("${p#*:}"); done
perl -MJSON::PP -e1 2>/dev/null || need+=(perl)
if [ ${#need[@]} -gt 0 ]; then
  echo "  first: ${need[*]}"
  apt-get update -qq
  apt-get install -y -qq "${need[@]}" >/dev/null
fi
HAVE_BLENDER=no; [ -d /opt/aiws-blender ] && HAVE_BLENDER=yes
HAVE_CRAFT=no; { [ -d /opt/craft ] || systemctl is-enabled -q aiws-craft-update.timer 2>/dev/null; } && HAVE_CRAFT=yes
resolve_options "$@" || exit $?
EXISTING=no; [ -f /etc/aiws/site.php ] && EXISTING=yes
echo "  host $HOST, $(way_in "$MODE" "$PROXY"), Blender $BLENDER, Craft $CRAFT"
if [ "$OPTIONS_CHANGED" = yes ] && [ -n "$WAS_MODE" ]; then
  echo "  CHANGED from: host $WAS_HOST, $(way_in "$WAS_MODE" "$WAS_PROXY")"
  echo "  (site_url, trusted_proxy and http-from follow; nginx is set up for the new way in; nothing else changes)"
fi

step "the updater's accounts"
# Made here, before the firewall loads, so its rules for them are always there: aiws-cliupd may reach
# DNS and the internet only, aiws-clicheck nothing. Same names and homes as server/update-cli.sh.
for u in aiws-cliupd aiws-clicheck; do
  id "$u" >/dev/null 2>&1 || useradd --system --home-dir "/var/lib/$u" --shell /usr/sbin/nologin "$u"
done
getent group aiws-allow >/dev/null || groupadd --system aiws-allow   # the tabs' users: may ask aiws-allowd for openings

step "code in $OPT"
install -d -m 0755 -o root -g root "$OPT"
replace_dir "$SRC/site" "$OPT/site"; rm -rf "$OPT/site/tests"
replace_dir "$SRC/server" "$OPT/server"
tree_hash() { [ -d "$1" ] && (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1) || echo none; }
runner_before=$(tree_hash "$OPT/runner")
if [ -f "$SRC/runner/src/main.ts" ]; then replace_dir "$SRC/runner" "$OPT/runner"; else echo "no runner in $SRC: left $OPT/runner as it is"; fi
runner_changed=no; [ "$runner_before" = "$(tree_hash "$OPT/runner")" ] || runner_changed=yes
chmod 0755 "$OPT"/server/bin/ai-login "$OPT"/server/bin/ai-login-all "$OPT"/server/bin/aiws-allow "$OPT"/server/bin/aiws-tabd \
  "$OPT"/server/bin/aiws-tabs-setup "$OPT"/server/bin/aiws-firewall "$OPT"/server/bin/aiws-netns "$OPT"/server/bin/aiws-backup \
  "$OPT"/server/bin/aiws-recheck "$OPT"/server/bin/sandbox-check "$OPT"/server/bin/aiws-opsd
for c in aiws-backup aiws-restore aiws-offsite aiws-offsite-receive aiws-upgrade aiws-tool; do chmod 0755 "$OPT/server/bin/$c"; done
for c in aiws-backup aiws-restore aiws-offsite aiws-upgrade aiws-tool; do ln -sfn "$OPT/server/bin/$c" "/usr/local/sbin/$c"; done
ln -sfn "$OPT/server/bin/ai-login" /usr/local/sbin/ai-login
ln -sfn "$OPT/server/bin/ai-login-all" /usr/local/sbin/ai-login-all
ln -sfn "$OPT/server/bin/aiws-allow" /usr/local/sbin/aiws-allow
for c in aiws-setup-link aiws-reset-password; do   # the site's own commands, when the site has them
  if [ -f "$OPT/site/bin/$c" ]; then chmod 0755 "$OPT/site/bin/$c"; ln -sfn "$OPT/site/bin/$c" "/usr/local/sbin/$c"; else rm -f "/usr/local/sbin/$c"; fi
done

step "/etc/aiws and state"
install -d -m 0750 -o root -g www-data /etc/aiws
[ -f /etc/aiws/site.php ] || install -m 0640 -o root -g www-data "$SRC/server/site.example.php" /etc/aiws/site.php
chown root:www-data /etc/aiws/site.php; chmod 0640 /etc/aiws/site.php
# site_url and trusted_proxy follow the options; nothing else in site.php is touched.
if [ "$EXISTING" = no ] || [ "$OPTIONS_CHANGED" = yes ] || [ ! -f /etc/aiws/install.conf ]; then
  site_set; chown root:www-data /etc/aiws/site.php; chmod 0640 /etc/aiws/site.php
fi
# Who may reach nginx: written when missing, and again when the way in changed.
if [ ! -f /etc/aiws/http-from ] || [ "$OPTIONS_CHANGED" = yes ]; then
  { printf '# Who may reach nginx (ports 80 and 443): one address or network per line. Apply with: systemctl reload aiws-firewall\n'
    case "$MODE" in certbot) printf '0.0.0.0/0\n::/0\n' ;; proxy) printf '%s\n' "$PROXY" ;; plain) : ;; esac; } > /etc/aiws/http-from
fi
# SSH: an install from before this file existed keeps SSH to the local networks, as it was; a new one
# allows it from anywhere, so a machine reached over the internet is never locked out.
if [ ! -f /etc/aiws/ssh-from ]; then
  { printf '# Who may reach SSH (port 22): one address or network per line. Apply with: systemctl reload aiws-firewall\n'
    if [ "$EXISTING" = yes ]; then lan_nets; else printf '0.0.0.0/0\n::/0\n'; fi; } > /etc/aiws/ssh-from
fi
chmod 0644 /etc/aiws/http-from /etc/aiws/ssh-from
save_options
[ -e /etc/aiws/tabs.json ] && { chown root:root /etc/aiws/tabs.json; chmod 0644 /etc/aiws/tabs.json; }
install -d -m 0755 -o root -g root /var/lib/aiws
install -d -m 0700 -o root -g root /var/lib/aiws/removed
install -d -m 0755 -o root -g root /var/lib/aiws/acme
install -d -m 0700 -o www-data -g www-data /var/lib/aiws/site
# Logs: the folder is root's (the root helpers write tabs.log and allow.log there and open them only as
# plain root-owned files); PHP gets its own subfolder. An older install had the folder owned by www-data:
# whatever www-data could have put there is taken back (links dropped, files made root's).
# Taking the folder back never follows a link: every entry that is not a plain file owned by root goes
# (links, FIFOs, sockets, folders, other users' files, an old php-error.log too), except a real php/ folder,
# whose inside is never touched here.
[ -L /var/log/aiws ] && rm -f /var/log/aiws
install -d -m 0755 -o root -g root /var/log/aiws
chown -h root:root /var/log/aiws; chmod 0755 /var/log/aiws
while IFS= read -r -d '' f; do
  if [ "$f" = /var/log/aiws/php ] && [ -d "$f" ] && [ ! -L "$f" ]; then continue; fi
  if [ -L "$f" ] || [ ! -f "$f" ] || [ "$(stat -c %u -- "$f")" != 0 ]; then rm -rf --one-file-system -- "$f"; fi
done < <(find /var/log/aiws -mindepth 1 -maxdepth 1 -print0)
install -d -m 0750 -o www-data -g adm /var/log/aiws/php
install -d -m 0755 /run/aiws

step "systemd units"
file_hash() { if [ -f "$1" ]; then sha256sum < "$1" | cut -d' ' -f1; else echo none; fi; }
unit_before=$(file_hash /etc/systemd/system/aiws@.service)
install -m 0644 "$SRC"/server/systemd/*.service "$SRC"/server/systemd/*.timer "$SRC"/server/systemd/*.socket /etc/systemd/system/
unit_changed=no; [ "$unit_before" = "$(file_hash /etc/systemd/system/aiws@.service)" ] || unit_changed=yes
# The check unit: the runner unit's exact hardening, with a bubblewrap test as its ExecStart.
sed -e 's/^Description=.*/Description=AI DevHub sandbox check under the runner hardening (%i)/' \
    -e 's/^Type=.*/Type=oneshot/' -e '/^Restart/d' -e '/^ExecStartPre=/d' -e '/^ExecStopPost=/d' \
    -e "s|^ExecStart=.*|ExecStart=$OPT/server/bin/sandbox-check|" -e '/^\[Install\]/,$d' \
    "$SRC/server/systemd/aiws@.service" > /etc/systemd/system/aiws-check@.service
systemctl daemon-reload

step "firewall"
systemctl enable -q aiws-firewall.service
# Reloaded, never restarted, when it runs: every tab's namespace and runner Requires= it, so a restart
# would restart them all (and end their turns).
if systemctl is-active -q aiws-firewall.service; then systemctl reload aiws-firewall.service; else systemctl start aiws-firewall.service; fi
nft list table inet aiws >/dev/null && echo "table inet aiws loaded"
printf 'net.ipv4.ip_forward = 1\n' > /etc/sysctl.d/90-aiws.conf
sysctl -q -p /etc/sysctl.d/90-aiws.conf

step "packages"
# nginx starts as soon as it is installed: the firewall is already loaded by then.
apt-get update -qq
apt-get install -y -qq nginx php8.4-fpm php8.4-cli php8.4-sqlite3 php8.4-curl php8.4-mbstring \
  sqlite3 bubblewrap nftables curl ca-certificates dbus-user-session gnome-keyring libsecret-tools \
  zip openssh-client rsync git dbus-daemon procps perl jq gnupg iproute2 conntrack age >/dev/null
step "image, OCR and document tools for AI turns"
# The sandbox mounts /usr read-only. Debian manages these dependencies for every vendor and tab.
# The list is a file, because `aiws-tool documents` installs the same.
mapfile -t doc_tools < <(grep -v '^#' "$SRC/server/lib/document-tools.txt")
[ ${#doc_tools[@]} -gt 0 ]
apt-get install -y -qq --no-install-recommends "${doc_tools[@]}" >/dev/null
[ "$MODE" = certbot ] && apt-get install -y -qq certbot >/dev/null
# Node 24 (the runner, npm for the updater). The vendor programs themselves come later, through
# server/update-cli.sh, once the firewall holds the updater's accounts.
if ! node -v 2>/dev/null | grep -q '^v24'; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq; apt-get install -y -qq nodejs >/dev/null
fi
node -v

step "PHP pool"
render "$SRC/server/php/aiws-pool.conf.in" /etc/php/8.4/fpm/pool.d/aiws.conf \
  USER=www-data NGINX_USER=www-data FPM="$FPM_SOCK" LOG=/var/log/aiws/php/php-error.log MEMORY=64M \
  BASEDIR="$OPT/site:/var/lib/aiws/site:/etc/aiws/site.php:/etc/aiws/tabs.json:/run/aiws:/run/aiws-tabs.sock:/run/aiws-ops.sock" STATE=/var/lib/aiws/site
[ -f /etc/php/8.4/fpm/pool.d/www.conf ] && mv /etc/php/8.4/fpm/pool.d/www.conf /etc/php/8.4/fpm/pool.d/www.conf.disabled
php-fpm8.4 -t 2>&1 | tail -1
systemctl enable -q php8.4-fpm; systemctl restart php8.4-fpm

step "nginx"
nginx_site() { # listen
  render "$SRC/server/nginx/aiws.conf.in" /etc/nginx/sites-available/aiws \
    LISTEN="$1" ROOT="$OPT/site/public" FPM="$FPM_SOCK" RUNDIR=/run/aiws CONFIG=/etc/aiws/site.php LOGIN_RATE=30r/m \
    ACCESS_LOG=/var/log/nginx/access.log
}
ln -sfn /etc/nginx/sites-available/aiws /etc/nginx/sites-enabled/aiws
rm -f /etc/nginx/sites-enabled/default
# Old workers close their open live streams this long after a reload (see aiws-recheck).
if grep -q '^worker_shutdown_timeout' /etc/nginx/nginx.conf; then
  sed -i 's/^worker_shutdown_timeout.*/worker_shutdown_timeout 10s;/' /etc/nginx/nginx.conf
else
  sed -i '1i worker_shutdown_timeout 10s;' /etc/nginx/nginx.conf
fi
grep -q '^\s*server_tokens off' /etc/nginx/nginx.conf || sed -i 's/^\(\s*\)# *server_tokens off;/\1server_tokens off;/' /etc/nginx/nginx.conf
TLS_CONF=/etc/nginx/conf.d/aiws-tls.conf
PROXY_CONF=/etc/nginx/conf.d/aiws-proxy.conf
nginx_reload() { nginx -t 2>&1 | tail -1; systemctl enable -q nginx; systemctl reload nginx 2>/dev/null || systemctl restart nginx; }
# The listen line(s): the template has one "listen @LISTEN@ default_server;", so an IPv6 twin rides along.
listen_on() { if has_v6; then echo "$1 default_server; listen [::]:$1"; else echo "$1"; fi; }
if [ "$MODE" = proxy ]; then nginx_proxy_conf > "$PROXY_CONF.new" && mv "$PROXY_CONF.new" "$PROXY_CONF"; else rm -f "$PROXY_CONF"; fi
if [ "$MODE" = certbot ]; then
  cert=/etc/letsencrypt/live/$HOST
  if [ ! -f "$cert/fullchain.pem" ]; then
    # First the site on port 80, which answers the ACME challenge from /var/lib/aiws/acme (the firewall
    # already lets port 80 in), then the certificate.
    rm -f "$TLS_CONF"; nginx_site "$(listen_on 80)"; nginx_reload
    if ! certbot certonly --webroot -w /var/lib/aiws/acme -d "$HOST" --deploy-hook "systemctl reload nginx"; then
      # Not half-exposed: the site is taken off again; the firewall stays.
      rm -f /etc/nginx/sites-enabled/aiws; nginx_reload
      echo >&2
      echo "install.sh: no certificate for $HOST. Check that $HOST points at this machine and that port 80 is" >&2
      echo "  reachable from the internet, then run install.sh again. The site is switched off until then." >&2
      exit 1
    fi
  fi
  { echo "# Written by server/install.sh (--tls certbot): the certificate, and port 80 sending everyone to HTTPS."
    echo "ssl_certificate $cert/fullchain.pem;"
    echo "ssl_certificate_key $cert/privkey.pem;"
    echo "ssl_protocols TLSv1.2 TLSv1.3;"
    echo "ssl_session_cache shared:aiws_tls:10m;"
    echo "server {"
    echo "    listen 80 default_server;"
    has_v6 && echo "    listen [::]:80 default_server;"
    echo "    server_name _;"
    echo "    server_tokens off;"
    echo "    location ^~ /.well-known/acme-challenge/ { root /var/lib/aiws/acme; default_type text/plain; try_files \$uri =404; }"
    echo "    location / { return 301 https://$HOST\$request_uri; }"
    echo "}"; } > "$TLS_CONF.new" && mv "$TLS_CONF.new" "$TLS_CONF"
  nginx_site "$(listen_on "443 ssl")"
else
  rm -f "$TLS_CONF"
  nginx_site "$(listen_on 80)"
fi
ln -sfn /etc/nginx/sites-available/aiws /etc/nginx/sites-enabled/aiws
nginx_reload

step "the helpers' sockets"
systemctl enable -q aiws-allow.socket aiws-tabs.socket aiws-ops.socket
systemctl restart aiws-allow.socket aiws-tabs.socket aiws-ops.socket
systemctl reset-failed 'aiws-allow@*' 'aiws-tabs@*' 'aiws-ops@*' 2>/dev/null || true

step "parts from the other tasks (run when their files exist)"
if [ -f "$SRC/server/mcp/install-mcp.sh" ]; then bash "$SRC/server/mcp/install-mcp.sh"; fi
if [ "$BLENDER" = yes ]; then
  bash "$SRC/server/blender/install-blender.sh"
else
  echo "  Blender: not installed (--with-blender installs it)"
fi
# The nightly update of the three vendor programs (server/update-cli.sh, its own units): new versions side
# by side in /opt/ai-cli, checked, switched by the links in /usr/local/bin. On unless AIWS_CLI_UPDATE=off.
install -d -m 0755 /opt/ai-cli
if [ -f "$SRC/server/systemd/aiws-cli-update.service" ] && [ -f "$SRC/server/update-cli.sh" ]; then
  if [ "${AIWS_CLI_UPDATE:-on}" = off ]; then systemctl disable -q --now aiws-cli-update.timer 2>/dev/null || true; echo "  aiws-cli-update.timer: off (AIWS_CLI_UPDATE=off)"
  else systemctl enable -q --now aiws-cli-update.timer; fi
fi
# The Craft apps the AIs may use as tools (server/craft/update-craft.sh): installed and updated by their own
# nightly unit. Only with --with-craft (an install that has them keeps them).
if [ "$CRAFT" = yes ]; then
  systemctl enable -q --now aiws-craft-update.timer
  [ -d /opt/craft ] || echo "  Craft: the apps arrive with the nightly update (or now: bash $OPT/server/craft/update-craft.sh update)"
else
  systemctl disable -q --now aiws-craft-update.timer 2>/dev/null || true
  echo "  Craft: not installed (--with-craft installs it)"
fi

step "vendor programs"
# A first install goes through the same verified path as the nightly update: staged by aiws-cliupd,
# copied by root, checked by aiws-clicheck in the box, switched. Never `npm install -g` as root.
if command -v claude >/dev/null && command -v codex >/dev/null && command -v agy >/dev/null; then
  echo "  claude, codex and agy are present (the nightly update keeps them current)"
elif [ -f "$OPT/server/update-cli.sh" ] && [ -f "$OPT/runner/dev/cli-check.ts" ]; then
  bash "$OPT/server/update-cli.sh" || echo "  update-cli.sh did not install every program; see /var/lib/aiws/cli-status.json" >&2
else
  echo "  server/update-cli.sh or the runner's dev/cli-check.ts is missing: no vendor programs installed" >&2
fi

step "tabs"
fresh_tabs=no; [ -e /etc/aiws/tabs.json ] || fresh_tabs=yes
bash "$OPT/server/bin/aiws-tabs-setup"
. "$OPT/server/bin/aiws-tabs-lib.sh"
mapfile -t TABS < <(tabs_list | cut -d' ' -f1)

step "sandbox check under the runner's hardening"
for c in "${TABS[@]}"; do
  ok=yes; since=$(date +%s); systemctl start "aiws-check@$c.service" || ok=no
  journalctl -u "aiws-check@$c.service" --since "@$since" -o cat --no-pager | grep -E 'ok|FAIL|bwrap' | sed "s/^/  $c: /" || true
  [ "$ok" = yes ] || { echo "sandbox check FAILED for $c" >&2; exit 1; }
done

step "timers"
systemctl enable -q --now aiws-recheck.timer aiws-backup.timer

step "runners"
if [ -f "$OPT/runner/src/main.ts" ]; then
  # Restarted only when their code changed (or they are not running): a restart ends running turns and
  # could interrupt a sign-in in progress. AIWS_RESTART=1 forces it.
  busy() { # conversations of this tab that are busy right now (a restart would interrupt them)
    curl -s -m 5 --unix-socket "/run/aiws/$1/http.sock" 'http://runner/activity' | jq -r '.conversations | length' 2>/dev/null || echo 0
  }
  for c in "${TABS[@]}"; do
    systemctl enable -q "aiws@$c"
    if ! systemctl is-active -q "aiws@$c"; then systemctl restart "aiws@$c"; continue; fi
    [ "$fresh_tabs" = yes ] && continue   # just made and started by aiws-tabd
    if [ "$runner_changed" = yes ] || [ "${AIWS_RESTART:-}" = 1 ] || [ "$unit_changed" = yes ]; then
      n=$(busy "$c")
      if [ "${n:-0}" != 0 ] && [ "${AIWS_RESTART:-}" != force ]; then
        echo "  aiws@$c: $n conversation(s) busy; NOT restarted. Run again later, or AIWS_RESTART=force."
      else
        systemctl restart "aiws@$c"
      fi
    fi
  done
  sleep 2
  for c in "${TABS[@]}"; do printf '  aiws@%s: %s\n' "$c" "$(systemctl is-active "aiws@$c")"; done
else
  echo "runner code not installed yet: units are in place but not started"
fi

step "smoke test"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
w_root=200; w_api=401; w_live=401
case "$MODE" in
  certbot) base=(--resolve "$HOST:443:127.0.0.1" "https://$HOST") ;;
  proxy)
    if [ "$PROXY" = 127.0.0.1 ] || [ "$PROXY" = ::1 ]; then
      # The proxy is on this machine: ask as it would.
      base=(-H "Host: $HOST" -H "X-Forwarded-Proto: https" -H "X-Forwarded-For: 203.0.113.1" "http://$( [ "$PROXY" = ::1 ] && echo '[::1]' || echo 127.0.0.1)")
    else
      # Not through the proxy: the site answers that it is served over HTTPS only (421).
      base=(-H "Host: $HOST" "http://127.0.0.1"); w_root=421; w_api=421; w_live=403
    fi ;;
  *) # --tls off: the site answers that it needs HTTPS (421) on every page.
     base=(-H "Host: $HOST" "http://127.0.0.1"); w_root=421; w_api=421; w_live=403 ;;
esac
url() { local b=("${base[@]}"); b[-1]="${b[-1]}$1"; printf '%s\n' "${b[@]}"; }
mapfile -t u < <(url /);                 printf '  /                     %s (want %s)\n' "$(code "${u[@]}")" "$w_root"
mapfile -t u < <(url /api/session);      printf '  /api/session          %s (want %s)\n' "$(code "${u[@]}")" "$w_api"
if [ ${#TABS[@]} -gt 0 ]; then
  mapfile -t u < <(url "/live/${TABS[0]}/conversations/x/events"); printf '  /live/... no session  %s (want %s)\n' "$(code "${u[@]}")" "$w_live"
fi
mapfile -t u < <(url /index.php);        printf '  /index.php            %s (want 404)\n' "$(code "${u[@]}")"

step "first run"
auth=$(AIWS_SITE_FILE=/etc/aiws/site.php php -r '$c = include getenv("AIWS_SITE_FILE"); echo is_array($c) ? ($c["auth"] ?? "password") : "";')
if [ "$auth" = oidc ]; then
  echo "  single sign-on: people sign in through the provider in /etc/aiws/site.php"
elif [ -x /usr/local/sbin/aiws-setup-link ]; then
  # Only while no owner account exists: the command refuses once there is one.
  if link=$(/usr/local/sbin/aiws-setup-link 2>/dev/null); then
    echo "  Open this link within 60 minutes to make the owner account (it works once):"
    echo "  $link"
    echo "  A new link, if it runs out: aiws-setup-link"
  else
    echo "  the owner account exists (a forgotten password: aiws-reset-password)"
  fi
else
  echo "  aiws-setup-link is missing from this copy of the site" >&2
fi
echo "done"
