# Maintaining ubipi

For installation and everyday use, see the [README](README.md) and
[user guide](docs/USAGE.md).

## Development setup

To follow remote `main` without a checkout, run:

```sh
curl -fsSL https://raw.githubusercontent.com/inwonakng/ubipi/main/scripts/install.sh | bash -s -- --dev
```

To test local changes, run from your checkout:

```sh
scripts/install.sh --local
ubipi
```

`--local` snapshots the checkout, including uncommitted edits. Both builds show
`dev` in the footer. `ubipi update` follows remote `main` and warns before
replacing a local snapshot. It never needs or changes your checkout.
Pass `-y` to skip the confirmation, including the one for replacing a local snapshot.

There is one installation: a dev build replaces a **stable**
release and the other way around. Both use the same command, settings, service and
history. Use `--server-only` for a headless host and `--full` to switch back;
omitting a mode flag preserves the selected mode (initially full).

Rerun `scripts/install.sh --local` after source or dependency changes, then run `:UbipiRestart`
in open frontends and `ubipi server restart`. Existing processes keep their
original snapshot until then.

A dev build works on your real threads. For a risky change, such as one to the
database format, start the installed build on a separate profile:

```sh
ubipi server start --root /tmp/ubipi-test --port 18443
ubipi --root /tmp/ubipi-test
```

A build refuses a database format it does not know, so returning to an older build
after such a change needs a new profile. Bump `PROTOCOL` in
`server/src/local-protocol.ts` for incompatible changes between hosts, since dev
and stable hosts can connect to each other.

`scripts/uninstall.sh` disables startup, stops the service and removes the installed
application. Active work refuses unless `--force` is explicit. Settings, history,
credentials and workspaces remain.

### Repository layout

| Path       | Purpose                                          |
| ---------- | ------------------------------------------------ |
| `bin/`     | Launcher and build identity                      |
| `nvim/`    | Dedicated Neovim configuration and service client |
| `pi/`      | Bundled extensions and subagent profiles         |
| `server/`  | Thread service, projects and host connections   |
| `web/`     | Browser frontend and notifications              |
| `tmux/`    | Popup, overview and sidebar integration         |
| `rex/`     | Rex shortcuts and session restore rules        |
| `scripts/` | Installation and release scripts                 |

## Update screenshots

Run `scripts/screenshots/screenshots.sh` without arguments to refresh the README
and user guide images in `assets/`. It captures the sidebar, overview and
coordinator with a private service and a scripted model under a temporary
`HOME` (`/tmp/ubipi-demo`). It also renders Neovim fixtures and captures the web
app in a paired Chromium browser at phone size.

