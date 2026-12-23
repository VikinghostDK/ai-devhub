# Sourced by aiws-backup, aiws-restore, aiws-offsite and aiws-upgrade: where the backups are, which day is
# good, and reading a copy back. What is in a copy came from a tab, so it is never trusted: archives and dumps
# are read by an account of their own (aiws-verify) with no network, or by the tab's own user, never by root.
# The scripts check every step themselves (no `set -e`: it does nothing inside `if` and in pipes).
# Test overrides: AIWS_ETC, AIWS_USER_PREFIX, AIWS_HOME_ROOT, AIWS_VAR, AIWS_OPT, AIWS_RUN, AIWS_LOCKS,
# AIWS_SITE_STATE, AIWS_SYSTEMCTL, AIWS_VERIFY_USER, AIWS_VERIFY_TMP, AIWS_SITE_PROBE.
. "$(dirname "${BASH_SOURCE[0]}")/aiws-tabs-lib.sh"
VAR=${AIWS_VAR:-/var/lib/aiws}
OPT=${AIWS_OPT:-/opt/aiws}
RUN=${AIWS_RUN:-/run/aiws}
HOMES=${AIWS_HOME_ROOT:-/home}
LOCKS=${AIWS_LOCKS:-/run}
DEST=${AIWS_BACKUP_DIR:-/var/backups/aiws}
SITE_STATE=${AIWS_SITE_STATE:-$VAR/site}
SYSTEMCTL=${AIWS_SYSTEMCTL:-systemctl}
FPM_UNIT=php8.4-fpm.service
VERIFY_USER=${AIWS_VERIFY_USER:-aiws-verify}
TAB_RE='^[a-z][a-z0-9-]{1,23}$'
DAY_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
export LC_ALL=C
umask 077

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "$1 B"; }
need_root() { [ "$(id -u)" -eq 0 ] || { echo "$(basename "$0"): run as root" >&2; exit 1; }; }
is_id() { [[ $1 =~ $TAB_RE ]]; }
is_day() { [[ $1 =~ $DAY_RE ]]; }
free_bytes() { df -P --block-size=1 "$1" 2>/dev/null | awk 'NR == 2 {print $4}'; }

# put_json FILE JSON: a status file everyone may read, replaced in one step. No file or project names in it.
put_json() {
  local t="$1.new.$$"
  rm -f "$t"
  printf '%s\n' "$2" > "$t" && chmod 0644 "$t" && mv -fT "$t" "$1" || { rm -f "$t"; echo "the status file $1 could not be written" >&2; return 1; }
}
# get_json FILE FILTER: a value (compact JSON) from a status file, or null.
get_json() { local v; v=$(jq -c "$2 // null" "$1" 2>/dev/null) && [ -n "$v" ] && [[ $v != *$'\n'* ]] && echo "$v" || echo null; }

# take_lock NAME: held until the script ends; false when another command holds it.
take_lock() { local fd; exec {fd}>"$LOCKS/$1.lock" && flock -n "$fd"; }

# as_user USER command...: as that user, from / (it may not see where root is), with nothing of root's environment and no way back up.
as_user() {
  local u=$1; shift
  setpriv --reuid "$u" --regid "$u" --clear-groups --no-new-privs env -C / -i HOME=/nonexistent PATH=/usr/bin:/bin LC_ALL=C "$@"
}
# as_verify command...: as the account that reads copies back: no network, limited memory and time.
as_verify() {
  unshare -n -- setpriv --reuid "$VERIFY_USER" --regid "$VERIFY_USER" --clear-groups --no-new-privs \
    env -C / -i HOME=/nonexistent PATH=/usr/bin:/bin LC_ALL=C prlimit --as=2147483648 timeout 7200 "$@"
}
# verify_open: the account and its throwaway folder $VT, on disk (a large tab does not fit in memory).
verify_open() {
  id "$VERIFY_USER" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$VERIFY_USER" || return 1
  VT=$(mktemp -d "${AIWS_VERIFY_TMP:-/var/tmp}/aiws-verify.XXXXXX") && chown "$VERIFY_USER:$VERIFY_USER" "$VT"
}
verify_close() { [ -z "${VT:-}" ] || rm -rf --one-file-system -- "$VT"; VT=; }

