#!/usr/bin/env bash
set -eu

repository=https://github.com/inwonakng/pi-console.git
releases_api=https://api.github.com/repos/inwonakng/pi-console/releases/latest
install_root=${PI_CONSOLE_INSTALL_DIR:-"${XDG_DATA_HOME:-$HOME/.local/share}/pi-console"}
bin_dir=${PI_CONSOLE_BIN_DIR:-"$HOME/.local/bin"}
install_root=${install_root%/}
bin_dir=${bin_dir%/}
requested_version=
nightly=no
requested_mode=
install_progress() {
    local percent=$1 label=$2 bar= i=0
    while [ "$i" -lt 20 ]; do
        if [ "$i" -lt "$((percent / 5))" ]; then bar="$bar#"; else bar="$bar."; fi
        i=$((i + 1))
    done
    if [ "$install_tty" = yes ]; then
        printf '\r\033[K%s[%s] %3d%%%s %s' "$install_color" "$bar" "$percent" "$install_reset" "$label" >&3
    fi
}

install_finish() {
    local status=$1
    if [ "$install_tty" = yes ]; then printf '\r\033[K' >&3; fi
    if [ "$status" -ne 0 ]; then
        printf '%sInstallation failed (exit %s).%s\n\nRecent output:\n' "$install_error" "$status" "$install_reset" >&3
        tail -n 40 "$install_log" >&3
        printf '\nFull installation log: %s\n' "$install_log" >&3
    else
        rm -f -- "$install_log"
        exec 1>&4 2>&3
        local success= bold= reset= hash=
        if [ -t 1 ] && [ "${TERM:-}" != dumb ] && [ -z "${NO_COLOR:-}" ]; then
            success=$'\033[32m' bold=$'\033[1m' reset=$'\033[0m'
        fi
        hash=${install_snapshot%%-*}
        printf '%sInstallation successful.%s\n' "$success" "$reset"
        printf '  Snapshot: %s%s%s%s\n' "$bold" "$hash" "$reset" "${install_snapshot#"$hash"}"
    fi
    exit "$status"
}

install_start() {
    exec 3>&2 4>&1
    install_log=$(mktemp "${TMPDIR:-/tmp}/pi-console-install-log.XXXXXX")
    install_tty=no
    if [ -t 3 ] && [ "${TERM:-}" != dumb ]; then install_tty=yes; fi
    install_color= install_error= install_reset=
    if [ "$install_tty" = yes ] && [ -z "${NO_COLOR:-}" ]; then
        install_color=$'\033[36m' install_error=$'\033[31m' install_reset=$'\033[0m'
    fi
    trap 'install_finish "$?"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    exec >"$install_log" 2>&1
    install_progress 0 'Checking installation'
}

install_complete() {
    # Report success from the EXIT trap, after cleanup has also succeeded.
    install_snapshot=$1
}

fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
    printf '%s\n' 'Usage: install.sh [--full | --server-only] [--version VERSION | --nightly]' >&2
    printf '%s\n' 'Installs the latest published GitHub Release, or with --nightly this checkout and its local changes.' >&2
    exit "${1:-2}"
}
while [ "$#" -gt 0 ]; do
    case "$1" in
        --version)
            [ "$#" -ge 2 ] && [ -n "$2" ] && [ -z "$requested_version" ] || usage
            requested_version=$2
            shift 2 ;;
        --nightly) nightly=yes; shift ;;
        --full|--server-only)
            [ -z "$requested_mode" ] || fail 'Use only one installation mode flag.'
            if [ "$1" = --full ]; then requested_mode=full; else requested_mode=server-only; fi
            shift ;;
        -h|--help) usage 0 ;;
        *) usage ;;
    esac
done
[ "$nightly" = no ] || [ -z "$requested_version" ] || fail 'Use either --version or --nightly.'
checkout=
if [ "$nightly" = yes ]; then
    checkout=${PI_CONSOLE_UPDATE_CHECKOUT-}
    if [ -z "$checkout" ]; then
        [ -n "${BASH_SOURCE[0]:-}" ] || fail 'Run --nightly from a checkout: scripts/install.sh --nightly'
        checkout=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
    fi
    [ "$(git -C "$checkout" rev-parse --show-toplevel)" = "$checkout" ] || fail "Not a pi-console checkout: $checkout"
