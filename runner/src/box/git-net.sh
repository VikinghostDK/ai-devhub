#!/bin/bash
# Git over the network (src/git-net.ts), in a box with the network, the runner's own fresh bare repository as the working
# folder and nothing of a project but its objects, read-only at /run/aiws/objects. The token is only in the environment,
# as git configuration for GitHub's own address. This is the real git: no configuration here was written by anyone else.
#   clone URL            every branch, then "default <ref>" and "<sha> <ref>" lines
#   fetch URL BRANCH     one branch, then its "<sha> <ref>" line
#   push URL BRANCH SHA  exactly this commit, never forced
#   MAX_KB               the largest file git may write (a download is one pack file)
set -u
ulimit -f "$MAX_KB"
git=(git --git-dir="$PWD")
case "$1" in
  clone)
    "${git[@]}" ls-remote --symref -- "$2" HEAD >/tmp/head || exit
    "${git[@]}" fetch -q --no-write-fetch-head --no-recurse-submodules -- "$2" '+refs/heads/*:refs/remotes/origin/*' || exit
    sed -n 's/^ref: \(.*\)\tHEAD$/default \1/p' /tmp/head | head -n 1
    "${git[@]}" for-each-ref --format='%(objectname) %(refname)' refs/remotes/origin ;;
  fetch)
    "${git[@]}" fetch -q --no-write-fetch-head --no-recurse-submodules --no-tags -- "$2" "+refs/heads/$3:refs/aiws/new" || exit
    "${git[@]}" for-each-ref --format='%(objectname) %(refname)' refs/aiws/new ;;
  push)
    "${git[@]}" push --porcelain --no-verify --no-signed --no-follow-tags --recurse-submodules=no -- "$2" "$4:refs/heads/$3" ;;
  *) exit 2 ;;
esac
