#!/usr/bin/env bash
# Shared by the frontend and multiplexer helpers. Never source settings
# or installation markers as shell code.

pi_console_bin=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
export PI_CONSOLE_APP_ROOT=$(dirname -- "$pi_console_bin")
pi_console_marker="$PI_CONSOLE_APP_ROOT/.pi-console-install"
export PI_CONSOLE_NVIM_APPNAME=pi-console-nvim
export PI_CONSOLE_TMUX_SESSION=agents
# The channel only labels the build and selects its update source.
export PI_CONSOLE_CHANNEL=nightly
export PI_CONSOLE_INSTALL_MODE=full
export PI_CONSOLE_BUILD_REF=checkout
export PI_CONSOLE_BUILD_DIRTY=0
# Helpers need installation identity, not an inherited or freshly queried
# checkout snapshot. Launchers fill this in immediately before startup.
export PI_CONSOLE_BUILD_COMMIT=
if [ -f "$pi_console_marker" ]; then
    pi_console_field() { awk -v key="$1" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$pi_console_marker"; }
    PI_CONSOLE_INSTALL_MODE=$(pi_console_field mode)
    PI_CONSOLE_CHANNEL=$(pi_console_field channel)
    case "$PI_CONSOLE_INSTALL_MODE:$PI_CONSOLE_CHANNEL" in
        full:stable|server-only:stable|full:nightly|server-only:nightly) ;;
        *) printf 'Invalid installation mode/channel in %s\n' "$pi_console_marker" >&2; return 1 ;;
    esac
    PI_CONSOLE_BUILD_REF=$(pi_console_field ref)
    PI_CONSOLE_BUILD_COMMIT=$(pi_console_field commit)
    case "$PI_CONSOLE_BUILD_COMMIT" in
        ''|*[!a-fA-F0-9]*) printf 'Invalid installation commit in %s\n' "$pi_console_marker" >&2; return 1 ;;
    esac
    if [ "$(pi_console_field dirty)" = 1 ]; then PI_CONSOLE_BUILD_DIRTY=1; fi
fi

pi_console_build_snapshot() {
    [ ! -f "$pi_console_marker" ] || return 0
    local changes
    PI_CONSOLE_BUILD_COMMIT=$(git -C "$PI_CONSOLE_APP_ROOT" rev-parse HEAD) || return
    changes=$(git -c core.fsmonitor=false --no-optional-locks -C "$PI_CONSOLE_APP_ROOT" status --porcelain) || return
    PI_CONSOLE_BUILD_DIRTY=0
    [ -z "$changes" ] || PI_CONSOLE_BUILD_DIRTY=1
}

pi_console_version() {
    printf 'Channel: %s\nMode: %s\nRef: %s\nCommit: %s\nDirty at startup: %s\nInstallation: %s\n' \
        "$PI_CONSOLE_CHANNEL" "$PI_CONSOLE_INSTALL_MODE" "$PI_CONSOLE_BUILD_REF" "$PI_CONSOLE_BUILD_COMMIT" \
        "$PI_CONSOLE_BUILD_DIRTY" "$PI_CONSOLE_APP_ROOT"
}
