#!/usr/bin/env bash
# Nightly update of the three vendor programs, side by side. Run as root (aiws-cli-update.timer).
#   update-cli.sh                 fetch the newest of each, verify it, check it, switch when it passes
#   update-cli.sh rollback NAME   switch NAME (claude|codex|agy) back to its previous version
#   update-cli.sh try NAME VER    check and switch to a version already in /opt/ai-cli
#   update-cli.sh status          print the status file
#
# Who does what: root never runs a downloaded program, not even `--version`.
#   1. stage   an unprivileged throwaway account (aiws-cliupd) downloads and verifies:
#              claude, codex: `npm install --ignore-scripts` of an exact version (npm checks each tarball
#                against the registry's sha512 integrity), then `npm audit signatures`, which must pass:
#                registry signatures for every package, and provenance attestations where published
#                (codex publishes them). No install script runs; for claude the platform's native binary
#                from its own signed package is the program (what its install script would copy).
#              agy: the vendor's release manifest (version, url, sha512) over HTTPS, the payload, its
#                sha512 compared with the manifest (exactly what the vendor's installer does, without the
#                installer and without running the program).
#   2. copy    root kills everything of that account, refuses anything but regular files, folders and
#              links that stay inside the tree, drops setuid/setgid bits, and copies the bytes into
#              /opt/ai-cli/<name>/<version>, owned by root.
#   3. check   another unprivileged throwaway account (aiws-clicheck) runs runner/dev/cli-check.ts inside the
#              real box: version (must be the one the registry or manifest named), handshake, model list,
#              the protocol pieces the adapters use.
#   4. switch  root only switches links: /usr/local/bin/<name>, and /opt/ai-cli/<name>/previous.
# A switch never happens while a turn runs: it waits up to WAIT_MAX seconds for every box to close.
# The box shows /opt/ai-cli read-only and nothing else of /opt. The programs' own self-update stays off.
# Result: /var/lib/aiws/cli-status.json (0644), read by the runners and shown with each AI's status.
set -uo pipefail
ROOT=${AICLI_ROOT:-/opt/ai-cli}                 # tests use a folder inside it (the box shows /opt/ai-cli only)
BIN=${AICLI_BIN:-/usr/local/bin}                   # overridable for tests only
STATUS=${AICLI_STATUS:-/var/lib/aiws/cli-status.json}
STAGE_USER=aiws-cliupd
STAGE_HOME=/var/lib/$STAGE_USER
CHECK_USER=aiws-clicheck
CHECKER=${CHECKER:-/opt/aiws/runner/dev/cli-check.ts}
AGY_BASE=${AGY_BASE:-https://antigravity-cli-auto-updater-974169037036.us-central1.run.app}   # from the vendor's install.sh
AGY_PAYLOADS=${AGY_PAYLOADS:-https://storage.googleapis.com/antigravity-public/}                 # where its manifests point
# agy: integrity only. The vendor publishes a sha512 in the same HTTPS manifest and no signature or
# independently pinned digest, so this checks that the download is the one the manifest names, not who made it.
WAIT_MAX=${WAIT_MAX:-7200}
KEEP=3
MAX_MB=2048                                      # a staged tree larger than this is refused
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$'
export DEBIAN_FRONTEND=noninteractive DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=true
[ "$(id -u)" -eq 0 ] || { echo "update-cli.sh: run as root" >&2; exit 1; }
mkdir -p "$ROOT" "$(dirname "$STATUS")"; chmod 0755 "$ROOT"
ERR_FILE=$(mktemp); trap 'rm -f "$ERR_FILE"' EXIT
exec 9>/run/aiws-cli-update.lock; flock -n 9 || { echo "another update is running"; exit 0; }

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# record NAME RESULT CURRENT CANDIDATE MESSAGE  (RESULT: switched|current|kept|failed|rolled_back|waiting)
record() {
  local tmp; tmp=$(mktemp)
  [ -s "$STATUS" ] || echo '{}' > "$STATUS"
  jq --arg n "$1" --arg r "$2" --arg c "$3" --arg v "$4" --arg m "$5" --arg t "$(now)" \
     --arg p "$( [ -L "$ROOT/$1/previous" ] && basename "$(readlink -f "$ROOT/$1/previous")" )" \
     '.[$n] = {result:$r, current:$c, candidate:(if $v=="" then null else $v end), previous:(if $p=="" then null else $p end), message:$m, at:$t}' \
     "$STATUS" > "$tmp" && install -m 0644 "$tmp" "$STATUS"; rm -f "$tmp"
  printf '%-6s %-11s current=%s candidate=%s %s\n' "$1" "$2" "$3" "$4" "$5"
}
# The version in use, from the link alone. A program not managed here has no version we know: we never run it to ask.
current_of() { local t; t=$(readlink -f "$BIN/$1" 2>/dev/null) || return 0; case "$t" in "$ROOT/$1/"*) t=${t#"$ROOT/$1/"}; echo "${t%%/*}";; esac; }
npm_arch() { case "$(uname -m)" in x86_64|amd64) echo x64;; aarch64|arm64) echo arm64;; *) echo unknown;; esac; }
program_in() { # NAME DIR -> the program inside an installed version
  case "$1" in
    claude) echo "$2/node_modules/@anthropic-ai/claude-code-linux-$(npm_arch)/claude";;
    codex) echo "$2/node_modules/.bin/codex";;
    agy) echo "$2/agy";;
  esac
}
turns_running() { local u; u=$(getent passwd | awk -F: '/^ai-/{print $1}' | paste -sd, -); [ -n "$u" ] && pgrep -u "$u" -x bwrap >/dev/null 2>&1; }

