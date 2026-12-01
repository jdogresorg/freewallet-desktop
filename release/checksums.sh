#!/bin/bash

set -euo pipefail

if [[ $# -ne 1 || $1 != /* || ! -d $1 ]]; then
  printf 'Usage: %s <absolute release asset directory>\n' "$0" >&2
  exit 2
fi

asset_dir=$1
output=$asset_dir/checksums.txt
if [[ -e $output ]]; then
  printf 'Refusing to overwrite existing checksum file: %s\n' "$output" >&2
  exit 1
fi

assets=()
for asset in "$asset_dir"/*; do
  if [[ -f $asset && $asset != "$output" ]]; then
    assets+=("$asset")
  fi
done
if [[ ${#assets[@]} -eq 0 ]]; then
  printf 'No release assets found in %s\n' "$asset_dir" >&2
  exit 1
fi

for asset in "${assets[@]}"; do
  hash=$(shasum -a 256 "$asset" | awk '{print $1}')
  printf '%s  %s\n' "$hash" "$(basename "$asset")"
done | LC_ALL=C sort -k2 > "$output"

printf 'Wrote %s\n' "$output"
