#!/usr/bin/env bash
# ExecStart stand-in for aiws@<category> during blender-memory-test.sh: runs under the real unit (its user,
# hardening and memory cap). A node process stands in for the runner; then three Blender jobs.
set -u
out="$HOME/run/oom-test"; mkdir -p "$out"; rm -f "$out"/*
node -e "globalThis.b = Buffer.alloc(300 * 1048576, 1); setInterval(() => {}, 1000)" & echo $! > "$out/standin.pid"
sleep 2
job() { # name, MB, blender binary
  local expr="import time; x = b'\\x01' * ($2 * 1048576); time.sleep(3); print('allocated $2 MB')"
  local t=$(date +%s)
  "$3" --background --factory-startup --python-expr "$expr" > "$out/$1.log" 2>&1; echo $? > "$out/$1.code"
  echo $(( $(date +%s) - t )) > "$out/$1.secs"
}
job fits3g 3000 /opt/aiws-blender/bin/blender        # a real 3 GB job, through the wrapper the AIs use
job over-wrapped 4600 /opt/aiws-blender/bin/blender  # past the 4 GB cap, through the wrapper (oom_score_adj 1000)
job over-direct 4600 /opt/blender-5.3.1/blender      # past the cap, Blender started directly (no wrapper)
echo done > "$out/done"
wait
