#!/usr/bin/env bash
# aiws-offsite and aiws-offsite-receive: set up on a terminal, sent over a real SSH connection to this same machine (an sshd
# of the test's own, on loopback), fetched and restored. The recovery key must not be found anywhere on the server.
# Usage (root, from a checkout): bash server/tests/offsite-test.sh [server-dir]
. "$(dirname "$0")/ops-lib.sh"
O="$SRV/bin/aiws-offsite"; PORT=22931; far=$W/far; copies=$far/copies; day=2026-01-10
stop_all() { [ -z "${sshd:-}" ] || kill "$sshd" 2>/dev/null; cleanup; userdel aiot-far 2>/dev/null; }
trap stop_all EXIT
command -v age >/dev/null || { echo "age is missing (install.sh installs it)"; exit 1; }
for t in "${TABS[@]}"; do db "$t" "CREATE TABLE t(x); INSERT INTO t VALUES ('kept of $t')"; done
useradd --system --user-group --no-create-home --home-dir "$far" --shell /bin/sh aiot-far 2>/dev/null
usermod -p '*' aiot-far   # no password, but not locked: sshd refuses a locked account
install -d -o aiot-far -g aiot-far -m 0755 "$far"
install -m 0755 "$SRV/bin/aiws-offsite-receive" "$W/receive"
ssh-keygen -q -t ed25519 -N '' -f "$W/hostkey"; touch "$W/keys"; chmod 644 "$W/keys"
printf 'Port %s\nListenAddress 127.0.0.1\nHostKey %s/hostkey\nPidFile none\nAuthorizedKeysFile %s/keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\n' "$PORT" "$W" "$W" > "$W/sshd.conf"
mkdir -p /run/sshd; /usr/sbin/sshd -D -e -f "$W/sshd.conf" 2>"$W/sshd.log" & sshd=$!

echo "setup"
run "$O" run && [ ! -e "$AIWS_VAR/offsite-status.json" ] && ok "without a setup, run does nothing" || bad "run without a setup"
"$O" setup --to aiot-far@127.0.0.1 --port $PORT </dev/null >"$LOG" 2>&1 && bad "ran without a terminal" || ok "setup needs a terminal"
# The person at the terminal: compares the host key, puts the line where it belongs, keeps the key, types its end.
cat > "$W/person.py" <<'PY'
import os, pty, re, sys, select, time
work, wrong, args = sys.argv[1], sys.argv[2] == 'wrong', sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(args[0], args)
seen = ''; done = 0; end = time.time() + 20
def wait(text):
    global seen, done
    while text not in seen[done:]:
        if time.time() > end or not select.select([fd], [], [], 20)[0]: sys.exit('timeout waiting for ' + text + '\n' + re.sub(r'AGE-SECRET-KEY-\S+', 'KEY', seen))
        try: seen += os.read(fd, 4096).decode()
        except OSError: sys.exit('it ended before ' + text + '\n' + re.sub(r'AGE-SECRET-KEY-\S+', 'KEY', seen))
    done = seen.index(text, done) + len(text)
def say(t): os.write(fd, (t + '\n').encode())
wait('Is it the same?'); wait('go on: '); say('yes')
wait('type q to stop): '); say('')
wait('It does not work yet'); wait('type q to stop): ')
line = re.search(r'^(restrict,command=.*?)\r?$', seen, re.M).group(1)
line = line.replace('/usr/local/bin/aiws-offsite-receive /srv/aidevhub-copies', work + '/receive ' + work + '/far/copies')
open(work + '/keys', 'w').write(line + '\n'); say('')
wait('It answers.')
wait('from where you kept it: ')
key = re.search(r'AGE-SECRET-KEY-1[0-9A-Z]{58}', seen).group(0)
say('AAAAAA'); wait('from where you kept it: ')
if wrong:
    say('AAAAAA'); wait('from where you kept it: '); say('AAAAAA')
else:
    say(key[-6:])
try:
    while True:
        b = os.read(fd, 4096)
        if not b: break
        seen += b.decode()
