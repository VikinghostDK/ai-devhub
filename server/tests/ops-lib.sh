# Sourced by the backup, restore, offsite, upgrade and tool tests: a throwaway install (folders, tabs, users, units that are
# plain processes), and nothing of the real one. The commands take all of it from AIWS_* settings.
set -uo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 1; }
SRV=${1:-$(cd "$(dirname "$0")/.." && pwd)}
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; [ ! -s "${LOG:-}" ] || tail -n 6 "$LOG" | sed 's/^/          | /'; }
check()  { local n=$1; shift; if "$@" >/dev/null 2>&1; then ok "$n"; else bad "$n"; fi; }
refuse() { local n=$1; shift; if "$@" >/dev/null 2>&1; then bad "$n"; else ok "$n"; fi; }
W=$(mktemp -d /var/tmp/aiws-test.XXXXXX) && [ -d "$W" ] || exit 1
chmod 755 "$W"
LOG=$W/log; : > "$LOG"
export AIWS_ETC=$W/etc AIWS_USER_PREFIX=aiot- AIWS_HOME_ROOT=$W/home AIWS_VAR=$W/var AIWS_OPT=$W/opt/aiws AIWS_RUN=$W/run AIWS_LOCKS=$W/locks
export AIWS_TAB_LOCK=$W/tablock/tabs.lock AIWS_BACKUP_DIR=$W/backups AIWS_VERIFY_USER=aiot-verify AIWS_VERIFY_TMP=$W/verify AIWS_WWW_USER=aiot-www
export AIWS_SITE_PROBE=$W/probe AIWS_WAIT=20 AIWS_BACKUP_MIN_FREE_GB=1 AIWS_SYSTEMCTL=$SRV/tests/ops-systemctl.sh OPS_W=$W
TABS=(garden work2)
units=(); for t in "${TABS[@]}"; do units+=("aiws-optest-$t.service"); done
cleanup() {
  systemctl stop "${units[@]}" 2>/dev/null; systemctl reset-failed "${units[@]}" 2>/dev/null
  rm -rf --one-file-system -- "${W:?}"
  for u in "${TABS[@]/#/aiot-}" aiot-www aiot-verify; do userdel "$u" 2>/dev/null; done
}
trap cleanup EXIT
install -d -m 0755 "$AIWS_HOME_ROOT" "$AIWS_VAR" "$AIWS_RUN" "$W/opt" "$AIWS_OPT" "$AIWS_VERIFY_TMP"
chmod 1777 "$AIWS_VERIFY_TMP"
install -d -m 0750 "$AIWS_ETC"; install -d -m 0700 "$AIWS_LOCKS" "$AIWS_VAR/removed"
# The site "answers" while its PHP is up and nothing says it is broken.
printf '#!/bin/sh\n[ ! -e %s/site-broken ] && [ -e %s/up-php8.4-fpm ]\n' "$W" "$W" > "$W/probe"; chmod 755 "$W/probe"; touch "$W/up-php8.4-fpm"
printf '{"version":1,"tabs":[{"id":"garden","title":"Garden","icon":"user","n":1,"order":0,"created":1},{"id":"work2","title":"Work","icon":"user","n":2,"order":1,"created":1}]}\n' > "$AIWS_ETC/tabs.json"
printf 'HOST=ai.example.com\nMODE=plain\nPROXY=\nBLENDER=no\nCRAFT=no\n' > "$AIWS_ETC/install.conf"
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin aiot-www 2>/dev/null
as() { local u=$1; shift; (cd / && setpriv --reuid "$u" --regid "$u" --clear-groups env -i PATH=/usr/bin:/bin "$@"); }
for t in "${TABS[@]}"; do
  u=aiot-$t; h=$AIWS_HOME_ROOT/$u
  id "$u" >/dev/null 2>&1 || useradd --no-create-home --home-dir "$h" --shell /usr/sbin/nologin --user-group "$u"
  install -d -o "$u" -g "$u" -m 0700 "$h" "$h/data" "$h/work" "$h/work/c1" "$h/projects" "$h/projects/App" "$h/projects/App/src"
  as "$u" sh -c "echo 'note of $t' > '$h/work/c1/note.txt'; echo 'plan of $t' > '$h/projects/App/src/plan.md'; ln -s /etc/passwd '$h/projects/App/link'"
done
install -d -o aiot-www -g aiot-www -m 0700 "$AIWS_VAR/site"
as aiot-www sqlite3 "$AIWS_VAR/site/site.sqlite" "PRAGMA journal_mode=WAL; CREATE TABLE account(id INTEGER, name TEXT); INSERT INTO account VALUES (1,'owner'); CREATE TABLE sessions(id TEXT); INSERT INTO sessions VALUES ('old'); PRAGMA user_version=5;" >/dev/null
site_sql() { as aiot-www sqlite3 "$AIWS_VAR/site/site.sqlite" "$1"; }
db() { as "aiot-$1" sqlite3 "$AIWS_HOME_ROOT/aiot-$1/data/aiws.db" "$2"; }
st() { jq -r "$2" "$AIWS_VAR/$1-status.json" 2>/dev/null; }
run() { "$@" >"$LOG" 2>&1; }
answers() { local i; for i in $(seq 60); do curl -s -f -m 3 --unix-socket "$AIWS_RUN/$1/http.sock" http://r/activity >/dev/null && return 0; sleep 0.25; done; return 1; }
summary() { echo; echo "$1: $pass passed, $fail failed"; [ "$fail" -eq 0 ]; }
