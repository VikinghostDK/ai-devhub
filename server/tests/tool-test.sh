#!/usr/bin/env bash
# aiws-tool: what it says about each tool, and what it writes down in install.conf. The installers themselves are
# stand-ins (nothing is downloaded or installed); a throwaway install.
# Usage (root, from a checkout): bash server/tests/tool-test.sh [server-dir]
. "$(dirname "$0")/ops-lib.sh"
cp -r "$SRV" "$W/server"; T="$W/server/bin/aiws-tool"; mkdir "$W/bin"
says() { [ "$(jq -r --arg i "$1" '.[$i] | "\(.running) \(.ok)"' "$AIWS_VAR/tool-status.json")" = "$2" ] && jq -r --arg i "$1" '.[$i].message' "$AIWS_VAR/tool-status.json" | grep -q "$3"; }   # id "running ok" text
stub() { cat > "$1"; chmod 755 "$1"; }
stub "$W/server/update-cli.sh" <<'X'
[ "$1" = update ] || exit 2
t=$(date -u +%Y-%m-%dT%H:%M:%SZ); echo "{\"claude\":{\"result\":\"current\",\"at\":\"$t\"},\"codex\":{\"result\":\"$(cat "$OPS_W/codex")\",\"at\":\"$t\"}}" > "$AIWS_VAR/cli-status.json"
jq -r .programs.running "$AIWS_VAR/tool-status.json" > "$OPS_W/during"
X
echo switched > "$W/codex"; run "$T" programs && says programs "false true" 'up to date' && ok "programs: updated" || bad "programs"
[ "$(cat "$W/during")" = true ] && [ "$(stat -c %a "$AIWS_VAR/tool-status.json")" = 644 ] && ok "the status says that it runs, for everyone to read" || bad "running"
echo failed > "$W/codex"; run "$T" programs && bad "a failed program went unnoticed" || { says programs "false false" 'Not updated: codex' && ok "a program that failed is named" || bad "failed program"; }
stub "$W/server/update-cli.sh" <<<'echo "another update is running"'; sleep 1
run "$T" programs && bad "said it worked" || { says programs "false false" 'Another update' && ok "an update that is running already is no success" || bad "busy updater"; }
stub "$W/server/blender/install-blender.sh" <<<'exit 1'
run "$T" blender; says blender "false false" 'could not' && grep -qx BLENDER=no "$AIWS_ETC/install.conf" && ok "Blender failed: said, and not written down" || bad "blender failed"
stub "$W/server/blender/install-blender.sh" <<<'exit 0'
run "$T" blender && says blender "false true" installed && grep -qx BLENDER=yes "$AIWS_ETC/install.conf" && [ "$(grep -c = "$AIWS_ETC/install.conf")" = 5 ] && [ "$(stat -c %a "$AIWS_ETC/install.conf")" = 644 ] && ok "Blender installed: install.conf keeps it, and all else in it" || bad "blender"
stub "$W/server/craft/update-craft.sh" <<'X'
t=$(date -u +%Y-%m-%dT%H:%M:%SZ); echo "{\"photocraft\":{\"state\":\"updated\",\"version\":\"$(cat "$OPS_W/craft")\",\"at\":\"$t\"},\"cadcraft\":{\"state\":\"kept\",\"version\":\"\",\"at\":\"$t\"}}" > "$AIWS_VAR/craft-status.json"
X
: > "$W/craft"; run "$T" craft && bad "said it worked" || { says craft "false false" 'None of' && grep -qx CRAFT=no "$AIWS_ETC/install.conf" && ok "Craft: none installed, not written down" || bad "craft none"; }
echo 1.0.0 > "$W/craft"; run "$T" craft; says craft "false false" 'cadcraft' && grep -qx CRAFT=yes "$AIWS_ETC/install.conf" && [ -e "$W/up-aiws-craft-update.timer" ] && ok "Craft: one app is missing and named; the nightly update is on" || bad "craft"
stub "$W/bin/apt-get" <<<'#!/bin/sh
echo "$*" >> "$OPS_W/apt.log"'
(PATH="$W/bin:$PATH"; run "$T" documents) && says documents "false true" installed && grep -q 'install .*python3-openpyxl .*tesseract-ocr-dan .*unzip' "$W/apt.log" && ! grep -q '#' "$W/apt.log" && ok "documents: the packages of install.sh's list" || bad "documents"
[ "$(jq -r 'keys | join(" ")' "$AIWS_VAR/tool-status.json")" = "blender craft documents programs" ] && ok "each tool keeps its own line" || bad "status: $(cat "$AIWS_VAR/tool-status.json")"
for a in "" other "../x" "programs blender"; do run "$T" $a && bad "took: $a"; done; ok "no other id is taken"
stub "$W/server/blender/install-blender.sh" <<<'touch "$OPS_W/slow"; sleep 3'
"$T" blender >/dev/null 2>&1 & p=$!
for _ in $(seq 50); do [ -e "$W/slow" ] && break; sleep 0.1; done
run "$T" blender && bad "two ran together" || ok "the same tool does not run twice at once"
kill -TERM "$p"; wait "$p"; says blender "false false" interrupted && ok "one that is stopped says so" || bad "interrupted"
summary "tool tests"