except OSError: pass
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
os.write(1, key.encode())       # to the test's own memory
sys.exit(code)
PY
chmod 600 "$W/person.py"; : > "$W/keys"
python3 "$W/person.py" "$W" wrong "$O" setup --to aiot-far@127.0.0.1 --port $PORT >/dev/null 2>"$LOG" && bad "went on although the key was not kept" || { [ ! -e "$AIWS_ETC/offsite" ] && [ ! -e "$AIWS_ETC/.offsite.new" ] && ok "a recovery key that was not kept: nothing is set up" || bad "half a setup"; }
: > "$W/keys"
key=$(python3 "$W/person.py" "$W" right "$O" setup --to aiot-far@127.0.0.1 --port $PORT 2>"$LOG") && [[ $key == AGE-SECRET-KEY-1* ]] && ok "set up: host key shown and pinned, the line for the other machine works, the recovery key confirmed" || bad "setup"
[ "$(stat -c %a "$AIWS_ETC/offsite")" = 700 ] && [ -z "$(find "$AIWS_ETC/offsite" -type f -perm /077 ! -name '*.pub')" ] && ok "the settings are root's alone" || bad "modes: $(ls -l "$AIWS_ETC/offsite")"
nokey() { ! grep -rqaF -f <(printf '%s\n' "$key") "$W" 2>/dev/null; }
nokey && ok "the recovery key is in no file" || bad "the recovery key was written down"

