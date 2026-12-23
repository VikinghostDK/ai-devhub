#!/usr/bin/env bash
# A stand-in for systemctl, for the tests that source ops-lib.sh. It never touches a real unit: aiws@<id> is
# $AIWS_OPT/runner/src/main.ts as the tab's user, in a transient unit aiws-optest-<id>; other units are up-<name> files.
# $OPS_W/fail-on holds a text: the first call that contains it fails (once).
set -u
echo "$*" >> "$OPS_W/systemctl.log"
if [ -s "$OPS_W/fail-on" ] && [[ "$*" == *"$(cat "$OPS_W/fail-on")"* ]]; then : > "$OPS_W/fail-on"; echo "stand-in: failing on purpose" >&2; exit 1; fi
args=(); for a in "$@"; do case "$a" in -*) ;; *) args+=("$a") ;; esac; done
verb=${args[0]:-}
one() {
  local n=${2%.service} id t u
  case "$n" in
    aiws@*)
      id=${n#aiws@}; t=aiws-optest-$id; u=$AIWS_USER_PREFIX$id
      case "$1" in
        start|restart)
          systemctl is-active -q "$t" && [ "$1" = start ] && return 0
          systemctl stop "$t" 2>/dev/null; systemctl reset-failed "$t" 2>/dev/null
          install -d -o "$u" -g "$u" -m 0750 "$AIWS_RUN/$id"
          systemd-run -q --unit "$t" -p User="$u" -p UMask=0007 -E AIWS_CATEGORY="$id" -E AIWS_HOME="$AIWS_HOME_ROOT/$u" -E HOME="$AIWS_HOME_ROOT/$u" \
            -E AIWS_SOCKET="$AIWS_RUN/$id/http.sock" -E AIWS_FAKE=1 -E AIWS_SANDBOX=off /usr/bin/node "$AIWS_OPT/runner/src/main.ts" </dev/null >/dev/null 2>&1 ;;
        stop) systemctl stop "$t" 2>/dev/null; systemctl reset-failed "$t" 2>/dev/null; return 0 ;;
        is-active) systemctl is-active -q "$t" ;;
      esac ;;
    *) case "$1" in
        start|restart|reload-or-restart|enable) touch "$OPS_W/up-$n" ;;
        stop|disable) [ ! -e "$OPS_W/up-$n" ] || mv "$OPS_W/up-$n" "$OPS_W/down-$n" ;;
        is-active|is-enabled) [ -e "$OPS_W/up-$n" ] ;;
      esac ;;
  esac
}
rc=0
case "$verb" in
  daemon-reload) ;;
  list-units) for f in "$OPS_W"/up-aiws*; do [ ! -e "$f" ] || echo "${f##*/up-} loaded active x"; done ;;
  *) for u in "${args[@]:1}"; do one "$verb" "$u" || rc=1; done ;;
esac
exit $rc
