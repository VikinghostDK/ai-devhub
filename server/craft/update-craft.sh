#!/usr/bin/env bash
# Installs and updates the Craft apps (github.com/storytold) that the workspace offers as MCP tools.
# Each app's own command-line program is its MCP server: /opt/craft/<name>/cli mcp --headless ...
#
# Same division of work as server/update-cli.sh, and the same lock and accounts:
#   1. stage    aiws-cliupd (unprivileged, internet only) asks GitHub for the newest release, downloads the
#               Linux tarball and its detached signature, verifies it with gpgv against the one pinned
#               ArtCraft release key, and unpacks it in its own home.
#   2. promote  root copies the verified tree to /opt/craft/<name>/<version> without running anything.
#   3. check    aiws-clicheck (unprivileged, no network) runs "<name>-cli --version". Nothing else is tested here.
#   4. switch   /opt/craft/<name>/current -> <version>; /opt/craft/<name>/cli -> current/bin/<name>-cli.
# A running MCP server keeps the files it started from: the previous version stays on disk.
set -uo pipefail
APPS=(photocraft vectorcraft filmcraft lightcraft pdfcraft effectcraft anicraft designcraft figcraft texturecraft
      materialcraft soundcraft wordcraft deckcraft cadcraft gridcraft craft-anything)
ROOT=${CRAFT_ROOT:-/opt/craft}
STATUS=${CRAFT_STATUS:-/var/lib/aiws/craft-status.json}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
KEY_SRC=$HERE/artcraft-release-key.gpg
KEY=/usr/local/share/aiws-craft/artcraft-release-key.gpg
# The primary key's fingerprint, as published on https://getartcraft.com/linux and in the releases' release-signing-key.asc.
KEY_FPR=2B76741B414AAD6CD33E631213A005C0B9D7C3ED
STAGE_USER=aiws-cliupd
STAGE_HOME=/var/lib/$STAGE_USER
CHECK_USER=aiws-clicheck
KEEP=2
MAX_MB=3072                                      # an unpacked app larger than this is refused
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
[ "$(id -u)" -eq 0 ] || { echo "update-craft.sh: run as root" >&2; exit 1; }
case "$(uname -m)" in x86_64|amd64) ;; *) echo "update-craft.sh: only x86_64 is set up" >&2; exit 1;; esac
mkdir -p "$ROOT" "$(dirname "$STATUS")" "$(dirname "$KEY")"; chmod 0755 "$ROOT" "$(dirname "$KEY")"
ERR_FILE=$(mktemp); trap 'rm -f "$ERR_FILE"' EXIT
# The staging account is shared with update-cli.sh: one of the two at a time.
exec 9>/run/aiws-cli-update.lock; flock -w 3600 9 || { echo "another update is still running"; exit 0; }

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
record() { # NAME STATE VERSION NOTE
  local tmp; tmp=$(mktemp)
  jq -n --slurpfile old <(cat "$STATUS" 2>/dev/null || echo '{}') --arg n "$1" --arg s "$2" --arg v "$3" --arg note "$4" --arg at "$(now)" \
    '($old[0] // {}) + {($n): {state: $s, version: $v, note: $note, at: $at}}' > "$tmp" && install -m 0644 "$tmp" "$STATUS"
  rm -f "$tmp"
  printf '  %-15s %-8s %-10s %s\n' "$1" "$2" "$3" "$4"
}
current_of() { local t; t=$(readlink "$ROOT/$1/current" 2>/dev/null) || return 0; [[ $t =~ $VERSION_RE ]] && echo "$t"; }

