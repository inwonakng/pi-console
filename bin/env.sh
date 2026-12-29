#!/usr/bin/env bash
# Shared by the frontend and multiplexer helpers. Never source settings
# or installation markers as shell code.

ubipi_bin=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
export UBIPI_APP_ROOT=$(dirname -- "$ubipi_bin")
ubipi_marker="$UBIPI_APP_ROOT/.ubipi-install"
export UBIPI_NVIM_APPNAME=ubipi-nvim
export UBIPI_TMUX_SESSION=ubipi
# The channel only labels the build and selects its update source.
export UBIPI_CHANNEL=dev
export UBIPI_INSTALL_MODE=full
export UBIPI_BUILD_REF=checkout
export UBIPI_BUILD_DIRTY=0
# Helpers need installation identity, not an inherited or freshly queried
# checkout snapshot. Launchers fill this in immediately before startup.
export UBIPI_BUILD_COMMIT=
if [ -f "$ubipi_marker" ]; then
    ubipi_field() { awk -v key="$1" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$ubipi_marker"; }
    UBIPI_INSTALL_MODE=$(ubipi_field mode)
    UBIPI_CHANNEL=$(ubipi_field channel)
    # An older updater can install new code with the previous channel name.
    if [ "$UBIPI_CHANNEL" = nightly ]; then UBIPI_CHANNEL=dev; fi
    case "$UBIPI_INSTALL_MODE:$UBIPI_CHANNEL" in
        full:stable|server-only:stable|full:dev|server-only:dev) ;;
        *) printf 'Invalid installation mode/channel in %s\n' "$ubipi_marker" >&2; return 1 ;;
    esac
    UBIPI_BUILD_REF=$(ubipi_field ref)
    UBIPI_BUILD_COMMIT=$(ubipi_field commit)
    case "$UBIPI_BUILD_COMMIT" in
        ''|*[!a-fA-F0-9]*) printf 'Invalid installation commit in %s\n' "$ubipi_marker" >&2; return 1 ;;
    esac
    if [ "$(ubipi_field dirty)" = 1 ]; then UBIPI_BUILD_DIRTY=1; fi
fi

ubipi_build_snapshot() {
    [ ! -f "$ubipi_marker" ] || return 0
    local changes
    UBIPI_BUILD_COMMIT=$(git -C "$UBIPI_APP_ROOT" rev-parse HEAD) || return
    changes=$(git -c core.fsmonitor=false --no-optional-locks -C "$UBIPI_APP_ROOT" status --porcelain) || return
    UBIPI_BUILD_DIRTY=0
    [ -z "$changes" ] || UBIPI_BUILD_DIRTY=1
}

ubipi_version() {
    printf 'Channel: %s\nMode: %s\nRef: %s\nCommit: %s\nDirty at startup: %s\nInstallation: %s\n' \
        "$UBIPI_CHANNEL" "$UBIPI_INSTALL_MODE" "$UBIPI_BUILD_REF" "$UBIPI_BUILD_COMMIT" \
        "$UBIPI_BUILD_DIRTY" "$UBIPI_APP_ROOT"
}
