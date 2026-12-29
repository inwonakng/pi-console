#!/usr/bin/env bash
# Shared by the frontend and multiplexer helpers. Never source settings
# or installation markers as shell code.

nvpi_bin=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
export NVPI_APP_ROOT=$(dirname -- "$nvpi_bin")
nvpi_marker="$NVPI_APP_ROOT/.nvpi-install"
export NVPI_NVIM_APPNAME=nvpi-nvim
export NVPI_TMUX_SESSION=agents
# The channel only labels the build and selects its update source.
export NVPI_CHANNEL=nightly
export NVPI_INSTALL_MODE=full
export NVPI_BUILD_REF=checkout
export NVPI_BUILD_DIRTY=0
# Helpers need installation identity, not an inherited or freshly queried
# checkout snapshot. Launchers fill this in immediately before startup.
export NVPI_BUILD_COMMIT=
if [ -f "$nvpi_marker" ]; then
    nvpi_field() { awk -v key="$1" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$nvpi_marker"; }
    NVPI_INSTALL_MODE=$(nvpi_field mode)
    NVPI_CHANNEL=$(nvpi_field channel)
    case "$NVPI_INSTALL_MODE:$NVPI_CHANNEL" in
        full:stable|server-only:stable|full:nightly|server-only:nightly) ;;
        *) printf 'Invalid installation mode/channel in %s\n' "$nvpi_marker" >&2; return 1 ;;
    esac
    NVPI_BUILD_REF=$(nvpi_field ref)
    NVPI_BUILD_COMMIT=$(nvpi_field commit)
    case "$NVPI_BUILD_COMMIT" in
        ''|*[!a-fA-F0-9]*) printf 'Invalid installation commit in %s\n' "$nvpi_marker" >&2; return 1 ;;
    esac
    if [ "$(nvpi_field dirty)" = 1 ]; then NVPI_BUILD_DIRTY=1; fi
fi

nvpi_build_snapshot() {
    [ ! -f "$nvpi_marker" ] || return 0
    local changes
    NVPI_BUILD_COMMIT=$(git -C "$NVPI_APP_ROOT" rev-parse HEAD) || return
    changes=$(git -c core.fsmonitor=false --no-optional-locks -C "$NVPI_APP_ROOT" status --porcelain) || return
    NVPI_BUILD_DIRTY=0
    [ -z "$changes" ] || NVPI_BUILD_DIRTY=1
}

nvpi_version() {
    printf 'Channel: %s\nMode: %s\nRef: %s\nCommit: %s\nDirty at startup: %s\nInstallation: %s\n' \
        "$NVPI_CHANNEL" "$NVPI_INSTALL_MODE" "$NVPI_BUILD_REF" "$NVPI_BUILD_COMMIT" \
        "$NVPI_BUILD_DIRTY" "$NVPI_APP_ROOT"
}