echo "run"
AIWS_BACKUP_DAY=$day run "$SRV/bin/aiws-backup" || bad "no backup"
run "$O" run && ok "the day is sent" || bad "not sent"
n=$(find "$copies" -name 'o-*' | wc -l); parts=$(jq '[.parts[].sha256] | unique | length' "$AIWS_BACKUP_DIR/$day/manifest.json")
[ "$n" = "$parts" ] && [ "$(find "$copies" -name 's-*' | wc -l)" = 1 ] && [ -z "$(find "$copies" -name '.part*')" ] && ok "one object for each part, and the day's list" || bad "objects: $(ls -A "$copies")"
find "$copies" -printf '%f\n' > "$W/names"; cat "$copies"/* > "$W/blob"
grep -qa 'garden\|kept of\|owner' "$W/names" "$W/blob" && bad "something is readable there" || ok "nothing is readable there, names included"
[ "$(st offsite '[.version, .configured, .to, .last.day, .last.ok, .lastGood.day, .running] | map(tostring) | join(" ")')" = "1 true 127.0.0.1 $day true $day false" ] && [ "$(stat -c %a "$AIWS_VAR/offsite-status.json")" = 644 ] && ok "the status says so" || bad "status: $(cat "$AIWS_VAR/offsite-status.json")"
as aiot-garden sh -c "echo more >> '$AIWS_HOME_ROOT/aiot-garden/work/c1/note.txt'"
AIWS_BACKUP_DAY=2026-01-11 run "$SRV/bin/aiws-backup"; run "$O" run
[ "$(find "$copies" -name 'o-*' | wc -l)" = $((n + 1)) ] && [ "$(st offsite .last.sentBytes)" = "$(stat -c %s "$AIWS_BACKUP_DIR/2026-01-11/garden/work.tar.gz")" ] && ok "the next day sends only what changed" || bad "sent too much: $(st offsite .last.sentBytes)"
[ ! -e "$AIWS_BACKUP_DIR/.sending" ] && ok "nothing is left beside the backups" || bad "left .sending"
run "$O" status && grep -q '2 day(s)' "$LOG" && ok "status asks the other machine" || bad "status"

echo "the other machine"
recv() { SSH_ORIGINAL_COMMAND="$1" setpriv --reuid aiot-far --regid aiot-far --clear-groups "$W/receive" "$copies"; }
one=$(basename "$(find "$copies" -name 's-*' | sort | head -1)"); sum=$(sha256sum < "$copies/$one" | cut -d" " -f1)
echo evil | recv "put $one" 2>/dev/null; echo evil | recv "keep $one $(echo evil | sha256sum | cut -d' ' -f1)" 2>/dev/null
[ "$(sha256sum < "$copies/$one" | cut -d" " -f1)" = "$sum" ] && ok "a copy is never overwritten" || bad "overwritten"
for c in "rm $one" "delete $one" "get ../keys" "put ../x" "put .x" "put a/b" "put x;id" "get" "list x" "sh -c id" "" "put $(printf 'a%.0s' $(seq 102))"; do echo x | recv "$c" >/dev/null 2>&1 && bad "took: $c"; done
[ -e "$copies/$one" ] && [ ! -e "$far/x" ] && ok "no delete, no other folder, no other command" || bad "receiver"
echo half | recv "put o-cut.age"; recv "keep o-cut.age $sum" 2>/dev/null && bad "kept a cut-off upload" || { [ ! -e "$copies/o-cut.age" ] && [ ! -e "$copies/.part.o-cut.age" ] && ok "a cut-off upload never gets its name" || bad "left"; }
ssh -F /dev/null -i "$AIWS_ETC/offsite/id_ed25519" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p $PORT aiot-far@127.0.0.1 id >"$LOG" 2>&1; grep -q uid= "$LOG" && bad "the key gives a shell" || ok "the server's key gives no shell there"
used=$(basename "$(find "$copies" -name 'o-*' | head -1)")
for f in "$copies"/*; do touch -d '40 days ago' "$f"; done
recv done; [ -e "$copies/$one" ] && ok "old copies stay while there is no newer one" || bad "the last copies were deleted"
new=$(basename "$(find "$copies" -name 's-*' | sort | tail -1)"); touch "$copies/$new"; [ "$(echo "$used" | recv have)" = "$used" ] || bad "have"
recv done; [ ! -e "$copies/$one" ] && [ -e "$copies/$new" ] && [ -e "$copies/$used" ] && [ "$(find "$copies" -type f | wc -l)" = 2 ] && ok "after 30 days what is not in use goes; what is in use stays" || bad "tidying: $(ls "$copies")"
run "$O" run && ok "what is missing there is sent again" || bad "not sent again"

echo "there and back"
fetch() { printf '%s\n' "$key" | run "$O" fetch --key - "$@"; }
fetch --into "$W/back" 2026-01-11 && ok "a day is fetched over SSH with the key typed in" || bad "not fetched"
diff -r --exclude=manifest.json --exclude=excluded.log "$W/back/2026-01-11" "$AIWS_BACKUP_DIR/2026-01-11" >"$LOG" && ok "...the same as what was sent, byte for byte" || bad "different"
fetch --from "$copies" --into "$W/back2" && run "$SRV/bin/aiws-restore" --dir "$W/back2" test && ok "...and from a folder with the copies; aiws-restore tests it whole" || bad "from a folder"
nokey && ok "the recovery key is still in no file" || bad "the recovery key was written down"
( key=$(age-keygen 2>/dev/null | tail -1); fetch --into "$W/back3" ) && bad "another key opened it" || { [ ! -e "$W/back3/2026-01-11" ] && ok "another key opens nothing" || bad "left something"; }

echo "when something fails"
for f in "$copies"/o-*; do printf X | dd of="$f" bs=1 seek=300 conv=notrunc 2>/dev/null; done
fetch --into "$W/back4" && bad "damaged copies were taken" || { [ -z "$(ls -A "$W/back4" 2>/dev/null)" ] && ok "a damaged copy is refused, and nothing half is left" || bad "left $(ls -A "$W/back4")"; }
kill "$sshd"; wait "$sshd" 2>/dev/null; sshd=
run "$O" run && bad "said it worked" || { [ "$(st offsite '[.last.ok, .running, .lastGood.day] | map(tostring) | join(" ")')" = "false false 2026-01-11" ] && ok "the other machine is away: the status says so and keeps the last good day" || bad "status: $(cat "$AIWS_VAR/offsite-status.json")"; }
ssh-keygen -q -t ed25519 -N '' -f "$W/hostkey2"; sed -i "s|hostkey|hostkey2|" "$W/sshd.conf"; /usr/sbin/sshd -D -e -f "$W/sshd.conf" 2>"$W/sshd.log" & sshd=$!
sleep 0.5; run "$O" run && bad "sent to a machine with another host key" || { grep -qi 'host key' "$LOG" && ok "another machine under the same name gets nothing" || bad "another reason"; }
tar -tzf "$AIWS_BACKUP_DIR/2026-01-11/_system/etc-aiws.tar.gz" | grep -q offsite && bad "the off-site settings are in the backup" || ok "the off-site settings are in no backup"
summary "offsite tests"
