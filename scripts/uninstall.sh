#!/usr/bin/env bash
# Remove the installed application. Settings, history and credentials stay.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && [ "$1" = --force ]; } || fail 'Usage: uninstall.sh [--force]'
install_root=${PI_CONSOLE_INSTALL_DIR:-"${XDG_DATA_HOME:-$HOME/.local/share}/pi-console"}
bin_dir=${PI_CONSOLE_BIN_DIR:-"$HOME/.local/bin"}
[ ! -L "$install_root" ] && [ -f "$install_root/.pi-console-install" ] && [ -x "$install_root/current/bin/pi-console" ] \
    || fail "No pi-console installation at $install_root"
install_lock="$install_root.install-lock"
mkdir -- "$install_lock" 2>/dev/null || fail "Installer already running or stale lock: $install_lock"
trap 'rmdir -- "$install_lock"' EXIT
# Active work refuses unless --force is given, before anything is removed.
"$install_root/current/bin/pi-console" server disable "$@"
if grep -qsF "$install_root/current/bin/pi-console" "$bin_dir/pi-console"; then rm -- "$bin_dir/pi-console"; fi
rm -rf -- "$install_root"
printf 'Removed pi-console. Settings, history and credentials were kept.\n'
