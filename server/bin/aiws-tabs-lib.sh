# Sourced by the server scripts: the tabs, as the registry /etc/aiws/tabs.json lists them (written only
# by aiws-tabd). Test overrides: AIWS_ETC, AIWS_NETNS_PREFIX, AIWS_USER_PREFIX.
AIWS_ETC=${AIWS_ETC:-/etc/aiws}
AIWS_USER_PREFIX=${AIWS_USER_PREFIX:-ai-}

# tabs_list: "id n" per tab, in the tabs' order. Entries that are not valid are left out; a registry that
# cannot be read at all is an error (status 1), so nothing is ever rebuilt from a broken one. No registry
# means no tabs.
tabs_list() {
  local reg="$AIWS_ETC/tabs.json" out id n
  [ -e "$reg" ] || [ -L "$reg" ] || return 0
  if [ -L "$reg" ] || [ ! -f "$reg" ]; then echo "the tab registry $reg is not a plain file" >&2; return 1; fi
  out=$(jq -r '.tabs | sort_by(.order) | .[] | "\(.id) \(.n)"' "$reg" 2>/dev/null) || { echo "the tab registry $reg cannot be read" >&2; return 1; }
  while read -r id n; do
    [[ $id =~ ^[a-z][a-z0-9-]{1,23}$ ]] && [[ $n =~ ^[1-9][0-9]{0,2}$ ]] && [ "$n" -le 250 ] && echo "$id $n"
  done <<<"$out"
  return 0
}
# tab_n id: the tab's network number, or nothing (status 1) when the registry does not have it.
tab_n() {
  local list id n
  list=$(tabs_list) || return 1
  while read -r id n; do [ "$id" = "$1" ] && { echo "$n"; return 0; }; done <<<"$list"
  return 1
}
# tab_ifname id n: the host end of the tab's veth. Interface names have at most 15 characters, so a long
# id gets the tab's number instead (ids start with a letter, so the two kinds never meet).
tab_ifname() {
  local p=${AIWS_NETNS_PREFIX:-aiws-}
  if [ $(( ${#p} + ${#1} )) -le 15 ]; then echo "$p$1"; else echo "$p$2"; fi
}
# tab_setname id: the id as an nftables set name part (ids have "-", which set names do not).
tab_setname() { echo "${1//-/_}"; }
