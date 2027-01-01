#!/usr/bin/env bash
# Regenerate README screenshots from a scripted, isolated demo environment.
#
# Pass a thread view name or `all` for service-free fixtures.
# With no arguments, start a private service, a scripted model endpoint and separate
# tmux servers under a throwaway HOME, drive real frontends through tmux, then
# render the screens and the web UI with Playwright. Your own service,
# threads, settings and tmux are not touched. See MAINTAINING.md.
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(CDPATH= cd -- "$here/../.." && pwd -P)
app=$(CDPATH= cd -- "${UBIPI_APP:-$repo}" && pwd -P)
out=${SCREENSHOT_OUT:-$repo/assets}
demo=${SCREENSHOT_ROOT:-/tmp/ubipi-demo}
model_port=${SCREENSHOT_MODEL_PORT:-18490}
service_port=${SCREENSHOT_SERVICE_PORT:-18443}
cols=${SCREENSHOT_COLS:-144}
rows=${SCREENSHOT_ROWS:-36}
tmux_conf=${SCREENSHOT_TMUX_CONF:-$here/tmux.conf}
marker=.ubipi-screenshots

[ -d "$here/node_modules/playwright" ] || {
    printf 'Missing screenshot dependencies. Run:\n  npm ci --prefix scripts/screenshots\n  npx --prefix scripts/screenshots playwright install chromium\n' >&2
    exit 1
}
if [ "$#" -gt 0 ]; then
    views=(regular question-picker thread-picker tree-view)
    if [ "$#" -eq 1 ] && [ "$1" = all ]; then set -- "${views[@]}"; fi
    for view in "$@"; do
        valid=no
        for name in "${views[@]}"; do
            if [ "$view" = "$name" ]; then valid=yes; break; fi
        done
        if [ "$valid" = no ]; then
            printf 'Expected all or a view: %s\n' "${views[*]}" >&2
            exit 2
        fi
    done
    node "$here/render.mjs" check
    mkdir -p "$out"
    work=$(mktemp -d "${TMPDIR:-/tmp}/ubipi-shots.XXXXXXXX")
    fixture_tmux() { tmux -S "$work/tmux" -f /dev/null "$@"; }
    cleanup_fixtures() {
        if [ -S "$work/tmux" ]; then fixture_tmux kill-server; fi
        rm -rf -- "$work"
    }
    trap cleanup_fixtures EXIT
    unset TMUX TMUX_PANE NVIM
    while read -r name; do unset "$name"; done < <(compgen -e | grep -E '^(UBI)?PI_')
    mkdir -p "$work/.config/ubipi"
    echo 'notifications: { default: disabled }' > "$work/.config/ubipi/config.yaml"
    source "$app/bin/env.sh"
    export XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
    export NVIM_APPNAME=$UBIPI_NVIM_APPNAME COLORTERM=truecolor
    # Wait for the requested content (including asynchronous fzf previews)
    # and a settled frame, not just a running Neovim process.
    frame_ready() {
        local expected
        [ -s "$work/$view.ready" ] || return 1
        fixture_tmux capture-pane -t "$view" -p > "$work/screen"
        while IFS= read -r expected; do
            grep -F -- "$expected" "$work/screen" >/dev/null || return 1
        done < "$work/$view.ready"
        fixture_tmux capture-pane -t "$view" -p -e -N > "$work/$view.ansi"
        sleep 0.2
        fixture_tmux capture-pane -t "$view" -p -e -N | cmp -s - "$work/$view.ansi"
    }
    for view in "$@"; do
        cols=${SCREENSHOT_COLS:-120} rows=${SCREENSHOT_ROWS:-38}
        if [ "$view" = regular ]; then cols=${SCREENSHOT_COLS:-100} rows=${SCREENSHOT_ROWS:-32}; fi
        printf '==> Capturing %s\n' "$view" >&2
        fixture_tmux start-server \; set-option -g status off \; set-option -g default-terminal tmux-256color \; \
            new-session -d -s "$view" -x "$cols" -y "$rows" -c "$work" \
            env HOME="$work" XDG_CONFIG_HOME="$work/.config" XDG_STATE_HOME="$work/state" XDG_CACHE_HOME="$work/cache" \
            TZ=UTC SCREENSHOT_VIEW="$view" nvim -i NONE -u "$here/fixture.lua"
        deadline=$((SECONDS + 20))
        until frame_ready; do
            if [ "$SECONDS" -ge "$deadline" ]; then
                printf 'Timed out waiting for %s\n' "$view" >&2
                fixture_tmux capture-pane -t "$view" -p >&2
                exit 1
            fi
            sleep 0.2
        done
        node "$here/render.mjs" terminal "$work/$view.ansi" "$out/$view.png" "$cols" "$rows"
    done
    exit 0