fi

# This installer is intentionally self-contained so it can be piped to bash.
validate_directory() {
    case "$1" in
        ''|/|"$HOME"|*/../*|*/..|*/./*|*/.|*//*|*$'\n'*|*$'\r'*) fail "Unsafe directory: $1" ;;
        /*) ;;
        *) fail "Directory must be absolute: $1" ;;
    esac
    [ ! -L "$1" ] || fail "Refusing symlink directory: $1"
    [ ! -e "$1" ] || [ -d "$1" ] || fail "Not a directory: $1"
}
value() { awk -v key="$2" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$1"; }
valid_commit() {
    [ "${#1}" -eq 40 ] || return 1
    case "$1" in *[!0-9a-f]*) return 1 ;; esac
}
valid_release() { [[ "$1" =~ ^[0-9a-f]{40}-(full|server-only)-[a-zA-Z0-9]{6}$ ]]; }
install_start
validate_directory "$install_root"
validate_directory "$bin_dir"
[ "$install_root" != "$bin_dir" ] || fail 'Application and command directories must differ.'
case "$bin_dir/" in "$install_root/"*) fail 'Command directory must be outside the application directory.' ;; esac

# Serialize selection/build/activation, including mode discovery. No service is stopped.
mkdir -p "$(dirname -- "$install_root")"
install_lock="$install_root.install-lock"
mkdir -- "$install_lock" 2>/dev/null || fail "Installer already running or stale lock: $install_lock (remove only after confirming no installer is running)."
trap 'status=$?; rmdir -- "$install_lock" || status=$?; install_finish "$status"' EXIT
mode=$requested_mode
marker="$install_root/.pi-console-install"
if [ -d "$install_root" ]; then
    [ ! -L "$marker" ] && [ -f "$marker" ] && [ "$(value "$marker" layout)" = versioned ] \
        || fail "Refusing an unowned installation directory: $install_root"
    [ ! -L "$install_root/versions" ] && [ -d "$install_root/versions" ] || fail 'Invalid versions directory.'
    if [ -L "$install_root/current" ]; then
        link=$(readlink "$install_root/current")
        case "$link" in versions/*) valid_release "${link#versions/}" || fail 'Invalid current link.' ;; *) fail 'Unmanaged current link.' ;; esac
        selected="$install_root/$link"
        [ ! -L "$selected" ] && [ -d "$selected" ] \
            && [ ! -L "$selected/.pi-console-install" ] && [ -f "$selected/.pi-console-install" ] \
            || fail 'Invalid selected runtime.'
        mode=${mode:-$(value "$selected/.pi-console-install" mode)}
    elif [ -e "$install_root/current" ]; then
        fail "Refusing unmanaged path: $install_root/current"
    fi
fi

mode=${mode:-full}
case "$mode" in full|server-only) ;; *) fail "Unknown installation mode: $mode" ;; esac
install_progress 10 'Checking prerequisites'
missing=
required_commands='curl git node npm openssl realpath rg tar'
if [ "$mode" = full ]; then
    required_commands="$required_commands nvim fzf cargo cc tree-sitter unzip"
    if ! command -v tmux >/dev/null 2>&1 && ! command -v rex >/dev/null 2>&1 \
        && [ ! -x '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex' ]; then
        fail 'Full installation requires tmux or Rex. Install one and retry, or use --server-only for a headless installation.'
    fi
fi
if [ "$(uname -s)" = Linux ]; then required_commands="$required_commands bwrap socat"; fi
for command in $required_commands; do
    if ! command -v "$command" >/dev/null 2>&1; then missing="$missing $command"; fi
done
[ -z "$missing" ] || fail "Missing required commands:$missing. Install them and retry; full mode requires tree-sitter CLI >=0.26.1 (not the npm package). Use --server-only only for a headless installation."
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' \
    || fail 'Node.js 22.19.0 or newer is required. Update Node.js and retry.'
node - "$mode" <<'NODE'
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const scratch = mkdtempSync(join(tmpdir(), "pi-console-prerequisites-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const run = (bin, args, input) => execFileSync(bin, args, { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
function version(bin, minimum, pattern) {
  const output = run(bin, ["--version"]);
  const match = output.match(pattern);
  const actual = match?.slice(1, 4).map(Number);
  if (!actual || actual.reduce((result, part, i) => result || Math.sign(part - minimum[i]), 0) < 0)
    throw new Error(bin + " >=" + minimum.join(".") + " is required; found " + output.split("\n")[0] + ". Upgrade it and retry.");
}
try {
  version("git", [2, 45, 0], /^git version (\d+)\.(\d+)\.(\d+)/);
  try {
    run("git", ["init", "--bare", "--quiet", scratch]);
    const tree = run("git", ["-C", scratch, "mktree"], "");
    run("git", ["-C", scratch, "merge-tree", "--write-tree", "--merge-base=" + tree, tree, tree]);
  } catch (error) {
    throw new Error("Git must support merge-tree --write-tree --merge-base with raw tree operands (Git >=2.45.0). Select a supported Git executable and retry. " + (error.stderr || error.message));
  }
  if (process.argv[2] === "full") {
    version("nvim", [0, 12, 0], /^NVIM v(\d+)\.(\d+)\.(\d+)/);
    version("tree-sitter", [0, 26, 1], /^tree-sitter (\d+)\.(\d+)\.(\d+)/);
    run("tree-sitter", ["generate", "--help"]);
    run("tree-sitter", ["build", "--help"]);
    env.NVIM_LOG_FILE = join(scratch, "nvim.log");
    try {
      run("nvim", ["--headless", "-u", "NONE", "-i", "NONE", "--noplugin", "-n", "-c",
        'lua vim.defer_fn(function() vim.cmd("cquit 1") end, 10000); local ok, err = pcall(function() assert(vim.fn.has("nvim-0.12") == 1, "Neovim >=0.12.0 required"); assert(type(vim.pack) == "table" and type(vim.pack.add) == "function", "vim.pack.add required"); assert(vim.treesitter.language_version >= 13, "Tree-sitter runtime ABI >=13 required") end); if not ok then vim.api.nvim_err_writeln(tostring(err)); vim.cmd("cquit 1") else vim.cmd("qa!") end']);
    } catch (error) {
      throw new Error("Full installation requires Neovim >=0.12.0 with vim.pack.add and Tree-sitter runtime ABI >=13. Upgrade Neovim and retry. " + (error.stderr || error.message));
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { rmSync(scratch, { recursive: true, force: true }); }
NODE
mkdir -p "$bin_dir"
staging=$(mktemp -d "$(dirname -- "$install_root")/.pi-console-install.XXXXXX")
trap 'status=$?; rm -rf -- "$staging" && rmdir -- "$install_lock" || status=$?; install_finish "$status"' EXIT
source_dir="$staging/source"

# Preflight the command before downloads.
printf '#!/usr/bin/env bash\n# Managed by the pi-console installer.\nexec %q "$@"\n' "$install_root/current/bin/pi-console" >"$staging/pi-console"
chmod 755 "$staging/pi-console"
path="$bin_dir/pi-console"
if [ -e "$path" ] || [ -L "$path" ]; then
    [ ! -L "$path" ] && [ -f "$path" ] && cmp -s "$path" "$staging/pi-console" \
        || fail "Refusing to replace an unrelated command: $path"
fi

dirty=0
if [ "$nightly" = yes ]; then
    install_ref=checkout
    commit=$(git -C "$checkout" rev-parse HEAD)
    valid_commit "$commit" || fail 'Invalid checkout commit.'
    changes=$(git --no-optional-locks -C "$checkout" status --porcelain)
    [ -z "$changes" ] || dirty=1
    install_progress 30 'Copying checkout snapshot'
    mkdir "$source_dir"
    if [ -n "${PI_CONSOLE_UPDATE_COMMIT-}" ]; then
        [ "$commit" = "$PI_CONSOLE_UPDATE_COMMIT" ] && [ "$dirty" = 0 ] || fail 'Checkout changed during update.'
        # Use only the pushed tree, never ignored files or edits made while copying.
        git -C "$checkout" archive -o "$staging/source.tar" "$commit" bin nvim pi server tmux rex scripts web
    else
        tar -C "$checkout" --exclude=node_modules --exclude=dist --exclude=.DS_Store \
            -cf "$staging/source.tar" bin nvim pi server tmux rex scripts web
    fi
    tar -C "$source_dir" -xf "$staging/source.tar"
else
    install_progress 20 'Selecting release'
    if [ -n "$requested_version" ]; then
        case "$requested_version" in v*) install_ref=$requested_version ;; *) install_ref="v$requested_version" ;; esac
    else
        http_status=$(curl -sS -L -o "$staging/release.json" -w '%{http_code}' "$releases_api") \
            || fail 'Could not fetch the latest GitHub Release.'
        [ "$http_status" = 200 ] || fail "No latest GitHub Release is available (HTTP $http_status); select --version."
        install_ref=$(node - "$staging/release.json" <<'NODE'
const release = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
if (release.draft || release.prerelease || typeof release.tag_name !== "string" || !release.tag_name) process.exit(1);
process.stdout.write(release.tag_name);
NODE
        ) || fail 'Invalid latest-release response.'
    fi
    case "$install_ref" in ''|-*|*$'\n'*|*$'\r'*) fail 'Invalid installation ref.' ;; esac
    git check-ref-format --branch "$install_ref" >/dev/null || fail 'Invalid branch or tag name.'
    install_progress 30 "Downloading $install_ref"
    git clone --quiet --depth 1 --branch "$install_ref" "$repository" "$source_dir"
    commit=$(git -C "$source_dir" rev-parse HEAD)
    valid_commit "$commit" || fail 'Git returned an invalid commit.'
    [ -z "${PI_CONSOLE_UPDATE_COMMIT-}" ] || [ "$commit" = "$PI_CONSOLE_UPDATE_COMMIT" ] || fail 'Release changed during update.'
fi
[ -f "$source_dir/bin/pi-console" ] && [ -f "$source_dir/bin/env.sh" ] && [ -f "$source_dir/scripts/build-runtime.sh" ] \
    || fail 'The selected source is not a compatible pi-console version.'
install_progress 50 "Building $mode runtime"
bash "$source_dir/scripts/build-runtime.sh"
if [ "$mode" = full ]; then
    install_progress 80 'Installing headless Chrome'
    if ! chrome_output=$(bash "$source_dir/scripts/install-chrome.sh" 2>&1); then
        printf '\nWarning: Headless Chrome setup failed: %s\nNeovim HTML previews can use Chrome or Chromium on PATH. Rerun the installer to retry.\n' "${chrome_output##*$'\n'}" >&3
    fi
fi
rm -rf -- "$source_dir/.git"
channel=stable
if [ "$nightly" = yes ]; then channel=nightly; fi
printf 'channel=%s\nref=%s\ncommit=%s\ndirty=%s\nsource=%s\ncheckout=%s\nmode=%s\nbin_dir=%s\n' \
    "$channel" "$install_ref" "$commit" "$dirty" "$repository" "$checkout" "$mode" "$bin_dir" >"$source_dir/.pi-console-install"
# Every activation gets a fresh immutable directory, including same-commit mode changes.
release="$commit-$mode-${staging##*.}"

install_progress 90 'Activating runtime'
mkdir -p "$install_root/versions"
printf 'layout=versioned\n' >"$staging/root-marker"
mv -f -- "$staging/root-marker" "$marker"
[ ! -e "$install_root/versions/$release" ] && [ ! -L "$install_root/versions/$release" ] \
    || fail "Refusing to replace a runtime: $release"
node "$source_dir/scripts/install-skills.mjs" "$install_root" "$release"
mv -- "$source_dir" "$install_root/versions/$release"
# Activate only after required downloads and dependency installation have succeeded.
ln -s "versions/$release" "$staging/current"
case "$(uname -s)" in
    Darwin) mv -fh -- "$staging/current" "$install_root/current" ;;
    *) mv -fT -- "$staging/current" "$install_root/current" ;;
esac
mv -f -- "$staging/pi-console" "$bin_dir/pi-console"
install_complete "$release"