Use the [full client requirements](docs/USAGE.md#requirements) with tmux and a
Nerd Font. Install the renderer once:

```sh
npm ci --prefix scripts/screenshots
npx --prefix scripts/screenshots playwright install chromium
```

On Linux, Chromium also needs system libraries such as `libnss3`; install them
with `sudo npx --prefix scripts/screenshots playwright install-deps chromium`.
The script checks Chromium and the font before starting, and ignores `PI_*` and
`UBIPI_*` variables inherited from a Pi session. For WebUI captures it approves a device
through the demo service's private socket. Only this loopback Chromium fixture
accepts the demo server's self-signed certificate.

Run it against an installed release so the frontend shows no `dev` badge, or
against a built checkout (the default):

```sh
UBIPI_APP=~/.local/share/ubipi/current scripts/screenshots/screenshots.sh
```

For a built checkout, run `npm ci --prefix pi` and follow the [server build
instructions](server/README.md#build). Launch the full client once to install
its Neovim plugins. To render only the Neovim fixtures without a service, pass
`all` or the view names you need:

```sh
scripts/screenshots/screenshots.sh regular question-picker thread-picker tree-view
```

Edit `scripts/screenshots/scenario.json` to change the example conversations.
The Neovim and mobile thread views share the conversation named in `conversation`.
If you change the CSS example or rename a project or thread, update the matching
file paths, titles and screen text in `fixture.lua`, `render.mjs` and
`screenshots.sh`. The coordinator schedules a Safari check on an offline host
so the overview shows `Waiting for laptop`.
A thread's `turn` is `reply`, `working` (stays busy) or `approval` (waits on a
file write). Useful variables: `SCREENSHOT_OUT` (output directory),
`SCREENSHOT_FONT` (font family, default `BlexMono Nerd Font`),
`SCREENSHOT_COLS`/`SCREENSHOT_ROWS`, `SCREENSHOT_TMUX_CONF` (use your own tmux
look), and `SCREENSHOT_KEEP=1` to leave the demo running for inspection with
`tmux -L ubipi-demo attach`. Ports 18443 and 18490 must be free
(`SCREENSHOT_SERVICE_PORT`, `SCREENSHOT_MODEL_PORT`).

## Publish a release

Start from a clean `main` checkout that has been pushed to origin. The release
script needs an authenticated GitHub CLI (`gh`).

Before publishing, manually check startup and the changed behavior, then exercise
prompting, streaming, tool execution, and approvals. Also check thread resume,
restarts, subagents, and overview/sidebar navigation. Keep a working installed
release available while developing.

```sh
scripts/release.sh
```

The script suggests a tag in the form `vYYYY.MM.DD.N`, starting at 1 each day.
Accept it or enter another tag, then confirm the commit to publish. To supply
the tag upfront:

```sh
scripts/release.sh v2026.10.05.2
```

After confirmation, the script creates an annotated tag, pushes it, and publishes
a GitHub Release marked latest. It does not publish to npm or update your local
installed release. The npm package version is separate from application tags.

Tags are immutable. If publication fails after the tag was pushed, create the
GitHub Release for that existing tag with GitHub or `gh`; do not replace the tag.

## Install or recover a release

From a checkout:

```sh
# Latest published release
bash scripts/install.sh

# A specific published release
bash scripts/install.sh --version v2026.10.05.1
```

If a dev build breaks, reinstall a release. Installation requires
network access, and a first frontend launch may also download plugins or parsers.
The default installer requires a published release and never falls back to `main`.

Use `:UbipiRestart` in an open frontend to use the selected build. Check the
running build with `:UbipiVersion`, or the selected build with
`ubipi --version`. The UI shows `dev` and the short commit hash. A star marks a
checkout that was dirty when it was installed.

### Installation paths and shared data

Builds and their npm dependencies are stored in
`~/.local/share/ubipi/versions/<commit>-<mode>-<unique>`. Each install gets a
fresh tree, including same-commit mode changes; no existing dependencies, builds or
markers are rewritten. The `current` link selects the installed runtime atomically
after both locked dependency installs and the TypeScript build succeed. Production
server dependencies remain; build-only dependencies are pruned.

The command goes in `~/.local/bin`. Override paths with `XDG_DATA_HOME`,
`UBIPI_INSTALL_DIR` or `UBIPI_BIN_DIR`. Installation uses a sibling
`<root>.install-lock` directory; after an interrupted installer, confirm it has
exited before manually removing that lock.

Full installs share Chrome Headless Shell in
`${XDG_DATA_HOME:-$HOME/.local/share}/ubipi-shared/chrome-headless-shell/<version>/`.
The uninstaller retains it. To update the pin in
`nvim/scripts/chrome-headless-shell-version`, use `channels.Stable.version` from the
[Chrome for Testing manifest](https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json)
and check that its `chrome-headless-shell` archives cover the platforms in
`scripts/install-chrome.sh`. Older versions may be removed once no installed
runtime needs them.

Builds share one set of Neovim plugin data, state and cache under the
`ubipi-nvim` app name, separate from your normal Neovim configuration. Dev
builds use a local `nvim-extras` checkout when present; stable builds use the locked
plugin.

Old runtime directories remain so running threads are not disrupted. The installer
never starts/stops services or installs supervisor definitions. Ordinary full-client
launches ensure an independent local service; overview/sidebar launches create no
thread. Startup is separately enabled with
`ubipi server enable` (discovers `pi` on PATH). Service status
compares running `buildId` and `selectedBuildId`, reports `restartRequired`, and
shows threads/registration. Restart is explicit and guarded; it saves/stops idle
threads and never replays work or automatically resumes them. A selected update
must not rewrite the running snapshot, its dependencies or external Pi/Node files.

Use isolated installation destinations, `--root` and `--supervisor-dir` for lifecycle
checks. Never run a fixture's enable/disable against real startup definitions.
Verify simultaneous discovery, active/queued/approval refusal, forced cleanup,
frontend detach, update continuity and ownership rejection before release. Linux,
Node 22 and cross-host/no-shared-storage acceptance require their own execution;
macOS checks do not establish them. See
[service environment and startup](server/README.md#service-environment-and-startup)
for captured PATH/environment, login/logout, lingering and sleep limitations.
Server-only mode refuses frontend/tmux operations
with instructions to install `--full`. It still requires Pi 1.3.0, Node >=22.19,
Bash/Git/ripgrep and the sandbox runtime prerequisites (Linux bubblewrap/socat).
The installer never upgrades the external Pi/Node executables.
Selecting an older release does not roll back Pi, Node, Neovim, personal packages, or user
data. Credentials, settings, and history remain shared. Back them up before
incompatible changes, and do not edit one thread in multiple processes.