SQL_OPTS=(-safe -init /dev/null)   # no shell or file access from SQL, and no ~/.sqliterc
# What .dump leaves out: the site's database keeps its version here.
SQL_UV="SELECT 'PRAGMA user_version = '||user_version||';' FROM pragma_user_version;"

# dump_whole FILE: a dump that could not read everything still ends with exit 0, but with ROLLBACK.
dump_whole() {
  local end; end=$(gzip -dc < "$1" | tail -n 2) || return 1
  [[ $end =~ ^COMMIT\;$'\n'PRAGMA\ user_version\ =\ -?[0-9]+\;$ ]]
}
# verify_part FILE KIND SHA256: read a copy back from the disk. Sets V_ENTRIES (files in an archive, tables in a
# database), V_SCHEMA (a runner's database) and, when it fails, V_ERR.
verify_part() {
  local f=$1 kind=$2 out db
  V_ENTRIES=0; V_SCHEMA=; V_ERR=
  [ -f "$f" ] && [ ! -L "$f" ] || { V_ERR="the file is missing"; return 1; }
  out=$(sha256sum < "$f") && [ "${out%% *}" = "$3" ] || { V_ERR="the file does not match its checksum"; return 1; }
  if [ "$kind" = tar ]; then
    V_ENTRIES=$(as_verify tar -tzf - < "$f" | wc -l) || { V_ERR="the archive cannot be read to its end"; return 1; }
    return 0
  fi
  dump_whole "$f" || { V_ERR="the database copy is not complete"; return 1; }
  db="$VT/check.db"; rm -f "$db" "$db"-*
  gzip -dc < "$f" | as_verify sqlite3 "${SQL_OPTS[@]}" -bail "$db" >/dev/null || { V_ERR="the database copy cannot be loaded"; return 1; }
  out=$(as_verify sqlite3 "${SQL_OPTS[@]}" "$db" 'PRAGMA integrity_check') && [ "$out" = ok ] || { V_ERR="the database copy is damaged"; return 1; }
  V_ENTRIES=$(as_verify sqlite3 "${SQL_OPTS[@]}" "$db" "SELECT count(*) FROM sqlite_schema WHERE type = 'table'") && [[ $V_ENTRIES =~ ^[0-9]+$ ]] \
    || { V_ERR="the database copy is damaged"; return 1; }
  V_SCHEMA=$(as_verify sqlite3 "${SQL_OPTS[@]}" "$db" 'SELECT version FROM schema_version' 2>/dev/null)
  [[ $V_SCHEMA =~ ^[0-9]{1,9}$ ]] || V_SCHEMA=
  rm -f "$db" "$db"-*
}
kind_of() { case "$1" in *.sql.gz) echo sql ;; *) echo tar ;; esac; }

