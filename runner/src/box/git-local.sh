#!/bin/bash
# The runner's own git work on a project (src/git.ts), always inside a box without network that shows nothing but the
# project: the folder is written by AIs, so its .git counts as hostile. "git" here is the front (git-front.sh), which
# keeps the repository's configuration from naming a program. The working folder is the project; names come in as
# arguments or NUL-separated on stdin, never as part of a script.
#   state LIMIT            sections "name exit-code bytes\n<bytes>"
#   blob OID MAX           one object
#   commit BRANCH OLD MESSAGE-BYTES PRESENT-BYTES   stdin: the message, the paths to take, the paths to remove
#   branch create|switch|remote NAME
#   pull BRANCH SHA        brings in the packs of /run/aiws/new and moves the branch forward, never anything else
#   track BRANCH SHA       what origin has now
#   checkout BRANCH SHA MAX-FILES MAX-BYTES         fills a fresh clone
# Exit codes with a meaning for the runner: 10 to 17, below.
set -u
export GIT_OPTIONAL_LOCKS=0 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_GRAFT_FILE=/dev/null GIT_LITERAL_PATHSPECS=1
G=(git --git-dir="$PWD/.git" --work-tree="$PWD" -c gc.auto=0 -c maintenance.auto=false -c core.bigFileThreshold=32m
  -c submodule.recurse=false -c i18n.commitEncoding=UTF-8 -c i18n.logOutputEncoding=UTF-8 -c core.logAllRefUpdates=true)
EMPTY_TREE=4b825dc642cb6eb9a060e54bf8d69288fbee4904
EMPTY_BLOB=e69de29bb2d1d6434b8b29ae775ad8c2e48c5391

FILTERED=10 NOTHING=11 LOCKED=12 WOULD_OVERWRITE=13 DIVERGED=14 CURRENT=15 TOO_LARGE=16 BEHIND_LINK=17

# Ends with the code for what git said; git's own words stay in the box unless none fits.
why() {
  local c=1
  if grep -q 'index\.lock\|\.lock.: File exists' /tmp/err; then c=$LOCKED
  elif grep -q 'would be overwritten\|would lose untracked' /tmp/err; then c=$WOULD_OVERWRITE
  elif grep -q 'beyond a symbolic link' /tmp/err; then c=$BEHIND_LINK; fi
  cat /tmp/err >&2
  exit $c
}
must() { "$@" 2>/tmp/err || why; }

sec() { # name, most bytes, command: one section of the answer
  local n=$1 m=$2 rc; shift 2
  "$@" 2>/dev/null </dev/null | head -c "$m" >/tmp/sec; rc=${PIPESTATUS[0]}
  printf '%s %s %s\n' "$n" "$rc" "$(stat -c %s /tmp/sec)"; cat /tmp/sec
}

upstream() { # "sha behind ahead" of the branch on origin
  local u; u=$("${G[@]}" rev-parse -q --verify "$1^{commit}") || return 1
  echo "$u $(timeout 10 "${G[@]}" rev-list --left-right --count "$u...HEAD")"
}

state() {
  local limit=$1 b tip f meta p s
  # Every call goes through the front, which looks at the configuration first: so as few calls as possible.
  sec format 100 "${G[@]}" rev-parse --show-object-format
  sec config 20000 "${G[@]}" config -z --get-regexp '^(core\.(bare|worktree)|remote\.origin\.url)$'
  sec head 5000 "${G[@]}" symbolic-ref -q HEAD
  b=$(</tmp/sec); b=${b#refs/heads/}
  sec log 20000 "${G[@]}" log -1 --no-show-signature --no-color --no-decorate --format='%H%x00%ct%x00%s'
  tip=$(head -c 40 /tmp/sec)
  # The current branch and its place on origin also by name: the list may be longer than what is read of it.
  sec refs 1000000 "${G[@]}" for-each-ref --count=2000 --format='%(objectname) %(refname) %(symref)' ${b:+"refs/heads/$b"} refs/heads refs/remotes/origin
  if [ -n "$tip" ] && [ -n "$b" ]; then sec count 200 upstream "refs/remotes/origin/$b"; fi
  s=
  for f in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do [ -e ".git/$f" ] && s=$f; done
  sec unfinished 100 printf %s "$s"
  # Changes: HEAD against the work tree, files git does not know yet included. They go into a copy of the index as
  # empty files, so one comparison sees everything, moved files too, and the project's own index stays as it is.
  [ -f .git/index ] && cp .git/index /tmp/index
  export GIT_INDEX_FILE=/tmp/index
  sec unmerged 1000000 "${G[@]}" ls-files -u -z
  "${G[@]}" ls-files -o --exclude-standard -z 2>/dev/null | head -z -n $((limit + 1)) >/tmp/new
  sec new 20000000 cat /tmp/new
  [ -s /tmp/new ] && while IFS= read -r -d '' p; do
    case "$p" in */) ;; *) printf '100644 %s 0\t%s\0' "$EMPTY_BLOB" "$p" ;; esac  # a name with a slash at the end: another repository
  done </tmp/new | "${G[@]}" update-index --add --replace -z --index-info 2>/dev/null
  local d=(diff --no-ext-diff --no-textconv --no-color --no-relative --ignore-submodules=all --no-abbrev -z -M -l1000 -O/dev/null)
  sec raw 20000000 "${G[@]}" "${d[@]}" --raw "${tip:-$EMPTY_TREE}"
  local n=0
  while [ $n -le "$limit" ] && IFS= read -r -d '' meta && IFS= read -r -d '' p; do
    case "${meta##* }" in R*|C*) IFS= read -r -d '' p ;; esac
    printf '%s\0' "$p"; n=$((n + 1))
  done </tmp/sec >/tmp/paths
  # Too many files: listed without counts. Counting that takes too long: the same.
  if [ $n -gt 0 ] && [ $n -le "$limit" ]; then sec counts 20000000 timeout 10 "${G[@]}" "${d[@]}" --numstat "${tip:-$EMPTY_TREE}"; fi
  xargs -0 -r stat --printf='%f %s %i %y %z %n\0' -- </tmp/paths >/tmp/stat 2>/dev/null
  sec stat 20000000 cat /tmp/stat
}

