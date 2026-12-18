#!/usr/bin/env bash
# Headless Blender and its MCP server for the AIs, on the AI server. Safe to run again: each part is
# skipped when what is installed already matches the pins below.
#
#   bash server/blender/install-blender.sh        (as root, from a copy of the repository)
#
# Installs
#   /opt/blender-5.3.1      the official Linux build from download.blender.org; SHA-256 pinned here and
#                           checked against the checksum file Blender publishes with the release
#   /opt/aiws-blender       blender-mcp 1.0.3 (Blender Lab) at a pinned commit, in a venv whose
#                           dependencies are pinned by hash (requirements.lock), plus
#                           bin/aiws-blender-mcp (the MCP server the AIs start) and bin/blender (BLENDER_PATH:
#                           one job at a time, time and CPU limits). Owned by root, read-only for everyone else.
#   apt                     python3-venv, git, and the X11/GL libraries the official build links against
#                           (it renders without a display; EEVEE uses Mesa's software OpenGL)
set -euo pipefail

BLENDER_VERSION=5.3.1
BLENDER_ASSET=blender-$BLENDER_VERSION-linux-x64.tar.xz
BLENDER_SHA256=32949925325bb85ee4273ea4c05841aa7abad81c5549c1543409f6824bc182fe
BLENDER_URL=https://download.blender.org/release/Blender${BLENDER_VERSION%.*}
BLENDER_DIR=/opt/blender-$BLENDER_VERSION

BLMCP_REPO=https://projects.blender.org/lab/blender_mcp.git
BLMCP_COMMIT=2cea8d566dde07fbac28a61d698909d69724e853   # tag v1.0.3
AIWS=/opt/aiws-blender

HERE=$(cd "$(dirname "$0")" && pwd)
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "only x86_64 is pinned here" >&2; exit 1; }
for f in requirements.lock aiws-blender-mcp.py blender-wrap.py; do [ -f "$HERE/$f" ] || { echo "missing $HERE/$f" >&2; exit 1; }; done

# ---- packages ---------------------------------------------------------------------------------
PKGS="ca-certificates curl xz-utils git python3-venv libsm6 libice6 libx11-6 libxext6 libxfixes3 libxi6
  libxkbcommon0 libxrender1 libxxf86vm1 libgl1 libegl1 libgl1-mesa-dri libegl-mesa0"
missing=$(for p in $PKGS; do dpkg -s "$p" >/dev/null 2>&1 || echo "$p"; done)
if [ -n "$missing" ]; then
  echo "apt: installing" $missing
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $missing >/dev/null
fi

# ---- Blender ----------------------------------------------------------------------------------
if [ -f "$BLENDER_DIR/.aiws-sha256" ] && [ "$(cat "$BLENDER_DIR/.aiws-sha256")" = "$BLENDER_SHA256" ] && [ -x "$BLENDER_DIR/blender" ]; then
  echo "Blender $BLENDER_VERSION already installed"
else
  tmp=$(mktemp -d /opt/.blender-dl.XXXXXX); trap 'rm -rf "$tmp"' EXIT
  echo "Blender: downloading $BLENDER_ASSET"
  curl -fsSL --proto '=https' -o "$tmp/$BLENDER_ASSET" "$BLENDER_URL/$BLENDER_ASSET"
  curl -fsSL --proto '=https' -o "$tmp/published.sha256" "$BLENDER_URL/blender-$BLENDER_VERSION.sha256"
  got=$(sha256sum "$tmp/$BLENDER_ASSET" | cut -d' ' -f1)
  published=$(awk -v f="$BLENDER_ASSET" '$2 == f {print $1}' "$tmp/published.sha256")
  [ "$got" = "$BLENDER_SHA256" ] || { echo "Blender: checksum $got is not the pinned $BLENDER_SHA256" >&2; exit 1; }
  [ "$got" = "$published" ] || { echo "Blender: checksum $got is not the published '$published'" >&2; exit 1; }
  mkdir "$tmp/x"
  tar -xJf "$tmp/$BLENDER_ASSET" -C "$tmp/x" --strip-components=1 --no-same-owner
  echo "$BLENDER_SHA256" > "$tmp/x/.aiws-sha256"
  chown -R root:root "$tmp/x"; chmod -R go-w,a+rX "$tmp/x"
  rm -rf "$BLENDER_DIR.old"; [ -e "$BLENDER_DIR" ] && mv "$BLENDER_DIR" "$BLENDER_DIR.old"
  mv "$tmp/x" "$BLENDER_DIR"; rm -rf "$BLENDER_DIR.old"
  rm -rf "$tmp"; trap - EXIT
  echo "Blender $BLENDER_VERSION installed in $BLENDER_DIR (sha256 $got)"
