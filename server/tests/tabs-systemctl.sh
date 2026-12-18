#!/usr/bin/env bash
# A stand-in for systemctl, for server/tests/tabs-test.sh (AIWS_SYSTEMCTL). It does what the real units
# would, with the real scripts, in the test's own network namespace and folders, and never touches a real
# unit: aiws-firewall -> bin/aiws-firewall apply; aiws-netns@<id> -> bin/aiws-netns up|down <id>;
# aiws@<id> -> tests/fake-runner.mjs as the tab's user in the tab's namespace (a transient unit tt-run-<id>).
# TT_FAIL: fail the first call whose arguments contain this text. TT_MUTE=1: runners never answer.
set -u
SRV=$TT_SRV
echo "$*" >> "$TT_DIR/systemctl.log"
# The first call that matches fails; the ones after it (the undoing) work.
if [ -n "${TT_FAIL:-}" ] && [[ "$*" == *"$TT_FAIL"* ]] && [ ! -e "$TT_DIR/failed" ]; then touch "$TT_DIR/failed"; echo "stand-in: failing on purpose"; exit 1; fi
now=no; args=()
for a in "$@"; do case "$a" in -q) ;; --now) now=yes ;; *) args+=("$a") ;; esac; done
verb=${args[0]:-}
NSP=${AIWS_NETNS_PREFIX:-aiws-}
runner_up() {
  local id=$1 u="${AIWS_USER_PREFIX:-ai-}$1"
  systemctl is-active -q "tt-run-$id" && return 0
  install -d -o "$u" -g www-data -m 2750 "$AIWS_RUN/$id" || return 1
  systemctl reset-failed "tt-run-$id" 2>/dev/null
  systemd-run -q --unit "tt-run-$id" -p User="$u" -p NetworkNamespacePath="/run/netns/$NSP$id" -p UMask=0007 \
    /usr/bin/node "$SRV/tests/fake-runner.mjs" "$AIWS_RUN/$id/http.sock" "$TT_DIR/busy-$id" ${TT_MUTE:+mute} </dev/null >/dev/null 2>&1
}
runner_down() { systemctl stop "tt-run-$1" 2>/dev/null; systemctl reset-failed "tt-run-$1" 2>/dev/null; rm -f "$AIWS_RUN/$1/http.sock"; return 0; }
one() { # verb unit
  local unit=${2%.service}
  case "$1 $unit" in
    "reload-or-restart aiws-firewall"|"reload aiws-firewall"|"restart aiws-firewall") bash "$SRV/bin/aiws-firewall" apply >/dev/null ;;
    "start aiws-netns@"*) bash "$SRV/bin/aiws-netns" up "${unit#aiws-netns@}" >/dev/null ;;
    "stop aiws-netns@"*) bash "$SRV/bin/aiws-netns" down "${unit#aiws-netns@}" >/dev/null ;;
    "start aiws@"*) runner_up "${unit#aiws@}" ;;
    "stop aiws@"*) runner_down "${unit#aiws@}" ;;
    "is-active aiws-netns@"*) [ -e "/run/netns/$NSP${unit#aiws-netns@}" ] ;;
    "is-active aiws@"*) systemctl is-active -q "tt-run-${unit#aiws@}" ;;
    "is-enabled "*) [ -e "$TT_DIR/enabled-$unit" ] ;;
    "enable "*) touch "$TT_DIR/enabled-$unit"; [ "$now" = no ] || one start "$unit" ;;
    "disable "*) rm -f "$TT_DIR/enabled-$unit"; [ "$now" = no ] || one stop "$unit" ;;
    "reset-failed "*) true ;;
    *) echo "stand-in: unexpected: $*"; return 1 ;;
  esac
}
rc=0
for u in "${args[@]:1}"; do one "$verb" "$u" || rc=1; done
exit $rc