commit() {
  local b=$1 old=$2 tree new parent=()
  head -c "$3" >/tmp/msg; head -c "$4" >/tmp/add; cat >/tmp/del
  # A file that a filter (Git LFS) should have changed on its way in would be stored wrongly: those are refused.
  "${G[@]}" check-attr -z --stdin filter </tmp/add >/tmp/attr 2>/tmp/err || why
  while IFS= read -r -d '' _ && IFS= read -r -d '' _ && IFS= read -r -d '' v; do
    case "$v" in unspecified|unset) ;; *) exit $FILTERED ;; esac
  done </tmp/attr
  take() {
    "${G[@]}" update-index -z --force-remove --stdin </tmp/del 2>/tmp/err || why
    "${G[@]}" update-index --add --replace -z --stdin </tmp/add 2>/tmp/err || why
  }
  # The commit is made from HEAD and these paths alone, in an index of its own.
  export GIT_INDEX_FILE=/tmp/index
  if [ "$old" != 0000000000000000000000000000000000000000 ]; then parent=(-p "$old"); must "${G[@]}" read-tree "$old"; else must "${G[@]}" read-tree --empty; fi
  take
  tree=$("${G[@]}" write-tree 2>/tmp/err) || why
  [ "$tree" = "$("${G[@]}" rev-parse -q --verify "${parent[1]:-$EMPTY_TREE}^{tree}" 2>/dev/null || echo "$EMPTY_TREE")" ] && exit $NOTHING
  new=$("${G[@]}" commit-tree "${parent[@]}" -F /tmp/msg "$tree" 2>/tmp/err) || why
  # Then the project's index learns these paths; whatever else was staged stays staged. The branch moves last.
  unset GIT_INDEX_FILE
  take
  must "${G[@]}" update-ref -m "commit: $(head -n 1 /tmp/msg | head -c 200)" "refs/heads/$b" "$new" "$old"
  echo "$new"
}

branch() {
  local sw=(switch -q --no-guess --no-recurse-submodules --no-overwrite-ignore)
  case "$1" in
    create) must "${G[@]}" switch -q --no-track -c "$2" ;;
    switch) must "${G[@]}" "${sw[@]}" "$2" ;;
    remote) must "${G[@]}" "${sw[@]}" --no-track -c "$2" "refs/remotes/origin/$2" ;;
  esac
}

track() { must "${G[@]}" update-ref --no-deref -m 'from GitHub' "refs/remotes/origin/$1" "$2"; }

pull() {
  local p
  for p in /run/aiws/new/objects/pack/*.pack; do
    [ -f "$p" ] || continue
    "${G[@]}" index-pack --stdin <"$p" >/dev/null 2>/tmp/err || why
  done
  must "${G[@]}" cat-file -e "$2^{commit}"
  track "$1" "$2"
  "${G[@]}" merge-base --is-ancestor "$2" HEAD 2>/dev/null && exit $CURRENT
  "${G[@]}" merge-base --is-ancestor HEAD "$2" 2>/dev/null || exit $DIVERGED
  must "${G[@]}" merge -q --ff-only --no-autostash --no-overwrite-ignore --no-verify-signatures --no-stat "$2"
}

checkout() {
  "${G[@]}" ls-tree -r --full-tree --format='%(objectsize)' "$2" 2>/tmp/err | awk -v n="$3" -v b="$4" '{ s += $1 } END { exit (NR > n || s > b) ? 1 : 0 }' || exit $TOO_LARGE
  must "${G[@]}" update-ref -m clone "refs/heads/$1" "$2"
  must "${G[@]}" reset -q --hard
}

cmd=$1; shift
case "$cmd" in
  state|commit|branch|pull|track|checkout) "$cmd" "$@" ;;
  blob) "${G[@]}" cat-file blob "$1" 2>/dev/null | head -c "$2" ;;
  *) exit 2 ;;
esac
