#!/usr/bin/env bash
# The backup holds the projects (without caches), the site's accounts and the settings; every part is read back, one
# bad tab spares the others, a bad day never takes a good one's place, and a tab unpacked by hand by the steps in
# server/README.md has its databases, conversation folders and projects back. A throwaway install; never the real one.
# Usage (root, from a checkout): bash server/tests/backup-test.sh [server-dir]
. "$(dirname "$0")/ops-lib.sh"
B="$SRV/bin/aiws-backup"; u=aiot-garden; h=$AIWS_HOME_ROOT/$u; dest=$AIWS_BACKUP_DIR
backup() { AIWS_BACKUP_DAY=$1 run "$B"; }   # day
part() { jq -r --arg t "$2" --arg f "$3" ".parts[] | select(.tab == \$t and .file == \$f) | $4" "$dest/$1/manifest.json"; }   # day tab file filter
as $u mkdir -p "$h/projects/Garden/src" "$h/projects/Garden/node_modules/x" "$h/projects/Garden/.cache" "$h/.claude" "$h/projects/Tagged/src" "$h/data/trash/t1/data" "$h/data/trash/t1/app" "$h/data/mcp"
# A project that carries a CACHEDIR.TAG (a clone, or a turn, put it there) must still be backed up.
as $u sh -c "printf 'Signature: 8a477f597d28d172789f06886806bc55\n' > '$h/projects/Tagged/CACHEDIR.TAG'; echo keep > '$h/projects/Tagged/src/keep.txt'"
for t in "${TABS[@]}"; do as "aiot-$t" sqlite3 "$AIWS_HOME_ROOT/aiot-$t/data/aiws.db" "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('kept'); CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES (14);" >/dev/null; done
as $u sh -c "cd '$h'; echo hello > work/c1/note.txt; echo plan > projects/Garden/src/plan.md; echo big > projects/Garden/node_modules/x/i.js; echo c > projects/Garden/.cache/c; echo s3cret-login > .claude/.credentials.json
  echo gh-s3cret > data/github.json; echo gh-s3cret > data/github.json.1.tmp; echo own > data/trash/t1/data/github.json; echo '{}' > data/mcp/x.json; echo 'not a database of ours' > data/trash/t1/app/app.db"
echo 'offsite-s3cret' > "$W/x"; install -d -m 0700 "$AIWS_ETC/offsite"; cp "$W/x" "$AIWS_ETC/offsite/name-key"
# A removed tab: its user is gone, its folder is kept for root alone.
gone=clients-$(date -u +%Y%m%dT%H%M%SZ); r=$AIWS_VAR/removed/$gone
install -d -o 54321 -g 54321 -m 0700 "$r" "$r/data" "$r/projects"
setpriv --reuid 54321 --regid 54321 --clear-groups sqlite3 "$W/verify/g.db" "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('gone')" >/dev/null; mv "$W/verify/g.db" "$r/data/aiws.db"
mkdir -p "$dest/.partial-2026-01-01" "$dest/.old-2025-12-30/garden"; echo half > "$dest/.partial-2026-01-01/x"

