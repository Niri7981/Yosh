#!/bin/bash
set -euo pipefail

# A separate stdio runtime for Commerce Dev. Neither the Pay Dev app nor Stable copies it.
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || fail 'Commerce Dev delivery requires macOS arm64.'
root="$(cd "$(dirname "$0")/.." && pwd -P)"
esbuild="$root/node_modules/.bin/esbuild"
[[ -x "$esbuild" ]] || fail 'Install the locked Yosh build dependencies first.'

node_version=24.21.0
node_directory="node-v$node_version-darwin-arm64"
archive="${YOSH_PAY_NODE_ARCHIVE:-$root/build.noindex/node-runtime/$node_directory.tar.xz}"
[[ -f "$archive" ]] || fail 'Provide the official Node 24.21.0 darwin-arm64 archive via YOSH_PAY_NODE_ARCHIVE.'
expected_hash=6239d4cf92d864487ec8cd3615038f7b67e7f58b77b21cd2f09ea9fbd68065fe
actual_hash="$(/usr/bin/shasum -a 256 "$archive" | /usr/bin/awk '{print $1}')"
[[ "$actual_hash" == "$expected_hash" ]] || fail 'Official Node archive checksum mismatch.'

output="$root/build.noindex/commerce-dev-delivery"
mkdir -p "$output"
[[ ! -L "$output" ]] || fail 'Refusing a symlink delivery directory.'
staging="$(mktemp -d "$output/.build.XXXXXXXX")"
trap 'rm -r "$staging"' EXIT
/usr/bin/tar -xJf "$archive" -C "$staging" --strip-components 2 "$node_directory/bin/node"
/usr/bin/tar -xJf "$archive" -C "$staging" --strip-components 1 "$node_directory/LICENSE"
mv "$staging/LICENSE" "$staging/Node-LICENSE"
for entry in product-checkout-mcp product-checkout-owner; do
  "$esbuild" "$root/scripts/$entry.ts" --bundle --platform=node --target=node24 --format=cjs --outfile="$staging/$entry.cjs"
done
cp "$root/scripts/enable-product-checkout.py" "$staging/enable-product-checkout.py"
for asset in node Node-LICENSE product-checkout-mcp.cjs product-checkout-owner.cjs enable-product-checkout.py; do
  [[ ! -d "$output/$asset" ]] || fail "Invalid Commerce Dev output path: $asset"
  mv -f "$staging/$asset" "$output/$asset"
done
printf 'Commerce Dev runtime: %s\n' "$output"
