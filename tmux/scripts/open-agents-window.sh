#!/usr/bin/env bash

set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    printf 'Usage: %s PANE_ID [CLIENT_NAME]\n' "${0##*/}" >&2
    exit 2
fi

pane_id=$1
client_name=${2-}
script_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$script_dir/../../bin/env.sh"
repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd -P)
launcher="$repo_root/bin/ubipi"
current_path=$(tmux display-message -p -t "$pane_id" '#{pane_current_path}')
current_session=$(tmux display-message -p -t "$pane_id" '#{session_name}')
socket=$(tmux display-message -p -t "$pane_id" '#{socket_path}')

# Ensure the agents session exists without changing the current view.
bash "$script_dir/open-agents-overview.sh" --ensure "$pane_id" "$client_name" >/dev/null
thread=$(tmux new-window -P -F $'#{pane_id}\t#{pane_pid}' -t "=$UBIPI_TMUX_SESSION:" -n 'New Thread' -c "$current_path" bash "$launcher" --new)
IFS=$'\t' read -r thread_pane thread_pid <<< "$thread"
# Launcher-created windows follow the Pi title until manually renamed.
tmux set-option -wqo -t "$thread_pane" @ubipi_tab "{\"pane\":\"$thread_pane\",\"name\":\"New Thread\"}"
if ! nvim --headless -u NONE -i NONE -l "$script_dir/registry.lua" reserve "$socket" "$thread_pane" "$thread_pid" thread "$current_path"; then
    printf 'ubipi: thread opened, but could not reserve pane %s\n' "$thread_pane" >&2
fi

if [ "$current_session" != "$UBIPI_TMUX_SESSION" ]; then
    exec bash "$script_dir/attach-agents.sh" "$pane_id" "$client_name"
fi
