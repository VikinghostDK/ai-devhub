#!/usr/bin/env bash
# aiws-restore: a tab and the site come back from a backup; damage, a busy tab, a newer database and links put in
# the home are refused or harmless; a restore that fails puts the old folders back. A throwaway install with
# this checkout's own runner (AIWS_FAKE=1, no AI is called).
# Usage (root, from a checkout): bash server/tests/restore-test.sh [server-dir]
. "$(dirname "$0")/ops-lib.sh"
R="$SRV/bin/aiws-restore"; day=2026-01-10; H=$AIWS_HOME_ROOT/aiot-garden; D=$AIWS_BACKUP_DIR/$day
install -d -m 0755 "$AIWS_OPT/site"; cp -r "$SRV/../runner" "$AIWS_OPT/runner"; cp -r "$SRV/../site/src" "$AIWS_OPT/site/src"; chmod -R go+rX "$AIWS_OPT"
for t in "${TABS[@]}"; do "$AIWS_SYSTEMCTL" start "aiws@$t"; done
answers garden && answers work2 || { echo "test setup: the runner does not start"; journalctl -u aiws-optest-garden -n 20 --no-pager; exit 1; }
schema=$(db garden 'SELECT version FROM schema_version')
db garden "CREATE TABLE mark(x); INSERT INTO mark VALUES ('from the backup')"
AIWS_BACKUP_DAY=$day run "$SRV/bin/aiws-backup" && ok "a backup of the throwaway install" || bad "no backup"
asides() { find "$H" -maxdepth 1 -name 'before-restore-*'; }
put_away() { local a; for a in $(asides); do mv "$a" "$W/away-$RANDOM$RANDOM"; done; }   # out of the way of the next check

echo "list and test"
run "$R" list && grep -q "^$day  good" "$LOG" && grep -q garden "$LOG" && ok "list shows the day, that it is good, and its tabs" || bad "list"
cd "$SRV/bin"; ln -s "$AIWS_BACKUP_DIR" "$W/linked"; run bash aiws-restore --dir "$W/linked" list && grep -q "^$day  good" "$LOG" && ok "...also started by a relative name" || bad "relative"; cd /
run "$R" test && grep -q 'can be restored (3 of 3)' "$LOG" && ok "test unpacks every tab and the system part" || bad "test"
[ -z "$(ls -A "$AIWS_VERIFY_TMP")" ] && ok "...and leaves nothing behind" || bad "left $(ls "$AIWS_VERIFY_TMP")"

echo "a tab"
later() { db garden "UPDATE mark SET x = 'later'"; as aiot-garden sh -c "echo later > '$H/work/c1/note.txt'; echo new > '$H/projects/new.txt'; mv '$H/projects/App' '$H/App-$RANDOM'"; }
later
refuse "without a yes nothing happens" bash -c "echo no | '$R' tab garden"
[ "$(db garden 'SELECT x FROM mark')" = later ] && ok "...and nothing changed" || bad "changed without a yes"
run "$R" tab garden --yes && ok "restored" || bad "not restored"
[ "$(db garden 'SELECT x FROM mark')" = 'from the backup' ] && ok "the database is back" || bad "the database"
[ "$(cat "$H/work/c1/note.txt")" = 'note of garden' ] && [ "$(cat "$H/projects/App/src/plan.md")" = 'plan of garden' ] && [ ! -e "$H/projects/new.txt" ] && ok "conversation folders and projects are back" || bad "files"
[ "$(stat -c %U "$H/projects/App/src/plan.md" "$H/data" "$H/data/aiws.db" | sort -u)" = aiot-garden ] && ok "all of it belongs to the tab's user" || bad "owner"
[ "$(readlink "$H/projects/App/link")" = /etc/passwd ] && ok "a link stays a link" || bad "link"
aside=$(asides); [ "$(cat "$aside/work/c1/note.txt")" = later ] && [ -f "$aside/data/aiws.db" ] && [ -f "$aside/projects/new.txt" ] && ok "what was there before is kept" || bad "the old folders"
grep -qF "$aside" "$LOG" && ok "...and the command says where" || bad "the command does not say where"
answers garden && ok "the runner answers" || bad "the runner"
[ "$(cat "$AIWS_HOME_ROOT/aiot-work2/work/c1/note.txt")" = 'note of work2' ] && ok "the other tab was not touched" || bad "the other tab"
put_away

