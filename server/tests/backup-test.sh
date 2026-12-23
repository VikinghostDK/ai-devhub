#!/usr/bin/env bash
# The backup holds the projects (without caches), and a tab restored by the steps in server/README.md has
# its databases, conversation folders and projects back. A throwaway tab (registry, user aibk-garden and
# home in temporary folders); never a real one.
# Usage (root, from a checkout): bash server/tests/backup-test.sh [server-dir]
set -uo pipefail
SRV=${1:-$(cd "$(dirname "$0")/.." && pwd)}
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "  ok    $*"; }
bad() { fail=$((fail+1)); echo "  FAIL  $*"; }
root=$(mktemp -d); chmod 755 "$root"; dest=$(mktemp -d); u=aibk-garden; h="$root/$u"
etc=$(mktemp -d); printf '{"version":1,"tabs":[{"id":"garden","title":"Garden","icon":"user","n":1,"order":0,"created":1}]}\n' > "$etc/tabs.json"
export AIWS_ETC=$etc AIWS_USER_PREFIX=aibk- AIWS_REMOVED=$root/removed
id "$u" >/dev/null 2>&1 || useradd --no-create-home --home-dir "$h" --shell /usr/sbin/nologin --user-group "$u"
trap 'rm -rf "$root" "$dest" "$etc"; userdel "$u" 2>/dev/null' EXIT
install -d -o $u -g $u -m 0700 "$h" "$h/data" "$h/work/c1" "$h/projects/Garden/src" "$h/projects/Garden/node_modules/x" "$h/projects/Garden/.cache" "$h/.claude" "$h/projects/Tagged/src"
# A project that carries a CACHEDIR.TAG (a clone, or a turn, put it there) must still be backed up.
printf 'Signature: 8a477f597d28d172789f06886806bc55\n' > "$h/projects/Tagged/CACHEDIR.TAG"
echo keep > "$h/projects/Tagged/src/keep.txt"
[ -s "$h/projects/Tagged/CACHEDIR.TAG" ] || { echo "test setup: no tag"; exit 1; }
runuser -u $u -- sqlite3 "$h/data/runner.sqlite" "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('kept');" >/dev/null
runuser -u $u -- bash -c "echo hello > '$h/work/c1/note.txt'; echo plan > '$h/projects/Garden/src/plan.md'; echo big > '$h/projects/Garden/node_modules/x/i.js'; echo c > '$h/projects/Garden/.cache/c'; echo secret > '$h/.claude/.credentials.json'"
runuser -u $u -- bash -c "echo gh-secret > '$h/data/github.json'; echo gh-secret > '$h/data/github.json.1.tmp'; mkdir -p '$h/data/trash/t1/data' '$h/data/mcp'; echo own > '$h/data/trash/t1/data/github.json'; echo '{}' > '$h/data/mcp/x.json'"
AIWS_HOME_ROOT=$root AIWS_BACKUP_DIR=$dest bash "$SRV/bin/aiws-backup" >/dev/null || bad "the backup ran"
b="$dest/$(ls "$dest")/garden"
[ -f "$b/projects.tar.gz" ] && ok "projects are in the backup" || bad "no projects in the backup"
tar -tzf "$b/projects.tar.gz" 2>/dev/null | grep -q 'node_modules\|\.cache/' && bad "caches were backed up" || ok "...without node_modules and .cache"
tar -tzf "$b/projects.tar.gz" 2>/dev/null | grep -q 'projects/Tagged/src/keep.txt' && ok "a project with a CACHEDIR.TAG is still backed up" || bad "the tagged project was left out"
log="$(dirname "$b")/excluded.log"
grep -q "projects/Garden/node_modules" "$log" 2>/dev/null && grep -q "projects/Garden/.cache" "$log" && ok "what was left out is listed in excluded.log" || bad "no list of what was left out"
[ "$(stat -c %a "$log" 2>/dev/null)" = 600 ] && ok "...readable by root only" || bad "excluded.log mode"
grep -rq secret "$dest" && bad "an AI login was copied" || ok "AI logins are never copied"
[ "$(stat -c %a "$dest")" = 700 ] && ok "the backup folder is root-only" || bad "backup folder mode $(stat -c %a "$dest")"
others=$(tar -tzf "$b/data-other.tar.gz" 2>/dev/null)
grep -q '^data/github\.json' <<<"$others" && bad "the GitHub token was backed up" || ok "the GitHub token is left out"
grep -q '^data/trash/t1/data/github\.json$' <<<"$others" && grep -q '^data/mcp/x\.json$' <<<"$others" && ok "...and nothing else of data/, not even a project's own file of that name" || bad "too much of data/ was left out"
# Restore, exactly as server/README.md says (runner stopped; here there is none).
rm -rf "$h/data" "$h/work" "$h/projects"
runuser -u $u -- mkdir -p "$h/data"
for f in "$b"/data/*.sql.gz; do n=$(basename "$f" .sql.gz); zcat "$f" | runuser -u $u -- sqlite3 "$h/data/$n"; done
for t in data-other work projects; do [ -f "$b/$t.tar.gz" ] && runuser -u $u -- tar -xzf - -C "$h" < "$b/$t.tar.gz"; done
[ "$(runuser -u $u -- sqlite3 "$h/data/runner.sqlite" 'SELECT x FROM t')" = kept ] && ok "restored: the database" || bad "database not restored"
[ "$(cat "$h/work/c1/note.txt" 2>/dev/null)" = hello ] && ok "restored: a conversation's folder" || bad "work not restored"
[ "$(cat "$h/projects/Garden/src/plan.md" 2>/dev/null)" = plan ] && ok "restored: a project's files" || bad "project not restored"
[ "$(stat -c %U "$h/projects/Garden/src/plan.md" 2>/dev/null)" = $u ] && ok "...owned by the tab's user" || bad "wrong owner"
# Little space: nothing is written.
AIWS_HOME_ROOT=$root AIWS_BACKUP_DIR=$dest AIWS_BACKUP_MIN_FREE_GB=100000 bash "$SRV/bin/aiws-backup" >/dev/null 2>&1 && bad "ran without enough space" || ok "refuses to run when too little space would be left"
echo; echo "backup tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