install_key() {
  local fpr home; home=$(mktemp -d)
  fpr=$(gpg --batch --no-default-keyring --homedir "$home" --show-keys --with-colons "$KEY_SRC" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
  rm -rf "$home"
  [ "$fpr" = "$KEY_FPR" ] || { echo "update-craft.sh: $KEY_SRC is not the pinned ArtCraft release key" >&2; exit 1; }
  install -o root -g root -m 0644 "$KEY_SRC" "$KEY"
}

throwaway() { # USER HOME: a fresh, empty account home for one job
  id "$1" >/dev/null 2>&1 || useradd --system --home-dir "$2" --shell /usr/sbin/nologin "$1"
  pkill -KILL -u "$1" 2>/dev/null; rm -rf "${2:?}"; install -d -o "$1" -g "$1" -m 0700 "$2"
}
as_stage() { # a fixed script as the staging account; arguments are passed, never pasted into the script
  local script=$1; shift
  runuser -u "$STAGE_USER" -- env -i PATH=/usr/bin:/bin HOME="$STAGE_HOME" LANG=C.UTF-8 bash -c "$script" stage "$@"
}

# The newest release's version: GitHub answers /releases/latest with a redirect to /releases/tag/v<version>.
STAGE_LATEST='set -euo pipefail
  u=$(curl -fsS --proto =https --tlsv1.2 --max-redirs 0 -o /dev/null -w "%{redirect_url}" "https://github.com/storytold/$1/releases/latest" || true)
  case "$u" in "https://github.com/storytold/$1/releases/tag/v"*) printf %s "${u##*/v}";; *) echo "no latest release: $u" >&2; exit 1;; esac'
STAGE_FETCH='set -euo pipefail
  name=$1 v=$2 key=$3; d=$HOME/dl; out=$HOME/out/$name; mkdir -p "$d" "$out"
  f=$name-$v-linux-x86_64.tar.gz; base=https://github.com/storytold/$name/releases/download/v$v
  get() { curl -fsSL --proto =https --proto-redir =https --tlsv1.2 --max-redirs 3 --max-filesize 1500000000 "$1" -o "$2"; }
  get "$base/$f.asc" "$d/$f.asc"; get "$base/$f" "$d/$f"
  gpgv --keyring "$key" "$d/$f.asc" "$d/$f" 2> "$d/gpgv.log" || { cat "$d/gpgv.log" >&2; exit 1; }
  tar -xzf "$d/$f" -C "$out" --strip-components=1 --no-same-owner --no-same-permissions
  rm -f "$d/$f"'

