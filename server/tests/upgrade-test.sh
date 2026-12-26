#!/usr/bin/env bash
# aiws-upgrade: a good upgrade, upgrades that fail at every stage and come back whole (code, units, nginx and PHP files,
# databases), and rollback. The versions are small stand-ins with their own install.sh; a throwaway install.
# Usage (root, from a checkout): bash server/tests/upgrade-test.sh [server-dir]
. "$(dirname "$0")/ops-lib.sh"
U="$SRV/bin/aiws-upgrade"
export AIWS_SYSTEMD=$W/systemd AIWS_NGINX=$W/nginx AIWS_PHP_POOL=$W/pool AIWS_SBIN=$W/sbin
install -d -m 0755 "$AIWS_SYSTEMD/multi-user.target.wants" "$AIWS_NGINX/sites-available" "$AIWS_NGINX/sites-enabled" "$AIWS_NGINX/conf.d" "$AIWS_PHP_POOL" "$AIWS_SBIN" "$AIWS_SYSTEMD/aiws@garden.service.d"
version() { # folder version schema: a stand-in for a release
  install -d -m 0755 "$1/server/bin" "$1/runner/src" "$1/site/public"
  echo "{\"version\":\"$2\"}" > "$1/runner/package.json"; echo "$3" > "$1/runner/schema"; echo "<?php // $2" > "$1/site/public/index.php"
  cat > "$1/runner/src/main.ts" <<'TS'
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
const here = new URL('..', import.meta.url).pathname, E = process.env;
const version = JSON.parse(fs.readFileSync(here + 'package.json', 'utf8')).version, schema = Number(fs.readFileSync(here + 'schema', 'utf8'));
if (fs.existsSync(here + 'broken')) process.exit(1);
const db = new DatabaseSync(E.AIWS_HOME + '/data/aiws.db');
db.prepare('PRAGMA journal_mode = WAL').get();
db.prepare('CREATE TABLE IF NOT EXISTS schema_version(version INTEGER)').run();
const old = Number((db.prepare('SELECT version FROM schema_version').get() as any)?.version ?? 0);
if (old > schema) process.exit(1);
db.prepare('DELETE FROM schema_version').run(); db.prepare('INSERT INTO schema_version VALUES (?)').run(schema);
db.prepare('CREATE TABLE IF NOT EXISTS messages(x)').run();
try { fs.unlinkSync(E.AIWS_SOCKET!); } catch { /* none */ }
http.createServer((q, r) => {
  if (q.url === '/activity') r.end('{"conversations":[]}');
  else if (q.url === '/about' && schema > 14) r.end(JSON.stringify({ version, schema, started: 1 }));
  else { r.statusCode = 404; r.end('{}'); }
}).listen(E.AIWS_SOCKET);
TS
  cat > "$1/server/install.sh" <<'SH'
#!/bin/bash
set -euo pipefail
new=$(cd "$(dirname "$0")/.." && pwd); [ $# = 0 ]; umask > "$OPS_W/umask"
for d in runner site server; do rm -rf --one-file-system "${AIWS_OPT:?}/$d"; cp -r "$new/$d" "$AIWS_OPT/$d"; done
v=$(cat "$new/runner/package.json")
echo "unit $v" > "$AIWS_SYSTEMD/aiws@.service"; echo "nginx $v" > "$AIWS_NGINX/sites-available/aiws"; echo "main $v" > "$AIWS_NGINX/nginx.conf"; echo "pool $v" > "$AIWS_PHP_POOL/aiws.conf"
if [ -e "$new/new-unit" ]; then
  echo x > "$AIWS_SYSTEMD/aiws-ops.socket"; ln -sfn ../aiws-ops.socket "$AIWS_SYSTEMD/multi-user.target.wants/aiws-ops.socket"; $AIWS_SYSTEMCTL enable aiws-ops.socket
  ln -sfn "$AIWS_OPT/server/bin/new-command" "$AIWS_SBIN/aiws-new"
fi
if [ -e "$new/fail" ]; then echo "stand-in: this install fails"; false; fi
$AIWS_SYSTEMCTL start php8.4-fpm.service aiws@garden aiws@work2
[ ! -e "$new/site-broken" ] || touch "$OPS_W/site-broken"
SH
}
version "$W/v170" 1.7.0 14; version "$W/v180" 1.8.0 15; touch "$W/v180/new-unit"; echo 'echo new' > "$W/v180/server/bin/new-command"
version "$W/v160" 1.6.0 14
printf 'dropin\n' > "$AIWS_SYSTEMD/aiws@garden.service.d/x.conf"; echo certificate > "$AIWS_NGINX/conf.d/aiws-tls.conf"; ln -s ../sites-available/aiws "$AIWS_NGINX/sites-enabled/aiws"
echo t > "$AIWS_SYSTEMD/aiws-tabs.socket"; touch "$W/up-aiws-tabs.socket" "$W/up-aiws-firewall" "$W/up-nginx"
ln -s ../aiws@.service "$AIWS_SYSTEMD/multi-user.target.wants/aiws@garden.service"
(umask 022; bash "$W/v170/server/install.sh") && answers garden && answers work2 || { echo "test setup: 1.7.0 does not run"; exit 1; }
for t in "${TABS[@]}"; do db "$t" "INSERT INTO messages VALUES ('before')"; done
picture() { # everything an upgrade may change, as one text
  (cd "$AIWS_OPT" && find . -type f -print0 | sort -z | xargs -0 sha256sum; cd "$W" && find systemd nginx pool sbin \( -type f -o -type l \) -printf '%p %m %l\n' | sort; find systemd nginx pool -type f -print0 | sort -z | xargs -0 sha256sum
    ls "$W" | grep '^up-'; for t in "${TABS[@]}"; do db "$t" 'SELECT * FROM schema_version; SELECT * FROM messages'; done; site_sql 'SELECT * FROM account; SELECT * FROM sessions')
}
whole() { picture > "$W/now"; diff "$W/before" "$W/now" > "$W/diff" && answers garden && answers work2 || { cat "$W/diff"; return 1; }; }
copies() { find "$AIWS_VAR/upgrades" -mindepth 1 -maxdepth 1 | wc -l; }
picture > "$W/before"

echo "refused, with nothing changed"
run "$U" "$W/v160" && bad "went back to an older version" || { grep -q older "$LOG" && ok "an older version" || bad "another reason"; }
refuse "a folder that is not AI DevHub" "$U" "$W/nginx"
node -e 'require("http").createServer((q,r)=>r.end(JSON.stringify({conversations:[{id:"c"}]}))).listen(process.argv[1])' "$W/busy.sock" & bp=$!
sleep 0.5; mv "$AIWS_RUN/work2/http.sock" "$W/real.sock"; ln -s "$W/busy.sock" "$AIWS_RUN/work2/http.sock"
run "$U" "$W/v180" && bad "upgraded a busy tab" || { grep -q 'something is running' "$LOG" && ok "a busy tab" || bad "another reason"; }
AIWS_UPGRADE_WAIT=1 AIWS_UPGRADE_POLL=1 run "$U" --wait "$W/v180" && bad "upgraded a tab that stayed busy" || { grep -q 'never idle' "$LOG" && ok "waiting for a tab that stays busy ends" || bad "another reason"; }
mv -f "$W/real.sock" "$AIWS_RUN/work2/http.sock"; kill "$bp" 2>/dev/null; wait "$bp" 2>/dev/null
AIWS_BACKUP_MIN_FREE_GB=100000 run "$U" "$W/v180" && bad "upgraded without a backup" || { grep -q 'backup did not succeed' "$LOG" && ok "when the backup fails" || bad "another reason"; }
whole && ok "after these all is as it was" || bad "changed"

echo "upgrades that fail"
failed() { # name
  [ "$(st upgrade '[.version, .from, .to, .ok] | map(tostring) | join(" ")')" = "1 1.7.0 1.8.0 false" ] && whole && ok "$1: undone, and all is as it was" || bad "$1: not whole; $(st upgrade .message)"
}
touch "$W/v180/fail"; run "$U" "$W/v180" && bad "said it worked"; failed "install.sh stops halfway, with the code and units replaced"; mv "$W/v180/fail" "$W/x1"
touch "$W/v180/runner/broken"; AIWS_WAIT=2 run "$U" "$W/v180" && bad "said it worked"; failed "the new runner does not start"; mv "$W/v180/runner/broken" "$W/x2"
touch "$W/v180/site-broken"; (while [ ! -e "$W/site-broken" ]; do sleep 0.1; done; while ! grep -q 'putting version' "$LOG"; do sleep 0.1; done; mv "$W/site-broken" "$W/x3") & w=$!
run "$U" "$W/v180" && bad "said it worked"; wait "$w"; failed "the site does not answer, with every database already changed"; mv "$W/v180/site-broken" "$W/x4"
echo 'stop aiws@work2' > "$W/fail-on"; run "$U" "$W/v180" && bad "said it worked"; failed "a runner that cannot be stopped"
sed -i '2a sleep 5' "$W/v180/server/install.sh"
"$U" "$W/v180" >"$LOG" 2>&1 & p=$!
for _ in $(seq 100); do grep -q 'installing version' "$LOG" && break; sleep 0.1; done
kill -TERM "$p"; wait "$p"; failed "stopped from outside"
sed -i '3d' "$W/v180/server/install.sh"
[ "$(copies)" = 1 ] && ok "failed attempts do not pile up" || bad "$(copies) copies"
# Undoing itself fails: said plainly, never called undone.
touch "$W/v180/fail"; (while ! grep -q 'installing version' "$LOG" 2>/dev/null; do sleep 0.05; done; echo 'reload-or-restart nginx' > "$W/fail-on") & w=$!
: > "$LOG"; run "$U" "$W/v180"; wait "$w"; grep -q 'NOT everything could be put back' "$LOG" && st upgrade .message | grep -q 'could not be put back whole' && ok "when the undoing fails too, it says so and names the copy" || bad "not said"
mv "$W/v180/fail" "$W/x5"

echo "an upgrade that works"
whole || bad "not as it was"
cd "$W/v180"; run "$U" . && ok "1.7.0 to 1.8.0, given as \".\"" || bad "not upgraded"; cd /
[ "$(jq -r .version "$AIWS_OPT/runner/package.json")" = 1.8.0 ] && [ "$(db garden 'SELECT version FROM schema_version')" = 15 ] && answers garden && answers work2 && ok "the runners answer with the new version" || bad "version"
[ "$(st upgrade '[.from, .to, .ok] | map(tostring) | join(" ")')" = "1.7.0 1.8.0 true" ] && ok "the status says so" || bad "status"
[ "$(cat "$W/umask")" = 0022 ] && ok "install.sh runs with an ordinary umask" || bad "umask $(cat "$W/umask")"
[ "$(stat -c %a "$AIWS_VAR/upgrades")" = 700 ] && ok "the copies are root's alone" || bad "mode"

echo "rollback"
db garden "INSERT INTO messages VALUES ('after')"
refuse "without a yes nothing happens" bash -c "echo no | '$U' rollback"
[ "$(jq -r .version "$AIWS_OPT/runner/package.json")" = 1.8.0 ] || bad "changed without a yes"
bash -c "echo yes | '$U' rollback" >"$LOG" 2>&1 && whole && ok "1.7.0 is back, with its databases, and the new unit and command are gone" || bad "not whole"
grep -q LOST "$LOG" && ok "it said what is lost" || bad "not said"
kept=$(find "$AIWS_VAR/upgrades" -name tab-garden.tar -path '*replaced*'); mkdir "$W/kept"; tar -xf "$kept" -C "$W/kept" && [ "$(sqlite3 "$W/kept/data/aiws.db" "SELECT count(*) FROM messages WHERE x = 'after'")" = 1 ] && ok "the databases from before the rollback are kept" || bad "not kept"
bash -c "echo yes | '$U' rollback" >"$LOG" 2>&1 && bad "the same copy was put back twice" || ok "a copy is put back only once"
summary "upgrade tests"