fi

[ -f "$app/server/dist/cli.js" ] && [ -d "$app/pi/node_modules" ] || {
    printf 'ubipi build missing in %s. Build it (see MAINTAINING.md) or set UBIPI_APP to an installed release.\n' "$app" >&2
    exit 1
}
if [ -e "$demo" ] && [ ! -e "$demo/$marker" ]; then
    printf 'Refusing to replace %s: it was not created by this script. Set SCREENSHOT_ROOT.\n' "$demo" >&2
    exit 1
fi
session=$(source "$app/bin/env.sh" && printf '%s' "$UBIPI_TMUX_SESSION")

# The demo HOME holds the service profile, Pi settings, frontend state and the
# example directory. Plugin data and caches stay real so Neovim starts offline.
real_home=$HOME
export XDG_DATA_HOME=${XDG_DATA_HOME:-$real_home/.local/share}
export XDG_CACHE_HOME=${XDG_CACHE_HOME:-$real_home/.cache}
export HOME=$demo XDG_CONFIG_HOME=$demo/.config XDG_STATE_HOME=$demo/.local/state
export COLORTERM=truecolor TERM=xterm-256color
# Running from inside ubipi exports PI_* and UBIPI_* variables. The service CLI
# reads PI_PROVIDER/PI_MODEL as the agent model, which does not exist in the
# demo and makes every thread fail, so drop them all.
unset TMUX TMUX_PANE NVIM $(compgen -e | grep -E '^(UBI)?PI_' || true)

launcher=(bash "$app/bin/ubipi")
demo_tmux() { tmux -L ubipi-demo -f "$tmux_conf" "$@"; }
shot_tmux() { tmux -L ubipi-shot -f /dev/null "$@"; }
scenario() { node "$here/scenario.mjs" "$@"; }
render() { (cd "$here" && HOME=$real_home node render.mjs "$@"); }
log() { printf '==> %s\n' "$*" >&2; }

model_pid=
cleanup() {
    shot_tmux kill-server 2>/dev/null || true
    demo_tmux kill-server 2>/dev/null || true
    "${launcher[@]}" server stop --force >/dev/null 2>&1 || true
    [ -z "$model_pid" ] || kill "$model_pid" 2>/dev/null || true
    pkill -f "fake-model.mjs .* $model_port\$" 2>/dev/null || true
}

