#!/usr/bin/env bash
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
app_root=$PI_CONSOLE_APP_ROOT
# Keep this path in step with mux/restore.lua's Rex restore argv.
if [ -f "$app_root/.pi-console-install" ] && [ "$(basename -- "$(dirname -- "$app_root")")" = versions ]; then
    app_root="$(dirname -- "$(dirname -- "$app_root")")/current"
fi

case "${REX_SERVER-}" in
    ''|local|unix:///*|/*) ;;
    *) printf 'Pi Console supports local Rex servers only.\n' >&2; exit 1 ;;
esac

# A server launched by Rex.app need not inherit the interactive shell's PATH.
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
if [ -n "${REX_BIN_DIR-}" ]; then
    rex=$REX_BIN_DIR/rex
elif command -v rex >/dev/null 2>&1; then
    rex=$(command -v rex)
else
    rex='/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'
fi

if [ "$1" = setup ]; then
    node "$script_dir/setup-config.mjs" "$app_root/rex/pi-console.lua" "$rex"
    args=(--autostart=false)
    if [ -n "${REX_SERVER-}" ]; then args+=(--server "$REX_SERVER"); fi
    exec "$rex" "${args[@]}" config reload
fi

exec nvim --headless -u NONE -i NONE -l "$script_dir/action.lua" "$rex" "$app_root/bin/pi-console" "$@"