safe_tree() { # DIR: only regular files, folders and links that stay inside
  local d=$1 bad l t
  bad=$(find "$d" ! -type f ! -type d ! -type l -print -quit)
  [ -z "$bad" ] || { STAGE_ERR="special file $bad"; return 1; }
  while IFS= read -r -d '' l; do
    case "$(readlink "$l")" in /*) STAGE_ERR="an absolute link: $l"; return 1;; esac
    t=$(readlink -m "$l")
    case "$t" in "$d"/*) ;; *) STAGE_ERR="a link leaves the tree: $l"; return 1;; esac
  done < <(find "$d" -type l -print0)
  [ "$(du -sm "$d" | cut -f1)" -le "$MAX_MB" ] || { STAGE_ERR="larger than $MAX_MB MB"; return 1; }
}
promote() { # NAME VERSION -> /opt/craft/NAME/VERSION, with bin/NAME-cli in it
  local n=$1 v=$2 src="$STAGE_HOME/out/$1" dst="$ROOT/$1/$2"
  [ -d "$dst" ] && return 0
  safe_tree "$src" || return 1
  mkdir -p "$ROOT/$n"; rm -rf "$dst.new"
  cp -a --no-preserve=ownership "$src" "$dst.new" || { STAGE_ERR="copy failed"; return 1; }
  chown -R root:root "$dst.new"; chmod -R u+rwX,go+rX,go-w,ug-s "$dst.new"
  # Some apps ship one program that is the command-line tool when it is called <name>-cli.
  [ -e "$dst.new/bin/$n-cli" ] || { [ -x "$dst.new/bin/$n" ] && ln -s "$n" "$dst.new/bin/$n-cli"; }
  [ -x "$dst.new/bin/$n-cli" ] || { rm -rf "$dst.new"; STAGE_ERR="no bin/$n-cli in the package"; return 1; }
  mv "$dst.new" "$dst"
}
check() { # NAME VERSION: the program starts and answers, with no network and nothing of ours in reach
  throwaway "$CHECK_USER" "/var/lib/$CHECK_USER"
  runuser -u "$CHECK_USER" -- env -i PATH=/usr/bin:/bin HOME="/var/lib/$CHECK_USER" LANG=C.UTF-8 \
    timeout 30 "$ROOT/$1/$2/bin/$1-cli" --version >/dev/null 2>"$ERR_FILE"; local rc=$?
  pkill -KILL -u "$CHECK_USER" 2>/dev/null
  return $rc
}
switch_to() { # NAME VERSION (atomic renames)
  local n=$1 v=$2 cur; cur=$(current_of "$n")
  [ -n "$cur" ] && [ "$cur" != "$v" ] && { ln -sfn "$cur" "$ROOT/$n/previous.new"; mv -T "$ROOT/$n/previous.new" "$ROOT/$n/previous"; }
  ln -sfn "$v" "$ROOT/$n/current.new"; mv -T "$ROOT/$n/current.new" "$ROOT/$n/current"
  ln -sfn "current/bin/$n-cli" "$ROOT/$n/cli.new"; mv -T "$ROOT/$n/cli.new" "$ROOT/$n/cli"
}
prune() { # keep the current and the previous version
  local n=$1 cur prev d; cur=$(current_of "$n"); prev=$(readlink "$ROOT/$n/previous" 2>/dev/null)
  for d in "$ROOT/$n"/*/; do d=${d%/}; [ -L "$d" ] && continue
    case "$(basename "$d")" in "$cur"|"$prev") ;; *) rm -rf "$d";; esac
  done
}
update_one() { # NAME
  local n=$1 cur v
  cur=$(current_of "$n"); STAGE_ERR=""; : > "$ERR_FILE"
  throwaway "$STAGE_USER" "$STAGE_HOME"
  v=$(as_stage "$STAGE_LATEST" "$n" 2>"$ERR_FILE")
  if ! [[ $v =~ $VERSION_RE ]]; then record "$n" kept "$cur" "the newest version could not be read: $(tr '\n' ' ' < "$ERR_FILE" | tail -c 200)"; return; fi
  if [ "$v" = "$cur" ]; then record "$n" current "$cur" "already the newest"; return; fi
  if [ ! -d "$ROOT/$n/$v" ]; then
    if ! as_stage "$STAGE_FETCH" "$n" "$v" "$KEY" >/dev/null 2>"$ERR_FILE"; then
      pkill -KILL -u "$STAGE_USER" 2>/dev/null
      record "$n" kept "$cur" "$v could not be fetched and verified: $(tr '\n' ' ' < "$ERR_FILE" | tail -c 300)"; return
    fi
    pkill -KILL -u "$STAGE_USER" 2>/dev/null; sleep 0.2
    if ! promote "$n" "$v"; then record "$n" kept "$cur" "$v was refused: $STAGE_ERR"; return; fi
  fi
  if ! check "$n" "$v"; then
    record "$n" kept "$cur" "$v does not start here: $(tr '\n' ' ' < "$ERR_FILE" | tail -c 300)"; rm -rf "${ROOT:?}/$n/$v"; return
  fi
  switch_to "$n" "$v"; prune "$n"
  record "$n" updated "$v" "${cur:+from $cur}"
}

case "${1:-update}" in
  update)
    install_key
    shift || true
    [ $# -gt 0 ] || set -- "${APPS[@]}"
    for n in "$@"; do
      case " ${APPS[*]} " in *" $n "*) update_one "$n";; *) echo "not a Craft app: $n" >&2;; esac
    done
    throwaway "$STAGE_USER" "$STAGE_HOME" ;;
  status) cat "$STATUS" 2>/dev/null || echo '{}' ;;
  *) echo "usage: update-craft.sh [update [NAME...] | status]" >&2; exit 2 ;;
esac