# --- the days ---
# A day's manifest.json is written last. A day of an older version has none: it was never checked.
days_all() { find "$1" -mindepth 1 -maxdepth 1 -type d -name '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' -printf '%f\n' 2>/dev/null | sort; }
# manifest_ok FOLDER: the manifest is there and names nothing outside the day (a day may come from elsewhere).
manifest_ok() {
  [ -f "$1/manifest.json" ] && [ ! -L "$1/manifest.json" ] && jq -e '
    .version == 1 and (.day | type == "string") and (.ok | type == "boolean") and (.parts | type == "array") and all(.parts[];
      (.tab | type == "string" and test("\\A([a-z][a-z0-9-]{1,23}|_system|_removed/[a-z][a-z0-9-]*-[0-9]{8}T[0-9]{6}Z(-[0-9]+)?)\\z"))
      and (.file | type == "string" and (. == "" or (test("\\.(sql|tar)\\.gz\\z") and (split("/") | all(.[]; . != "" and . != "." and . != ".."))))))
    ' "$1/manifest.json" >/dev/null 2>&1
}
day_good() { manifest_ok "$1" && [ "$(jq -r .ok "$1/manifest.json")" = true ]; }
newest_good() { # FOLDER: the newest day that was read back whole, or nothing
  local d
  while read -r d; do [ -n "$d" ] && day_good "$1/$d" && { echo "$d"; return 0; }; done < <(days_all "$1" | sort -r)
  return 1
}
# read_parts DAYFOLDER [TAB]: the parts into the arrays P_TAB, P_FILE, P_SHA, P_ENTRIES, P_SCHEMA, P_ERROR.
read_parts() {
  local list; P_TAB=(); P_FILE=(); P_SHA=(); P_ENTRIES=(); P_SCHEMA=(); P_ERROR=()
  list=$(mktemp) || return 1
  jq --raw-output0 --arg t "${2:-}" '.parts[] | select($t == "" or .tab == $t)
    | .tab, .file, (.sha256 // ""), (.entries // 0 | tostring), (.schema // "" | tostring), (.error // "")' "$1/manifest.json" > "$list" || { rm -f "$list"; return 1; }
  local a b c d e f
  while IFS= read -r -d '' a && IFS= read -r -d '' b && IFS= read -r -d '' c && IFS= read -r -d '' d && IFS= read -r -d '' e && IFS= read -r -d '' f; do
    P_TAB+=("$a"); P_FILE+=("$b"); P_SHA+=("$c"); P_ENTRIES+=("$d"); P_SCHEMA+=("$e"); P_ERROR+=("$f")
  done < "$list"
  rm -f "$list"
}

# --- tabs and the site ---
runner_get() { curl -s -f -m 5 --max-filesize 1000000 --unix-socket "$RUN/$1/http.sock" "http://runner$2" 2>/dev/null; }
# tab_state ID: idle, busy, mute (runs but does not answer) or down.
tab_state() {
  local a n
  if [ -S "$RUN/$1/http.sock" ] && a=$(runner_get "$1" /activity) && n=$(jq -e '.conversations | arrays | length' <<<"$a" 2>/dev/null); then
    if [ "$n" = 0 ]; then echo idle; else echo busy; fi
  elif $SYSTEMCTL is-active -q "aiws@$1.service"; then echo mute
  else echo down; fi
}
wait_runner() { # ID: until its runner answers, AIWS_WAIT seconds at most
  local i s
  for ((i = 0; i < ${AIWS_WAIT:-60} * 2; i++)); do s=$(tab_state "$1"); case "$s" in idle|busy) return 0 ;; esac; sleep 0.5; done
  return 1
}
version_of() { jq -r '.version // empty' "$1/runner/package.json" 2>/dev/null; }
# site_answers: PHP answers through nginx (what it answers without a sign-in, or without HTTPS).
site_answers() {
  if [ -n "${AIWS_SITE_PROBE:-}" ]; then "$AIWS_SITE_PROBE"; return $?; fi   # ("return" alone means something else inside a trap)
  local host mode proxy code i a=(http://127.0.0.1/api/session)
  conf() { sed -n "s/^$1=//p" "$AIWS_ETC/install.conf" 2>/dev/null | tail -1; }
  host=$(conf HOST); mode=$(conf MODE); proxy=$(conf PROXY)
  case "$mode" in
    certbot) a=(--resolve "$host:443:127.0.0.1" "https://$host/api/session") ;;
    proxy) [ "$proxy" != ::1 ] || a=("http://[::1]/api/session")
           a+=(-H "Host: $host" -H "X-Forwarded-Proto: https" -H "X-Forwarded-For: 203.0.113.1") ;;
    *) a+=(-H "Host: ${host:-localhost}") ;;
  esac
  for i in 1 2 3 4 5 6 7 8 9 10; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "${a[@]}" 2>/dev/null)
    case "$code" in 200|401|421) return 0 ;; esac
    sleep 1
  done
  return 1
}
# ask QUESTION: only the word yes goes on.
ask() { local a=; printf '%s Type yes to go on: ' "$1"; read -r a || true; [ "$a" = yes ]; }