echo "a tab whose database is broken"
"$AIWS_SYSTEMCTL" stop aiws@garden; as aiot-garden sh -c "cd '$H/data' && for f in aiws.db-wal aiws.db-shm; do [ ! -e \$f ] || mv \$f ../old-\$f; done; echo broken > aiws.db"; "$AIWS_SYSTEMCTL" start aiws@garden; sleep 1
refuse "its runner is down (test setup)" curl -s -f -m 3 --unix-socket "$AIWS_RUN/garden/http.sock" http://r/activity
run "$R" tab garden --yes && answers garden && [ "$(db garden 'SELECT x FROM mark')" = 'from the backup' ] && ok "comes back from the backup" || bad "not restored"
put_away

echo "a restore that fails"
same() { [ "$(db garden 'SELECT x FROM mark')" = later ] && [ "$(cat "$H/work/c1/note.txt")" = later ] && [ -f "$H/projects/new.txt" ] && [ ! -e "$H/projects/App" ] && [ -z "$(asides)" ] && answers garden; }
later
echo 'start aiws@garden' > "$W/fail-on"
run "$R" tab garden --yes && bad "said it worked" || ok "a runner that does not start: refused"
same && ok "...the old folders are back, and the tab answers" || bad "not as before: $(ls -a "$H")"
mv "$AIWS_OPT/runner/src/main.ts" "$W/main.ts"
AIWS_WAIT=2 run "$R" tab garden --yes && bad "said it worked" || ok "a runner that never answers: refused"
grep -q 'the runner does not answer' "$LOG" && ok "...and it says that the runner still does not answer" || bad "not said"
mv "$W/main.ts" "$AIWS_OPT/runner/src/main.ts"; "$AIWS_SYSTEMCTL" start aiws@garden
[ "$(db garden 'SELECT x FROM mark')" = later ] && [ -f "$H/projects/new.txt" ] && ok "...the old folders are back" || bad "not as before: $(ls -a "$H")"
put_away