fi
"$BLENDER_DIR/blender" --version 2>/dev/null | head -1 | grep -q "^Blender $BLENDER_VERSION" || { echo "Blender does not start" >&2; exit 1; }

# ---- blender-mcp ------------------------------------------------------------------------------
stamp=$( { echo "$BLMCP_COMMIT $BLENDER_VERSION"; cat "$HERE/requirements.lock" "$HERE/aiws-blender-mcp.py" "$HERE/blender-wrap.py"; } | sha256sum | cut -d' ' -f1)
if [ -f "$AIWS/.aiws-stamp" ] && [ "$(cat "$AIWS/.aiws-stamp")" = "$stamp" ]; then
  echo "blender-mcp already installed in $AIWS"
else
  new=$AIWS.new; rm -rf "$new"; mkdir -p "$new/bin"
  python3 -m venv "$new/venv"
  "$new/venv/bin/python" -m pip install -q --disable-pip-version-check --no-deps --only-binary=:all: --require-hashes -r "$HERE/requirements.lock"
  src=$(mktemp -d); git -c advice.detachedHead=false clone -q "$BLMCP_REPO" "$src/r"
  git -C "$src/r" checkout -q "$BLMCP_COMMIT"
  [ "$(git -C "$src/r" rev-parse HEAD)" = "$BLMCP_COMMIT" ] || { echo "blender-mcp: wrong commit" >&2; exit 1; }
  site=$("$new/venv/bin/python" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')
  cp -r "$src/r/mcp/blmcp" "$site/blmcp"    # pure Python; started by bin/aiws-blender-mcp, so no entry point is needed
  rm -rf "$src"
  "$new/venv/bin/python" -m pip uninstall -q -y pip >/dev/null 2>&1 || true   # nothing installs into it later
  install -m 0755 "$HERE/aiws-blender-mcp.py" "$new/bin/aiws-blender-mcp"
  sed "s|@BLENDER@|$BLENDER_DIR/blender|" "$HERE/blender-wrap.py" > "$new/bin/blender"; chmod 0755 "$new/bin/blender"
  install -m 0644 "$HERE/requirements.lock" "$new/requirements.lock"
  printf 'blender-mcp %s (commit %s)\nBlender %s (sha256 %s)\n' 1.0.3 "$BLMCP_COMMIT" "$BLENDER_VERSION" "$BLENDER_SHA256" > "$new/VERSIONS"
  : > "$new/lock"; chmod 0644 "$new/lock"
  echo "$stamp" > "$new/.aiws-stamp"
  find "$new" -name __pycache__ -prune -exec rm -rf {} +
  "$new/venv/bin/python" -I -m compileall -q "$site" >/dev/null 2>&1 || true
  chown -R root:root "$new"; chmod -R go-w,a+rX "$new"
  # The venv's paths are relative to its python, so it survives the rename.
  rm -rf "$AIWS.old"; [ -e "$AIWS" ] && mv "$AIWS" "$AIWS.old"
  mv "$new" "$AIWS"; rm -rf "$AIWS.old"
  echo "blender-mcp installed in $AIWS"
fi

# ---- quick check ------------------------------------------------------------------------------
"$AIWS/venv/bin/python" -I -c 'import blmcp, mcp, yaml, docutils' || { echo "blender-mcp's Python packages do not import" >&2; exit 1; }
out=$(cd /tmp && timeout 120 "$AIWS/bin/blender" --background --python-expr 'import bpy; print("AIWS-OK", bpy.app.version_string)' 2>&1) || true
echo "$out" | grep -q "^AIWS-OK $BLENDER_VERSION" || { echo "the Blender wrapper does not run Blender:" >&2; echo "$out" | tail -5 >&2; exit 1; }
echo "check: Blender $BLENDER_VERSION runs headless through $AIWS/bin/blender"