throwaway() { # USER HOME: a fresh, empty account for one job
  id "$1" >/dev/null 2>&1 || useradd --system --home-dir "$2" --shell /usr/sbin/nologin "$1"
  pkill -KILL -u "$1" 2>/dev/null; rm -rf "${2:?}"; install -d -o "$1" -g "$1" -m 0700 "$2"
}
as_stage() { # run a fixed script as the staging account; arguments are passed, never pasted into the script
  local script=$1; shift
  runuser -u "$STAGE_USER" -- env -i PATH=/usr/bin:/bin HOME="$STAGE_HOME" LANG=C.UTF-8 npm_config_cache="$STAGE_HOME/.npm" \
    npm_config_update_notifier=false npm_config_fund=false bash -c "$script" stage "$@"
}

# 1. Stage, as the unprivileged account. Leaves $STAGE_HOME/out/<name>/ and $STAGE_HOME/out/<name>.version.
STAGE_NPM='set -euo pipefail
  name=$1 pkg=$2; out=$HOME/out/$name; mkdir -p "$out"
  v=$(npm view "$pkg" version)
  [[ $v =~ '"$VERSION_RE"' ]] || { echo "odd version $v" >&2; exit 1; }
  npm install --silent --ignore-scripts --no-audit --no-fund --prefix "$out" "$pkg@$v" >/dev/null
  # Every package must carry a valid registry signature; provenance attestations, where published, must verify.
  (cd "$out" && npm audit signatures) >&2
  printf %s "$v" > "$out.version"'
STAGE_AGY='set -euo pipefail
  base=$1 payloads=$2; out=$HOME/out/agy; mkdir -p "$out" "$HOME/dl"
  get() { curl -fsS --proto =https --tlsv1.2 --max-redirs 0 "$1" -o "$2"; }   # no redirect is followed, anywhere
  case "$(uname -m)" in x86_64|amd64) arch=amd64;; aarch64|arm64) arch=arm64;; *) exit 1;; esac
  get "$base/manifests/linux_${arch}.json" "$HOME/dl/manifest.json"
  v=$(jq -r .version "$HOME/dl/manifest.json"); url=$(jq -r .url "$HOME/dl/manifest.json"); sum=$(jq -r .sha512 "$HOME/dl/manifest.json")
  [[ $v =~ '"$VERSION_RE"' ]] || { echo "odd version $v" >&2; exit 1; }
  [[ $url == "$payloads"* ]] && [[ $url != *..* ]] || { echo "the manifest points outside the vendor download folder: $url" >&2; exit 1; }
  [[ $sum =~ ^[0-9a-f]{128}$ ]] || { echo "the manifest has no sha512" >&2; exit 1; }
  get "$url" "$HOME/dl/payload"
  [ "$(sha512sum "$HOME/dl/payload" | cut -d" " -f1)" = "$sum" ] || { echo "sha512 does not match the manifest" >&2; exit 1; }
  case "$url" in
    *.tar.gz*) tar -xzf "$HOME/dl/payload" -C "$HOME/dl" --no-same-owner --no-same-permissions antigravity; mv "$HOME/dl/antigravity" "$out/agy";;
    *) mv "$HOME/dl/payload" "$out/agy";;
  esac
  chmod 0755 "$out/agy"
  printf %s "$v" > "$out.version"'

