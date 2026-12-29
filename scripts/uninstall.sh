#!/usr/bin/env bash
# Remove the installed application. Settings, history and credentials stay.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && [ "$1" = --force ]; } || fail 'Usage: uninstall.sh [--force]'
install_root=${NVPI_INSTALL_DIR:-"${XDG_DATA_HOME:-$HOME/.local/share}/nvpi"}
bin_dir=${NVPI_BIN_DIR:-"$HOME/.local/bin"}
[ ! -L "$install_root" ] && [ -f "$install_root/.nvpi-install" ] && [ -x "$install_root/current/bin/nvpi" ] \
    || fail "No nvpi installation at $install_root"
install_lock="$install_root.install-lock"
mkdir -- "$install_lock" 2>/dev/null || fail "Installer already running or stale lock: $install_lock"
trap 'rmdir -- "$install_lock"' EXIT
# Active work refuses unless --force is given, before anything is removed.
"$install_root/current/bin/nvpi" server disable "$@"
if grep -qsF "$install_root/current/bin/nvpi" "$bin_dir/nvpi"; then rm -- "$bin_dir/nvpi"; fi
rm -rf -- "$install_root"
printf 'Removed nvpi. Settings, history and credentials were kept.\n'