echo "what is in it"
backup 2026-01-10 && ok "the backup ran" || bad "the backup ran"
d=$dest/2026-01-10; b=$d/garden
[ ! -e "$dest/.partial-2026-01-01" ] && [ -d "$dest/2025-12-30/garden" ] && ok "what a cut-off run left is tidied: the half day goes, a day that was being replaced comes back" || bad "left: $(ls -A "$dest")"
[ -f "$b/projects.tar.gz" ] && ok "projects are in the backup" || bad "no projects in the backup"
tar -tzf "$b/projects.tar.gz" 2>/dev/null | grep -q 'node_modules\|\.cache/' && bad "caches were backed up" || ok "...without node_modules and .cache"
tar -tzf "$b/projects.tar.gz" 2>/dev/null | grep -q 'projects/Tagged/src/keep.txt' && ok "a project with a CACHEDIR.TAG is still backed up" || bad "the tagged project was left out"
log=$d/excluded.log
grep -q "projects/Garden/node_modules" "$log" 2>/dev/null && grep -q "projects/Garden/.cache" "$log" && ok "what was left out is listed in excluded.log" || bad "no list of what was left out"
[ -z "$(find "$dest" -type f -perm /077)" ] && [ "$(stat -c %a "$dest")" = 700 ] && ok "all of it is readable by root only" || bad "modes: $(find "$dest" -type f -perm /077)"
for f in $(find "$dest" -name '*.gz'); do gzip -dc "$f"; done > "$W/all"; grep -aq s3cret "$W/all" "$log" "$d/manifest.json" && bad "a login, a token or the off-site key was copied" || ok "AI logins, the GitHub token and the off-site keys are never copied"
others=$(tar -tzf "$b/data-other.tar.gz" 2>/dev/null)
grep -q '^data/trash/t1/data/github\.json$' <<<"$others" && grep -q '^data/mcp/x\.json$' <<<"$others" && grep -q '^data/trash/t1/app/app\.db$' <<<"$others" && ok "...and nothing else of data/ is left out, not even a trashed project's own files of such names" || bad "too much of data/ was left out"
grep -q '^data/aiws\.db' <<<"$others" && bad "the raw database is in the archive too" || ok "a database is a dump, not a raw file"
gzip -dc "$d/_removed/$gone/data/aiws.db.sql.gz" 2>/dev/null | grep -q gone && ok "a removed tab's database is dumped although its user is gone" || bad "the removed tab"
gzip -dc "$d/_system/site.sql.gz" | tail -1 | grep -qx 'PRAGMA user_version = 5;' && gzip -dc "$d/_system/site.sql.gz" | grep -q owner && ok "the site's accounts are in it, with the database's version number" || bad "the site"
tar -tzf "$d/_system/etc-aiws.tar.gz" | grep -qx './tabs.json' && ok "the settings are in it" || bad "/etc/aiws"
[ "$(jq -r '[.version, .day, .ok] | join(" ")' "$d/manifest.json")" = "1 2026-01-10 true" ] && [ "$(part 2026-01-10 garden data/aiws.db.sql.gz .schema)" = 14 ] && [ "$(part 2026-01-10 garden work.tar.gz .sha256)" = "$(sha256sum < "$b/work.tar.gz" | cut -d' ' -f1)" ] && ok "the day's list has checksums and the database's schema" || bad "manifest"
[ "$(st backup '[.version, .running, .last.ok, .last.verified, .last.day, .lastGood.day, .days, (.last.tabs | map(.id) | join("+"))] | map(tostring) | join(" ")')" = "1 false true true 2026-01-10 2026-01-10 2 garden+work2" ] && [ "$(stat -c %a "$AIWS_VAR/backup-status.json")" = 644 ] && ok "the status says so, for everyone to read" || bad "status: $(cat "$AIWS_VAR/backup-status.json")"
[ -z "$(ls -A "$AIWS_VERIFY_TMP")" ] && ok "the check leaves nothing behind" || bad "left: $(ls "$AIWS_VERIFY_TMP")"

