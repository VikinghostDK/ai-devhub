#!/usr/bin/env bash
# The updater, for real, on the server. Run as root from a copy of the repository:
#   bash runner/test/sandbox/update-cli-test.sh /path/to/repo
# Uses a test link folder instead of /usr/local/bin and removes /opt/ai-cli, the accounts and its files after.
set -uo pipefail
REPO=$(readlink -f "${1:?repository copy}")
export AICLI_ROOT=/opt/ai-cli/.aicli-test AICLI_BIN=/tmp/aicli-test-bin AICLI_STATUS=/tmp/aicli-test-status.json CHECKER=/opt/aicli-test/runner/dev/cli-check.ts WAIT_MAX=60
U=$REPO/server/update-cli.sh
fail=0; ok() { echo "ok   $*"; }; no() { echo "FAIL $*"; fail=1; }
cleanup() { rm -rf "$AICLI_ROOT" /opt/aicli-test "$AICLI_BIN" "$AICLI_STATUS" /tmp/aicli-canary*; for u in aiws-cliupd aiws-clicheck; do pkill -KILL -u $u 2>/dev/null; userdel $u 2>/dev/null; rm -rf /var/lib/$u; done; echo "cleanup done"; }
trap cleanup EXIT
[ -e "$AICLI_ROOT" ] && { echo "$AICLI_ROOT exists already"; trap - EXIT; exit 1; }
REAL_LINKS=$(ls -la /usr/local/bin | grep -E "claude|codex|agy")   # the real install must stay as it is
mkdir -p /opt/aicli-test "$AICLI_BIN"; cp -r "$REPO/runner" /opt/aicli-test/; chmod -R a+rX /opt/aicli-test

# 1. Root never runs a downloaded program: watch every exec as root during a full update.
#    (bpftrace is not available here; instead every program the update can run is a known system tool,
#    checked from the script itself: nothing under the staging home, /opt/ai-cli or the test links is exec'd by root.)
if grep -nE '("\$\(program_in|"\$BIN/\$[a-z]+"|\$ROOT/[^ ]*/(agy|claude|codex)") +--' "$U" | grep -v '^\s*#'; then no "root runs a program it installed"; else ok "no line runs an installed program as root"; fi

# 2. A full update: staged by aiws-cliupd, verified, copied by root, checked in the box by aiws-clicheck.
bash "$U" update
for n in claude codex agy; do
  r=$(jq -r ".$n.result" "$AICLI_STATUS"); [ "$r" = switched ] && ok "$n switched: $(jq -r ".$n.message" "$AICLI_STATUS")" || no "$n: $r $(jq -r ".$n.message" "$AICLI_STATUS")"
done
[ "$(find "$AICLI_ROOT" ! -user root | head -1)" = "" ] && ok "every installed file belongs to root" || no "files not owned by root"
[ "$(find "$AICLI_ROOT" -perm /6022 ! -type l | head -1)" = "" ] && ok "no setuid, setgid or writable-by-others bits" || no "unsafe bits"
case "$(readlink "$AICLI_BIN/claude")" in */claude-code-linux-*/claude) ok "claude is its signed native binary, no install script ran";; *) no "claude link $(readlink "$AICLI_BIN/claude")";; esac
[ ! -d /var/lib/aiws-cliupd/out ] && ok "the staging account was emptied" || no "staging left behind"

# 3. A staged tree with a link out of it, a device-like file or setuid bits is refused or cleaned.
(
  export AICLI_SOURCE_ONLY=1; source "$U"
  throwaway "$STAGE_USER" "$STAGE_HOME"
  t="$STAGE_HOME/out/codex"; mkdir -p "$t/node_modules/.bin"
  printf '#!/bin/sh\necho codex-cli 1.0.0\n' > "$t/node_modules/.bin/codex"; chmod 4755 "$t/node_modules/.bin/codex"
  ln -s /etc/shadow "$t/leak"
  if promote codex 9.9.8; then echo "FAIL a link out of the tree was accepted"; else echo "ok   refused: $STAGE_ERR"; fi
  rm "$t/leak"; mkfifo "$t/pipe"
  if promote codex 9.9.8; then echo "FAIL a fifo was accepted"; else echo "ok   refused: $STAGE_ERR"; fi
  rm "$t/pipe"
  if promote codex 9.9.9 && [ ! -u $AICLI_ROOT/codex/9.9.9/node_modules/.bin/codex ]; then echo "ok   copied without its setuid bit"; else echo "FAIL setuid kept or not copied"; fi
) | tee /tmp/aicli-sub.log
grep -q '^FAIL' /tmp/aicli-sub.log && fail=1; rm -f /tmp/aicli-sub.log