# wait_for DESCRIPTION SECONDS COMMAND...
wait_for() {
    local description=$1 deadline=$((SECONDS + $2))
    shift 2
    until "$@"; do
        if [ "$SECONDS" -ge "$deadline" ]; then
            printf 'Timed out waiting for %s\n' "$description" >&2
            return 1
        fi
        sleep 0.5
    done
}
pane_has() { demo_tmux capture-pane -p -t "$1" | grep -qF -- "$2"; }
show_pane() {
    printf -- '--- Screen of the waiting pane:\n' >&2
    demo_tmux capture-pane -p -t "$1" | grep -v '^[[:space:]]*$' >&2 || true
}
# Neovim installs the frontend's plugins on first launch after asking for
# confirmation. Do not answer for the user; they live in the real data dir.
thread_ready() {
    if pane_has "$1" "These plugins will be installed"; then
        printf 'This ubipi build has not installed its Neovim plugins yet. Launch it once\n(%s), accept the plugin installation, quit, then rerun this script.\n' \
            "$app/bin/ubipi" >&2
        exit 1
    fi
    pane_has "$1" "Send a message to begin."
}
# The frontend refuses a submit while the thread is still starting and keeps
# the text in the input; an empty input makes C-s a no-op, so retrying is safe.
# Hidden windows do not redraw, so ask the service whether the prompt arrived.
accepted() { [ "$("${launcher[@]}" server status --json | scenario accepted)" -ge "$1" ]; }
submit() {
    local attempt
    for attempt in 1 2 3 4 5 6; do
        demo_tmux send-keys -t "$1" C-s
        if wait_for "the prompt in $2" 5 accepted "$3" 2>/dev/null; then return; fi
        log "Thread in $2 did not accept the prompt yet; submitting again"
    done
    printf 'The prompt in %s was never accepted.\n' "$2" >&2
    show_pane "$1"
    exit 1
}
screen_has() { shot_tmux capture-pane -p | grep -qF -- "$1"; }
titled_threads() { [ "$("${launcher[@]}" server status --json | scenario titled)" -ge "$1" ]; }
capture() {
    shot_tmux capture-pane -p -e -N > "$work/$1.ansi"
    render terminal "$work/$1.ansi" "$out/$1.png" "$cols" "$rows"
}

render check

# A previous run may have been interrupted or kept; stop it before reuse.
if [ -d "$demo" ]; then cleanup; fi
rm -rf -- "$demo"
if [ "${SCREENSHOT_KEEP-}" = 1 ]; then
    trap 'log "Kept the demo running: tmux -L ubipi-demo attach. The next run stops it."' EXIT
else
    trap cleanup EXIT
fi

log "Preparing demo home in $demo"
mkdir -p "$demo/.pi/agent" "$XDG_CONFIG_HOME/ubipi" "$demo/projects/ubipi/docs"
touch "$demo/$marker"
node -e '
const [scenario, port] = process.argv.slice(1);
const { model } = JSON.parse(require("fs").readFileSync(scenario, "utf8"));
console.log(JSON.stringify({ providers: { [model.provider]: { baseUrl: `http://127.0.0.1:${port}/v1`,
  api: "openai-completions", apiKey: "demo", models: [{ id: model.id, name: model.name, reasoning: true,
  input: ["text"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32000 }] } } }));
' "$here/scenario.json" "$model_port" > "$demo/.pi/agent/models.json"
node -e '
const { model } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
console.log(JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id, defaultThinkingLevel: "medium" }));
' "$here/scenario.json" > "$demo/.pi/agent/settings.json"
# No default /tmp write grant: the demo lives in /tmp, and file writes should
# ask for approval so a thread shows as Waiting.
cat > "$XDG_CONFIG_HOME/ubipi/config.yaml" <<'EOF'
notifications: { default: disabled }
server:
  webui:
    enabled: true
access-mode:
  write-paths: []
EOF
echo '.editor { height: 100vh; }' > "$demo/projects/ubipi/composer.css"
cp "$repo/nvim/lua/ubipi/history-picker.lua" "$demo/projects/ubipi/history-picker.lua"

log "Starting scripted model and service"
node "$here/fake-model.mjs" "$here/scenario.json" "$model_port" > "$demo/fake-model.log" 2>&1 &
model_pid=$!
sleep 0.5
kill -0 "$model_pid" 2>/dev/null || { printf 'Scripted model failed to start; is port %s in use?\n' "$model_port" >&2; exit 1; }
# The first start creates the network. Only a stopped service lets us add a host without pairing.
"${launcher[@]}" server start --port "$service_port" >/dev/null
"${launcher[@]}" server stop >/dev/null
scenario offline-host "$app" "$service_port"
"${launcher[@]}" server start --port "$service_port" >/dev/null

