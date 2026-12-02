#!/usr/bin/env bash
# Install a shared copy of the headless browser for the full client.
set -euo pipefail
case "$(uname -s):$(uname -m)" in
    Linux:x86_64) platform=linux64 ;;
    Linux:aarch64|Linux:arm64) platform=linux-arm64 ;;
    Darwin:x86_64) platform=mac-x64 ;;
    Darwin:arm64) platform=mac-arm64 ;;
    *) exit 0 ;;
esac
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
version=$(<"$root/nvim/scripts/chrome-headless-shell-version")
archive=chrome-headless-shell-$platform
shared="${XDG_DATA_HOME:-$HOME/.local/share}/pi-console-shared/chrome-headless-shell/$version"
[ ! -x "$shared/$archive/chrome-headless-shell" ] || exit 0
mkdir -p -- "$shared"
staging=$(mktemp -d "$shared/.download.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
curl -fsSL --retry 3 --retry-all-errors "https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/$archive.zip" -o "$staging/chrome.zip"
unzip -q "$staging/chrome.zip" -d "$staging"
[ -x "$staging/$archive/chrome-headless-shell" ]
# Stable and dev can install concurrently. Publish atomically beside the staging dir.
node - "$staging/$archive" "$shared/$archive" <<'NODE'
const { accessSync, constants, renameSync } = require('node:fs');
try { renameSync(process.argv[2], process.argv[3]); }
catch (error) {
  if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  accessSync(`${process.argv[3]}/chrome-headless-shell`, constants.X_OK);
}
NODE