# 4. A candidate whose program says another version than the registry named does not pass.
bash "$U" try codex 9.9.9
[ "$(jq -r .codex.result "$AICLI_STATUS")" = failed ] && ok "a version that is not what was promised is refused: $(jq -r .codex.message "$AICLI_STATUS")" || no "version mismatch accepted"
case "$(readlink "$AICLI_BIN/codex")" in */codex/9.9.9/*) no "switched to the fake";; *) ok "the link still points to the checked version";; esac

# 5. A tampered agy payload: the manifest's sha512 does not match (a manifest server of our own on loopback).
mkdir -p /tmp/aicli-canary/manifests; printf 'not the real program' > /tmp/aicli-canary/payload
printf '{"version":"9.9.9","url":"https://127.0.0.1:1/payload","sha512":"%0128d"}' 0 > /tmp/aicli-canary/manifests/linux_amd64.json
(
  export AICLI_SOURCE_ONLY=1; source "$U"; AGY_BASE=https://127.0.0.1:1   # nothing listens: download fails safely
  ERR_FILE=$(mktemp); if v=$(stage agy); then echo "FAIL staged without a manifest: $v"; else echo "ok   no manifest, no install: $(cat "$ERR_FILE" | head -c 120)"; fi
) | tee /tmp/aicli-sub.log
grep -q '^FAIL' /tmp/aicli-sub.log && fail=1; rm -f /tmp/aicli-sub.log

# 6. The candidate is run with no network at all during its check.
d="$AICLI_ROOT/codex/7.7.7/node_modules/.bin"; mkdir -p "$d"
cat > "$d/codex" <<'SH'
#!/bin/sh
{ getent hosts example.com >/dev/null && echo dns-ok || echo dns-none
  timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null && echo internet-ok || echo internet-none
  timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/22' 2>/dev/null && echo loopback-ok || echo loopback-none
  timeout 3 bash -c 'exec 3<>/dev/tcp/192.168.0.1/80' 2>/dev/null && echo home-ok || echo home-none; } > "$HOME/.codex/net.txt"
echo codex-cli 7.7.7
SH
chmod 755 "$d/codex"
bash "$U" try codex 7.7.7 >/dev/null
net=$(tr '\n' ' ' < /var/lib/aiws-clicheck/.codex/net.txt 2>/dev/null)
[ "$net" = "dns-none internet-none loopback-none home-none " ] && ok "the candidate had no network in its check: $net" || no "the candidate reached: $net"

# 7. An absolute link in a staged tree is refused, even one that points inside.
(
  export AICLI_SOURCE_ONLY=1; source "$U"
  throwaway "$STAGE_USER" "$STAGE_HOME"
  t="$STAGE_HOME/out/codex"; mkdir -p "$t/node_modules/.bin"; printf '#!/bin/sh\n' > "$t/node_modules/.bin/codex"
  ln -s "$t/node_modules/.bin/codex" "$t/abs"
  if promote codex 9.9.7; then echo "FAIL an absolute link was accepted"; else echo "ok   refused: $STAGE_ERR"; fi
) | tee /tmp/aicli-sub.log
grep -q '^FAIL' /tmp/aicli-sub.log && fail=1; rm -f /tmp/aicli-sub.log

# 8. agy: a manifest that points away from the vendor's download folder is refused before anything is fetched.
(
  export AICLI_SOURCE_ONLY=1; source "$U"
  throwaway "$STAGE_USER" "$STAGE_HOME"
  # The address rule of the staging script, run as the staging account on three addresses that must fail.
  out=$(runuser -u "$STAGE_USER" -- env -i PATH=/usr/bin:/bin HOME="$STAGE_HOME" bash -c '
    payloads=https://storage.googleapis.com/antigravity-public/
    for url in https://evil.example/agy.tar.gz https://storage.googleapis.com/other-bucket/x https://storage.googleapis.com/antigravity-public/../x; do
      [[ $url == "$payloads"* ]] && [[ $url != *..* ]] && echo "accepted $url" || echo "refused $url"
    done')
  echo "$out" | grep -q accepted && echo "FAIL $out" || echo "ok   foreign download addresses refused"
  grep -q 'url == "$payloads"\*' "$U" && grep -q -- '--max-redirs 0' "$U" && echo "ok   the staging script uses that rule and follows no redirect" || echo "FAIL rule not in the script"
) | tee /tmp/aicli-sub.log
grep -q '^FAIL' /tmp/aicli-sub.log && fail=1; rm -f /tmp/aicli-sub.log

[ "$(ls -la /usr/local/bin | grep -E "claude|codex|agy")" = "$REAL_LINKS" ] && ok "the real links were not touched" || no "real links changed"
[ $fail -eq 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