echo "unpacked by hand, exactly as server/README.md says (runner stopped; here there is none)"
mv "$h/data" "$h/data.old"; mv "$h/work" "$h/work.old"; mv "$h/projects" "$h/projects.old"
as $u mkdir -p "$h/data"
for f in "$b"/data/*.sql.gz; do n=$(basename "$f" .sql.gz); zcat "$f" | as $u sqlite3 "$h/data/$n"; done
for t in data-other work projects; do as $u tar -xzf - -C "$h" < "$b/$t.tar.gz"; done
[ "$(db garden 'SELECT x FROM t')" = kept ] && ok "the database" || bad "database not restored"
[ "$(cat "$h/work/c1/note.txt" 2>/dev/null)" = hello ] && ok "a conversation's folder" || bad "work not restored"
[ "$(cat "$h/projects/Garden/src/plan.md" 2>/dev/null)" = plan ] && [ "$(stat -c %U "$h/projects/Garden/src/plan.md")" = $u ] && ok "a project's files, owned by the tab's user" || bad "project not restored"

echo "the next days"
as $u sh -c "echo more >> '$h/work/c1/note.txt'"
backup 2026-01-11
ino() { stat -c %i "$dest/$1/$2"; }
[ "$(ino 2026-01-10 work2/projects.tar.gz)" = "$(ino 2026-01-11 work2/projects.tar.gz)" ] && [ "$(ino 2026-01-10 work2/data/aiws.db.sql.gz)" = "$(ino 2026-01-11 work2/data/aiws.db.sql.gz)" ] && ok "an unchanged part takes no room: a hard link to the day before" || bad "stored twice"
[ "$(ino 2026-01-10 garden/work.tar.gz)" != "$(ino 2026-01-11 garden/work.tar.gz)" ] && ok "a changed one is a new file" || bad "a changed part was linked"
printf X | dd of="$dest/2026-01-11/work2/projects.tar.gz" bs=1 seek=50 conv=notrunc 2>/dev/null   # (both days share it)
backup 2026-01-12
[ "$(part 2026-01-12 work2 projects.tar.gz .sha256)" = "$(sha256sum < "$dest/2026-01-12/work2/projects.tar.gz" | cut -d' ' -f1)" ] && [ "$(ino 2026-01-12 work2/projects.tar.gz)" != "$(ino 2026-01-11 work2/projects.tar.gz)" ] && ok "a copy that rotted on the disk is not taken over" || bad "the rotten copy was linked"

echo "when something fails"
mkdir "$W/bin"; stub() { cat > "$W/bin/$1"; chmod 755 "$W/bin/$1"; }   # programs put before the real ones, for the backup itself only
with() { (PATH="$W/bin:$PATH"; backup "$1"); }
first=$(sha256sum < "$dest/2026-01-12/manifest.json")
cp -a "$h/data/aiws.db" "$W/good.db"; as $u sh -c "echo broken > '$h/data/aiws.db'"
backup 2026-01-12 && bad "a broken database went unnoticed" || ok "a broken database: the backup says it failed"
[ "$(sha256sum < "$dest/2026-01-12/manifest.json")" = "$first" ] && ok "...and the good backup of that day stays" || bad "a good day was replaced by a bad one"
backup 2026-01-13
[ "$(st backup '[.last.ok, (.last.tabs[] | .ok)] | map(tostring) | join(" ")')" = "false false true" ] && [ "$(st backup .lastGood.day)" = 2026-01-12 ] && [ -n "$(st backup '.last.tabs[0].message')" ] && ok "the status names the tab, and the last good day" || bad "status: $(cat "$AIWS_VAR/backup-status.json")"
[ "$(part 2026-01-13 work2 data/aiws.db.sql.gz '.sha256 != null and .error == null')" = true ] && [ -f "$dest/2026-01-13/garden/projects.tar.gz" ] && [ ! -e "$dest/2026-01-13/garden/data/aiws.db.sql.gz" ] && ok "the other tab, and the rest of this one, are copied all the same" || bad "a bad tab stopped the others"
grep -q 'aiws.db\|projects/\|note.txt' "$AIWS_VAR/backup-status.json" && bad "the status names files" || ok "the status names no files"
AIWS_BACKUP_KEEP=1 backup 2026-01-14
[ "$(cd "$dest" && ls -d 20*)" = "$(printf '2026-01-12\n2026-01-14')" ] && ok "pruning keeps the newest good day, however few are kept" || bad "kept: $(cd "$dest" && ls -d 20* | xargs)"
cp -a "$W/good.db" "$h/data/aiws.db"
stub tar <<'X'
#!/bin/sh
case "$*" in *aiot-garden*projects) /usr/bin/tar "$@"; exit $(cat "$OPS_W/tar-rc") ;; esac
exec /usr/bin/tar "$@"
X
echo 1 > "$W/tar-rc"; with 2026-01-15 && [ "$(part 2026-01-15 garden projects.tar.gz .warning)" = "changed while copied" ] && ok "a file that changed while it was copied is a note, not a failure" || bad "tar exit 1"
echo 2 > "$W/tar-rc"; with 2026-01-16 && bad "a file that could not be read went unnoticed" || { [ "$(part 2026-01-16 garden projects.tar.gz '.error != null and .sha256 != null')" = true ] && ok "a file that could not be read is a failure, and the rest is kept" || bad "tar exit 2"; }
mv "$W/bin/tar" "$W/tar.off"
stub tee <<'X'
#!/bin/sh
/usr/bin/tee "$@"; rc=$?
case "$1" in */garden/work.tar.gz) printf X | dd of="$1" bs=1 seek=40 conv=notrunc 2>/dev/null ;; */work2/work.tar.gz) truncate -s -5 "$1" ;; esac
exit $rc
X
with 2026-01-17 && bad "damage on the disk went unnoticed" || ok "one changed byte, and a file cut short, on the way to the disk are found"
[ "$(st backup '[.last.verified, (.last.tabs[] | .ok)] | map(tostring) | join(" ")')" = "false false false" ] && [ ! -e "$dest/2026-01-17/garden/work.tar.gz" ] && ok "...and such a copy is not kept" || bad "kept"
mv "$W/bin/tee" "$W/tee.off"
stub tar <<'X'
#!/bin/sh
case "$*" in *aiot-garden*projects) touch "$OPS_W/slow"; sleep 4 ;; esac
exec /usr/bin/tar "$@"
X
(PATH="$W/bin:$PATH"; AIWS_BACKUP_DAY=2026-01-18 exec "$B") >"$LOG" 2>&1 & p=$!
for _ in $(seq 60); do [ -e "$W/slow" ] && break; sleep 0.1; done
[ "$(st backup .running)" = true ] && ok "the status says that it runs" || bad "running"
"$B" >/dev/null 2>&1 && bad "two ran together" || ok "a second one does not start beside it"
kill -TERM "$p"; wait "$p"
[ ! -e "$dest/2026-01-18" ] && [ -z "$(ls -d "$dest"/.partial-* 2>/dev/null)" ] && [ "$(st backup '[.running, .last.ok] | map(tostring) | join(" ")')" = "false false" ] && ok "one that is stopped leaves no half day, and says so" || bad "stopped: $(ls -A "$dest")"
mv "$W/bin/tar" "$W/tar2.off"
# Little space: nothing is written.
AIWS_BACKUP_MIN_FREE_GB=100000 backup 2026-01-19 && bad "ran without enough space" || ok "refuses to run when too little space would be left"
[ ! -e "$dest/2026-01-19" ] && st backup .last.message | grep -q 'GB is free' && [ "$(st backup .lastGood.day)" = 2026-01-15 ] && ok "...and says why" || bad "status: $(cat "$AIWS_VAR/backup-status.json")"
userdel aiot-work2; backup 2026-01-20 && bad "a tab without its user went unnoticed" || { [ "$(st backup '[.last.tabs[] | .ok] | map(tostring) | join(" ")')" = "true false" ] && ok "a tab whose user is missing is named; the other is copied" || bad "missing user"; }
summary "backup tests"
