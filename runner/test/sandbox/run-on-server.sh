#!/usr/bin/env bash
# Runs the sandbox and ssh tests on the AI server as throwaway users, then removes everything it made.
#   aiws-sbt1  runs the tests (a category user)      aiws-sbt2  another category's home
#   aiws-sbt3  an ssh target                          aiws-sbt4  an ssh jump server
# Usage (as root, from a copy of runner/):  bash test/sandbox/run-on-server.sh /path/to/runner
set -uo pipefail
SRC=$(readlink -f "${1:-$(dirname "$0")/../..}")
USERS="aiws-sbt1 aiws-sbt2 aiws-sbt3 aiws-sbt4"; CODE=/opt/aiws-sbtest
cleanup() {
  for u in $USERS; do pkill -u "$u" 2>/dev/null; done; sleep 0.5
  for u in $USERS; do userdel -r "$u" 2>/dev/null; done
  rm -rf "$CODE"
  left=""; for u in $USERS; do id "$u" >/dev/null 2>&1 && left="$left $u"; done
  if [ -n "$left" ] || [ -e "$CODE" ]; then echo "cleanup incomplete:$left"; else echo "cleanup: users and $CODE removed"; fi
}
trap cleanup EXIT
for u in $USERS; do id "$u" >/dev/null 2>&1 || useradd -m -s /bin/bash "$u"; chmod 700 "/home/$u"; done
echo "OTHER-CATEGORY-SECRET" > /home/aiws-sbt2/secret.txt; chown aiws-sbt2: /home/aiws-sbt2/secret.txt

# Keys the way the runner keeps them: one per server in ~/data/ssh, 0600, outside the box.
K=/home/aiws-sbt1/data/ssh
runuser -u aiws-sbt1 -- bash -c "mkdir -p -m 700 ~/data $K && ssh-keygen -q -t ed25519 -N '' -C target -f $K/target && ssh-keygen -q -t ed25519 -N '' -C jumpbox -f $K/jumpbox"
for pair in "aiws-sbt3 target" "aiws-sbt4 jumpbox"; do
  set -- $pair
  install -d -o "$1" -g "$1" -m 700 "/home/$1/.ssh"
  install -o "$1" -g "$1" -m 600 "$K/$2.pub" "/home/$1/.ssh/authorized_keys"
done
ssh-keyscan -t ed25519 127.0.0.1 2>/dev/null | grep -v '^#' | awk '{print $2" "$3}' > "$K/hostkey"; chown aiws-sbt1: "$K/hostkey"

rm -rf "$CODE"; mkdir -p "$CODE"; cp -r "$SRC/src" "$SRC/test" "$CODE/"; [ -f "$SRC/package.json" ] && cp "$SRC/package.json" "$CODE/"
chown -R root:root "$CODE"; chmod -R a+rX "$CODE"
runuser -u aiws-sbt1 -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/aiws-sbt1 LANG=C.UTF-8 AIWS_SANDBOX_TEST=1 AIWS_OTHER_HOME=/home/aiws-sbt2 \
  AIWS_SSH_TEST=1 AIWS_SSH_TARGET_USER=aiws-sbt3 AIWS_SSH_JUMP_USER=aiws-sbt4 \
  bash -c "cd ~ && node --test --test-concurrency=1 $CODE/test/sandbox/*.test.ts"
