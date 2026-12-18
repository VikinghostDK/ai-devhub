#!/usr/bin/env bash
# What MCP servers need on the AI server, besides Node (npx comes with it): uv and uvx, system-wide.
# Safe to run again: it does nothing when the pinned version is already there.
#
#   bash server/mcp/install-mcp.sh          (as root)
#
# uv comes from Astral's official GitHub release. The SHA-256 below is pinned here, and must also
# match the checksum file published with the release; either mismatch stops the install.
set -euo pipefail

UV_VERSION=0.13.17
UV_ASSET=uv-x86_64-unknown-linux-gnu.tar.gz
UV_SHA256=aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c
UV_URL=https://github.com/astral-sh/uv/releases/download/$UV_VERSION

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "only x86_64 is pinned here" >&2; exit 1; }

have() { [ -x /usr/local/bin/uv ] && [ -x /usr/local/bin/uvx ] && /usr/local/bin/uv --version 2>/dev/null | grep -q "^uv $UV_VERSION\b"; }

if have; then
  echo "uv $UV_VERSION already installed"
else
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --proto '=https' -o "$tmp/$UV_ASSET" "$UV_URL/$UV_ASSET"
  curl -fsSL --proto '=https' -o "$tmp/published.sha256" "$UV_URL/$UV_ASSET.sha256"
  got=$(sha256sum "$tmp/$UV_ASSET" | cut -d' ' -f1)
  published=$(cut -d' ' -f1 "$tmp/published.sha256")
  [ "$got" = "$UV_SHA256" ] || { echo "uv: checksum $got is not the pinned $UV_SHA256" >&2; exit 1; }
  [ "$got" = "$published" ] || { echo "uv: checksum $got is not the published $published" >&2; exit 1; }
  tar -xzf "$tmp/$UV_ASSET" -C "$tmp"
  for b in uv uvx; do install -o root -g root -m 0755 "$tmp/${UV_ASSET%.tar.gz}/$b" "/usr/local/bin/$b"; done
  have || { echo "uv did not install" >&2; exit 1; }
  echo "uv $UV_VERSION installed in /usr/local/bin (sha256 $got)"
fi

# Node and npx come from the main install; MCP servers started with npx need both.
for b in node npx; do command -v "$b" >/dev/null || echo "warning: $b is missing; install.sh installs Node" >&2; done
