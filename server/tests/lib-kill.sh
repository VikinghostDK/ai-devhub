# Sourced by the tests: the only ways they stop processes. A target is checked first, so an empty, odd or
# vanished one can never widen into "every process" (kill -1, kill 0, a pattern that matches everything).
#   safe_kill PID...      only plain positive numbers, never 1 and never this shell
#   safe_kill_user NAME   only an existing user with a uid of 1000 or more, killed by number
safe_kill() {
  local p
  for p in "$@"; do
    [[ $p =~ ^[1-9][0-9]{0,8}$ ]] || { echo "safe_kill: refused target [$p]" >&2; continue; }
    [ "$p" -ne 1 ] && [ "$p" -ne $$ ] && [ "$p" -ne "${BASHPID:-$$}" ] || { echo "safe_kill: refused target [$p]" >&2; continue; }
    kill "$p" 2>/dev/null
  done
  return 0
}
safe_kill_user() {
  local u=${1:-} uid
  [[ $u =~ ^[a-z][a-z0-9-]{1,31}$ ]] || { echo "safe_kill_user: refused name [$u]" >&2; return 0; }
  uid=$(id -u -- "$u" 2>/dev/null) || { echo "safe_kill_user: no user [$u]" >&2; return 0; }
  [[ $uid =~ ^[0-9]+$ ]] && [ "$uid" -ge 1000 ] && [ "$uid" -lt 60000 ] || { echo "safe_kill_user: refused uid [$uid] of [$u]" >&2; return 0; }
  pkill -u "$uid" 2>/dev/null
  return 0
}