echo "refused, with nothing changed"
node -e 'require("http").createServer((q,r)=>r.end(JSON.stringify({conversations:[{id:"c"}]}))).listen(process.argv[1])' "$W/busy.sock" & bp=$!
sleep 0.5; mv "$AIWS_RUN/garden/http.sock" "$W/real.sock"; ln -s "$W/busy.sock" "$AIWS_RUN/garden/http.sock"
run "$R" tab garden --yes && bad "a busy tab was restored" || { grep -q 'something is running' "$LOG" && ok "a busy tab" || bad "another reason"; }
mv -f "$W/real.sock" "$AIWS_RUN/garden/http.sock"; kill "$bp" 2>/dev/null; wait "$bp" 2>/dev/null
cp -a "$D" "$W/day"
f="$D/garden/projects.tar.gz"; printf 'X' | dd of="$f" bs=1 seek=100 conv=notrunc 2>/dev/null
run "$R" tab garden --yes && bad "a damaged archive was used" || { grep -q checksum "$LOG" && ok "one changed byte in an archive" || bad "another reason"; }
run "$R" test && bad "test missed it" || ok "...test says so too"
cp -a "$W/day/garden/projects.tar.gz" "$f"; f="$D/garden/data/aiws.db.sql.gz"; truncate -s -20 "$f"
run "$R" tab garden --yes && bad "a cut-off dump was used" || ok "a cut-off database copy"
# A dump that is whole as a file, but not as a database (the checksum made to match).
swap() { sum=$(sha256sum < "$f" | cut -d' ' -f1); jq --arg s "$sum" '(.parts[] | select(.tab == "garden" and .file == "data/aiws.db.sql.gz") | .sha256) = $s' "$W/day/manifest.json" > "$D/manifest.json"; }
printf 'BEGIN TRANSACTION;\nROLLBACK; -- due to errors\nPRAGMA user_version = 0;\n' | gzip -n > "$f"; swap
run "$R" tab garden --yes && bad "a dump with errors was used" || { grep -q 'not complete' "$LOG" && ok "a dump that ended in errors" || bad "another reason"; }
printf '.shell touch %s/verify/ran\nBEGIN TRANSACTION;\nCOMMIT;\nPRAGMA user_version = 0;\n' "$W" | gzip -n > "$f"; swap
run "$R" tab garden --yes && bad "a dump that asks for a shell was used" || { [ ! -e "$W/verify/ran" ] && ok "a dump that asks for a shell gets none" || bad "a dump ran a command"; }
cp -a "$W/day/garden/data/aiws.db.sql.gz" "$f"; cp -a "$W/day/manifest.json" "$D/manifest.json"
sed -i "s/^export const SCHEMA_VERSION = .*/export const SCHEMA_VERSION = $((schema - 1));/" "$AIWS_OPT/runner/src/store.ts"
run "$R" tab garden --yes && bad "a newer database was restored" || { grep -q 'newer version' "$LOG" && ok "a backup from a newer version" || bad "another reason"; }
sed -i "s/^export const SCHEMA_VERSION = .*/export const SCHEMA_VERSION = $schema;/" "$AIWS_OPT/runner/src/store.ts"
jq '.parts[0].file = "../../x.tar.gz"' "$W/day/manifest.json" > "$D/manifest.json"
run "$R" tab garden "$day" --yes && bad "a list that leaves the day was used" || ok "a list that names files outside the day"
cp -a "$W/day/manifest.json" "$D/manifest.json"
refuse "a tab that does not exist" "$R" tab nobody --yes
exec 7>"$AIWS_LOCKS/aiws-backup.lock"; flock 7; run "$R" tab garden --yes && bad "ran beside a backup" || ok "while a backup runs"; exec 7>&-
same && ok "after all of these the tab is as it was" || bad "changed: $(ls -a "$H")"

echo "what a tab put in its home"
# Links in place of the folders, to places only root may write: nothing may land there.
install -d -m 0700 "$W/rootonly"
as aiot-garden sh -c "cd '$H' && mv work w-old && mv projects p-old && ln -s '$W/rootonly' work && ln -s '$W/rootonly' projects"
run "$R" tab garden --yes && [ ! -L "$H/work" ] && [ "$(cat "$H/work/c1/note.txt")" = 'note of garden' ] && [ -z "$(ls -A "$W/rootonly")" ] && ok "links in place of folders are moved aside, not followed" || bad "links"

echo "the site"
site_asides() { find "$AIWS_VAR/site" -maxdepth 1 -name 'before-restore-*'; }
site_sql "UPDATE account SET name = 'changed'; INSERT INTO sessions VALUES ('newer')"
run "$R" site --yes && ok "restored" || bad "not restored"
[ "$(site_sql 'SELECT name FROM account')" = owner ] && [ "$(site_sql 'PRAGMA user_version')" = 5 ] && ok "the account and the database's version number are back" || bad "account or version"
[ "$(site_sql 'SELECT count(*) FROM sessions')" = 0 ] && ok "old sessions are not brought back" || bad "sessions came back"
[ "$(stat -c %U "$AIWS_VAR/site/site.sqlite")" = aiot-www ] && [ -e "$W/up-php8.4-fpm" ] && ok "it belongs to the site's user, and PHP runs" || bad "owner or PHP"
site_sql "UPDATE account SET name = 'changed'"; mv "$(site_asides)" "$W/site-away"; sleep 1
echo 'start php8.4-fpm' > "$W/fail-on"
run "$R" site --yes && bad "said it worked" || ok "PHP does not start: refused"
[ "$(site_sql 'SELECT name FROM account')" = changed ] && [ -e "$W/up-php8.4-fpm" ] && [ -z "$(site_asides)" ] && ok "...the old accounts are back" || bad "not as before: $(ls "$AIWS_VAR/site")"
summary "restore tests"
