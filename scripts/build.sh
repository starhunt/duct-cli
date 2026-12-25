#!/bin/sh
set -eu

target=dist/duct-macos
if [ "${1:-}" = "--install" ]; then
  target="$HOME/.duct-cli/duct-cli"
fi

# Build on a fresh inode so macOS never sees an in-place signature change.
mkdir -p "$(dirname "$target")"
tmp=$(mktemp -d "$(dirname "$target")/.duct-build.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
bun build ./src/cli.ts --compile --outfile "$tmp/duct"
chmod 755 "$tmp/duct"
if [ "$(uname -s)" = Darwin ]; then
  codesign --force --sign - "$tmp/duct"
  codesign --verify --strict "$tmp/duct"
fi
"$tmp/duct" --help >/dev/null
mv -f "$tmp/duct" "$target"