stage() { # NAME -> echoes the claimed version; the tree is in $STAGE_HOME/out/NAME
  local n=$1 log
  throwaway "$STAGE_USER" "$STAGE_HOME"
  case "$n" in
    claude) log=$(as_stage "$STAGE_NPM" claude @anthropic-ai/claude-code 2>&1);;
    codex) log=$(as_stage "$STAGE_NPM" codex @openai/codex 2>&1);;
    agy) log=$(as_stage "$STAGE_AGY" "$AGY_BASE" "$AGY_PAYLOADS" 2>&1);;
  esac
  local rc=$?
  pkill -KILL -u "$STAGE_USER" 2>/dev/null; sleep 0.2
  [ $rc -eq 0 ] || { tail -c 400 <<<"$log" > "$ERR_FILE"; return 1; }
  local v; v=$(cat "$STAGE_HOME/out/$n.version" 2>/dev/null)
  [[ $v =~ $VERSION_RE ]] || { echo "no version" > "$ERR_FILE"; return 1; }
  echo "$v"
}

# 2. Copy verified bytes, as root, without running anything.
safe_tree() { # DIR: only regular files, folders and links that stay inside
  local d=$1 bad
  bad=$(find "$d" ! -type f ! -type d ! -type l -print -quit)
  [ -z "$bad" ] || { STAGE_ERR="special file $bad"; return 1; }
  while IFS= read -r -d '' l; do
    case "$(readlink "$l")" in /*) STAGE_ERR="an absolute link: $l"; return 1;; esac
    local t; t=$(readlink -m "$l")
    case "$t" in "$d"/*) ;; *) STAGE_ERR="a link leaves the tree: $l"; return 1;; esac
  done < <(find "$d" -type l -print0)
  [ "$(du -sm "$d" | cut -f1)" -le "$MAX_MB" ] || { STAGE_ERR="larger than $MAX_MB MB"; return 1; }
}
promote() { # NAME VERSION
  local n=$1 v=$2 src="$STAGE_HOME/out/$1" dst="$ROOT/$1/$2"
  [ -d "$dst" ] && return 0
  safe_tree "$src" || return 1
  mkdir -p "$ROOT/$n"; rm -rf "$dst.new"
  cp -a --no-preserve=ownership "$src" "$dst.new" || { STAGE_ERR="copy failed"; return 1; }
  chown -R root:root "$dst.new"; chmod -R u+rwX,go+rX,go-w,ug-s "$dst.new"
  [ -x "$(program_in "$n" "$dst.new")" ] || { rm -rf "$dst.new"; STAGE_ERR="no program in the package"; return 1; }
  mv "$dst.new" "$dst"
}

# 3. Check, as the other unprivileged account, inside the real box.
check() { # NAME PROGRAM EXPECTED-VERSION -> 0 when it passes; prints its JSON line
  throwaway "$CHECK_USER" "/var/lib/$CHECK_USER"
  local out rc
  out=$(runuser -u "$CHECK_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="/var/lib/$CHECK_USER" LANG=C.UTF-8 \
    timeout 300 node "$CHECKER" "$1" "$2" 2>/dev/null | tail -1); rc=$?
  pkill -KILL -u "$CHECK_USER" 2>/dev/null
  echo "$out"
  [ $rc -eq 0 ] && [ "$(jq -r .version <<<"$out" 2>/dev/null)" = "$3" ]
}

# 4. Switch links.
switch_to() { # NAME VERSION: previous <- the version in use, link -> the new one (atomic renames)
  local n=$1 cur; cur=$(current_of "$n")
  if [ -n "$cur" ] && [ "$cur" != "$2" ] && [ -d "$ROOT/$n/$cur" ]; then
    ln -sfn "$ROOT/$n/$cur" "$ROOT/$n/previous.new" && mv -Tf "$ROOT/$n/previous.new" "$ROOT/$n/previous"
  fi
  ln -sfn "$(program_in "$n" "$ROOT/$n/$2")" "$BIN/$n.new" && mv -Tf "$BIN/$n.new" "$BIN/$n"
}
wait_for_quiet() {
  local waited=0
  while turns_running; do
    [ "$waited" -ge "$WAIT_MAX" ] && return 1
    sleep 60; waited=$((waited + 60))
  done
}
prune() { # keep the newest KEEP versions, never the current or previous one
  local n=$1 keep_cur keep_prev
  keep_cur=$(current_of "$n"); keep_prev=$( [ -L "$ROOT/$n/previous" ] && basename "$(readlink -f "$ROOT/$n/previous")" )
  ls -1d "$ROOT/$n"/[0-9]* 2>/dev/null | sort -V | head -n -"$KEEP" | while read -r d; do
    v=$(basename "$d"); [ "$v" = "$keep_cur" ] || [ "$v" = "$keep_prev" ] || rm -rf "$d"
  done
}

take() { # NAME CURRENT CANDIDATE: check an installed version in the box, switch to it when it passes
  local n=$1 cur=$2 v=$3 out
  if ! out=$(check "$n" "$(program_in "$n" "$ROOT/$n/$v")" "$v"); then
    record "$n" failed "$cur" "$v" "the new version did not pass its check, the old one stays: $(jq -r --arg want "$v" '([.checks[]?|select(.ok|not)|.name+": "+.detail] + (if .version == $want then [] else ["it reports version "+(.version // "none")+", not "+$want] end))|join("; ")' <<<"$out" 2>/dev/null || echo "$out" | tail -c 300)"
    return
  fi
  if ! wait_for_quiet; then record "$n" waiting "$cur" "$v" "passed its check; not switched because turns kept running, tried again next night"; return; fi
  switch_to "$n" "$v"
  record "$n" switched "$v" "$v" "switched from ${cur:-the unmanaged program} after passing its check"
  prune "$n"
}

update_one() { # NAME
  local n=$1 cur v
  cur=$(current_of "$n")
  STAGE_ERR=""
  : > "$ERR_FILE"
  if ! v=$(stage "$n"); then record "$n" kept "$cur" "" "the newest version could not be fetched and verified: $(tr '\n' ' ' < "$ERR_FILE")"; return; fi
  if [ "$v" = "$cur" ]; then record "$n" current "$cur" "" "already the newest"; return; fi
  if ! promote "$n" "$v"; then record "$n" kept "$cur" "$v" "the new version was refused: $STAGE_ERR"; return; fi
  take "$n" "$cur" "$v"
}

[ "${AICLI_SOURCE_ONLY:-}" = 1 ] && return 0 2>/dev/null   # tests: the functions only
case "${1:-update}" in
  update) for n in claude codex agy; do update_one "$n"; done; throwaway "$STAGE_USER" "$STAGE_HOME" ;;
  rollback)
    n=${2:-}; case "$n" in claude|codex|agy) ;; *) echo "usage: update-cli.sh rollback claude|codex|agy" >&2; exit 2;; esac
    [ -L "$ROOT/$n/previous" ] && prev=$(readlink -f "$ROOT/$n/previous") && [ -d "$prev" ] || { echo "no previous version of $n" >&2; exit 1; }
    cur=$(current_of "$n"); pv=$(basename "$prev")
    wait_for_quiet || { echo "turns are running; try again" >&2; exit 1; }
    switch_to "$n" "$pv"
    record "$n" rolled_back "$pv" "" "rolled back from $cur by hand"
    ;;
  try) # NAME VERSION: an already installed version, through the same check and switch
    n=${2:-}; v=${3:-}; case "$n" in claude|codex|agy) ;; *) echo "usage: update-cli.sh try NAME VERSION" >&2; exit 2;; esac
    [[ "$v" =~ $VERSION_RE ]] && [ -x "$(program_in "$n" "$ROOT/$n/$v")" ] || { echo "$n $v is not installed in $ROOT" >&2; exit 1; }
    take "$n" "$(current_of "$n")" "$v" ;;
  status) cat "$STATUS" 2>/dev/null || echo '{}' ;;
  *) echo "usage: update-cli.sh [update | rollback NAME | try NAME VERSION | status]" >&2; exit 2 ;;
esac
