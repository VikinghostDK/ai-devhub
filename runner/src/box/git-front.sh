#!/bin/bash
# Git inside the AI's box (mounted over /usr/bin/git and /usr/lib/git-core/git; git's own child calls come
# here too, submodules included). A repository's configuration may say what it likes, but no key from it
# names a program that runs: before each call the configuration this very call will see is listed (same
# global options, includes followed, worktree and .git-file repositories included), and every key that can
# name a program is overridden on the command line, after anything the caller gave, so ours win.
REAL=/run/aiws/git/git
PLAIN_DIFF=/run/aiws/git/plain-diff
unset GIT_EXEC_PATH GIT_EXTERNAL_DIFF GIT_EDITOR GIT_SEQUENCE_EDITOR GIT_SSH GIT_SSH_COMMAND GIT_ASKPASS SSH_ASKPASS \
  GIT_CONFIG GIT_CONFIG_SYSTEM GIT_CONFIG_GLOBAL GIT_TEMPLATE_DIR
# The environment beats every core.gitProxy, wherever it is set.
export GIT_PAGER=cat GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_PROXY_COMMAND=/bin/false

# The dashed names (git-upload-pack and 137 more) are links to git, so they come here too: as a subcommand.
me=${0##*/}
case "$me" in git-?*) set -- "${me#git-}" "$@" ;; esac

pre=()
while [ $# -gt 0 ]; do
  case "$1" in
    --exec-path=*|--exec-path) [ "$1" = --exec-path ] && break; echo "git: --exec-path=... is not allowed in this box" >&2; exit 128 ;;
    -C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source) [ $# -ge 2 ] || break; pre+=("$1" "$2"); shift 2 ;;
    --git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--attr-source=*) pre+=("$1"); shift ;;
    -p|--paginate|-P|--no-pager|--bare|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|\
    --literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs) pre+=("$1"); shift ;;
    *) break ;;
  esac
done

ov=(core.fsmonitor=false core.hooksPath=/dev/null core.sshCommand=ssh core.pager=cat core.editor=: sequence.editor=:
    core.askPass= core.gitProxy= core.alternateRefsCommand= credential.helper= gpg.program= gpg.ssh.program= gpg.x509.program=
    commit.gpgSign=false tag.gpgSign=false protocol.ext.allow=never safe.bareRepository=explicit core.attributesFile=/dev/null
    interactive.diffFilter= web.browser= ssh.variant=auto)
add() { case "$1" in *=*) echo "git: the configuration key '$1' cannot be made safe here" >&2; exit 128 ;; esac; ov+=("$1=$2"); }

list=$(mktemp /tmp/.git-front.XXXXXX) || exit 128
trap 'rm -f "$list"' EXIT
if ! "$REAL" "${pre[@]}" -c safe.bareRepository=explicit config --list -z >"$list" 2>/dev/null; then
  # Not readable as a repository here (outside one, or a refused bare one): only the safe defaults apply,
  # and git itself refuses what it cannot read.
  : >"$list"
fi
while IFS= read -r -d '' e; do
  k=${e%%$'\n'*}; v=${e#*$'\n'}; [ "$k" = "$e" ] && v=
  lk=${k,,}
  case "$lk" in
    filter.*.clean|filter.*.smudge|filter.*.process) add "$k" ""; add "${k%.*}.required" false ;;
    diff.*.textconv) add "$k" cat ;;
    diff.*.command|diff.external) add "$k" "$PLAIN_DIFF" ;;
    merge.*.driver|merge.*.recursive) add "$k" "" ;;
    credential.*.helper|gpg.*.program|remote.*.vcs|remote.*.proxy|difftool.*.cmd|mergetool.*.cmd|man.*.cmd|man.*.path|\
    browser.*.cmd|browser.*.path|sendemail.*sendmailcmd|sendemail.*smtpserver|trailer.*.cmd|trailer.*.command|\
    difftool.*.path|mergetool.*.path|gpg.ssh.defaultkeycommand) add "$k" "" ;;
    pager.*) add "$k" false ;;
    remote.*.uploadpack) add "$k" git-upload-pack ;;
    remote.*.receivepack) add "$k" git-receive-pack ;;
    # an alias that runs a program, or carries global options that would come after ours
    alias.*) case "$v" in *'!'*|*-c*|*-C*|*--exec-path*|*--config-env*|*--git-dir*|*--work-tree*|*--namespace*) add "$k" "" ;; esac ;;
    submodule.*.update) case "$v" in *'!'*) add "$k" checkout ;; esac ;;
  esac
done <"$list"
rm -f "$list"; trap - EXIT

# Only the project (and the box's own /tmp): no repository, work tree or file outside it is reached through
# git, which an AI may run unasked as a "read-only" command (git diff --no-index, blame --contents, -C ...).
if [ -n "${AIWS_GIT_ROOT:-}" ]; then
  root=$(realpath -e -- "$AIWS_GIT_ROOT" 2>/dev/null) || root=$AIWS_GIT_ROOT
  inside() { case "$1" in "$root"|"$root"/*|/tmp|/tmp/*|/dev/null) return 0 ;; esac; return 1; }
  # Reading files by name (diff --no-index, blame --contents, grep --no-index): every name, bare ones too, must be
  # a real path inside, with no link anywhere on the way.
  byname=0
  for a in "$@"; do case "$a" in --no-index|--contents|--contents=*) byname=1 ;; esac; done
  if [ $byname = 1 ]; then
    for a in "$@"; do
      case "$a" in --contents=*) v=${a#--contents=} ;; -*) continue ;; *) v=$a ;; esac
      [ -e "$v" ] || [ -L "$v" ] || continue
      r=$(realpath -e -- "$v" 2>/dev/null) || { echo "git: '$v' is a link that leads nowhere; not in this box" >&2; exit 128; }
      l=$(realpath -s -- "$v")
      [ "$r" = "$l" ] || { echo "git: '$v' goes through a link; not in this box" >&2; exit 128; }
    done
  fi
  for a in "${pre[@]}" "$@"; do
    v=${a#--*=}
    case "$v" in */*|.*|~*) ;; *) continue ;; esac
    r=$(realpath -e -- "$v" 2>/dev/null) || continue
    inside "$r" || { echo "git: '$v' lies outside the project; not in this box" >&2; exit 128; }
  done
  for q in --absolute-git-dir --show-toplevel; do
    r=$("$REAL" "${pre[@]}" -c safe.bareRepository=explicit rev-parse "$q" 2>/dev/null) || continue
    [ -z "$r" ] && continue
    r=$(realpath -e -- "$r" 2>/dev/null) || r=x
    inside "$r" || { echo "git: the repository lies outside the project; not in this box" >&2; exit 128; }
  done
fi

args=()
for o in "${ov[@]}"; do args+=(-c "$o"); done
exec "$REAL" "${pre[@]}" "${args[@]}" "$@"