demo_tmux new-session -d -s main -x "$cols" -y "$rows" -n editor -c "$demo/projects/ubipi" \
    nvim --clean -c 'set number termguicolors' history-picker.lua
demo_tmux source-file "$app/tmux/ubipi.conf"
main_pane=$(demo_tmux display-message -p -t main '#{pane_id}')

count=0
while IFS=$'\t' read -r dir prompt; do
    log "Starting thread in $dir"
    if [ "$count" -eq 0 ]; then
        pane=$(demo_tmux new-session -d -P -F '#{pane_id}' -s "$session" -x "$cols" -y "$rows" -n 'New Thread' \
            -c "$demo/projects/$dir" "${launcher[@]}" --new)
    else
        pane=$(demo_tmux new-window -d -P -F '#{pane_id}' -t "=$session:" -n 'New Thread' \
            -c "$demo/projects/$dir" "${launcher[@]}" --new)
    fi
    # Same tab metadata as tmux/scripts/open-agents-window.sh.
    demo_tmux set-option -wo -t "$pane" @ubipi_tab "{\"pane\":\"$pane\",\"name\":\"New Thread\"}"
    wait_for "the new thread in $dir" 60 thread_ready "$pane" || { show_pane "$pane"; exit 1; }
    demo_tmux send-keys -t "$pane" i
    demo_tmux send-keys -t "$pane" -l -- "$prompt"
    demo_tmux send-keys -t "$pane" Escape
    count=$((count + 1))
    submit "$pane" "$dir" "$count"
done < <(scenario prompts)

log "Waiting for $count threads to get titles"
wait_for "thread titles" 120 titled_threads "$count" || {
    "${launcher[@]}" server status --json | scenario diagnose >&2
    printf 'Model requests received: %s. Service log: %s\n' "$(grep -c . "$demo/fake-model.log" || true)" \
        "$XDG_STATE_HOME/ubipi/service/service.log" >&2
    exit 1
}

log "Creating projects and asking a coordinator"
coordinator=$("${launcher[@]}" server status --json | scenario projects "$app")

# A detached outer tmux hosts the demo client, so capturing its pane records
# exactly what that client displays, including popups and the status line.
shot_tmux start-server \; set-option -g default-terminal tmux-256color \; \
    set-option -as terminal-features ',*:RGB' \; \
    new-session -d -x "$cols" -y "$rows" "env -u TMUX tmux -L ubipi-demo attach -t main"
wait_for "demo client" 10 bash -c '[ -n "$(tmux -L ubipi-demo list-clients -F x)" ]'
client=$(demo_tmux list-clients -F '#{client_name}' | head -n 1)
work=$demo/captures
mkdir -p "$work" "$out"

log "Capturing the project coordinator"
pane=$(demo_tmux new-window -P -F '#{pane_id}' -t main -c "$demo/projects/ubipi" "${launcher[@]}" --resume "$coordinator")
wait_for "the coordinator" 30 pane_has "$pane" "Safari on the laptop" || { show_pane "$pane"; exit 1; }
sleep 1
capture coordinator
demo_tmux select-window -t "$main_pane"

log "Capturing the sidebar"
demo_tmux run-shell "bash '$app/tmux/scripts/toggle-sidebar.sh' '$main_pane'"
wait_for "the sidebar" 30 screen_has "Web UI"
sleep 1
capture sidebar
demo_tmux run-shell "bash '$app/tmux/scripts/toggle-sidebar.sh' '$main_pane'"

log "Capturing the overview"
demo_tmux run-shell -b "bash '$app/tmux/scripts/open-agents-overview.sh' '$main_pane' '$client'"
wait_for "the overview" 30 screen_has "ubipi threads"
sleep 2
capture overview

HOME=$real_home UBIPI_APP="$app" bash "$here/screenshots.sh" all

log "Pairing the demo browser and capturing the WebUI"
IFS=$'\t' read -r _ title < <(scenario thread)
render web "https://127.0.0.1:$service_port/" "$out" "$count" "$title" "$app" "$demo"
log "Wrote screenshots to $out"
