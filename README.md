<p align="center">
  <img src="web/logo.svg" alt="pi-console logo" width="240" height="240">
</p>

# pi-console

pi-console is a self-hosted environment for running and coordinating agents
powered by [Pi](https://pi.dev) across your machines. Start a task in Neovim,
close the editor while the agent works, and pick up the same session in a
browser on your phone.

pi-console uses your existing Pi credentials, settings, and history. Its Neovim
configuration stays separate from your regular editor.

This is a work in progress that I use daily and share as inspiration for similar
setups. Future maintenance and support are not guaranteed.

![Pi explains why you might build an agent UI in Neovim, with the transcript above the prompt buffer](assets/regular.png)

## Features

- Edit Markdown prompts and search transcripts with Neovim controls.
- Resume conversations from a history picker, or branch from an earlier message.
- Track multiple conversations in a tmux popup, overview, or sidebar.
- Group sessions by project. Each project's coordinator can start threads on
  paired machines, read their reports, and remember decisions across sessions.
- Delegate tasks to subagents in isolated Git worktrees and review their
  changes before integrating them.
- Open tool output, reasoning traces, and subagent transcripts when needed.
- View static diagrams and UI mockups in assistant responses, with HTML source on demand.
- Run commands in a sandbox and review requests for broader access.
- Install the web app on your phone to monitor sessions and get push notifications.

## Screenshots

The Neovim overview shows which conversations need an answer and which are
still working. Expand a section below to see the corresponding view.

![Session overview showing working, waiting, and completed conversations](assets/overview.png)

<details>
<summary>Session picker and transcript preview</summary>

Press `Space s` and type a directory name. Read the preview to find the right
conversation, even if you forgot its title.

![Session picker showing pi-console conversations and a preview of the selected transcript](assets/session-picker.png)

</details>

<details>
<summary>Conversation tree</summary>

Press `Space h` to explore branches. Fork an earlier prompt to rewrite it, or
clone through a reply to try a different follow-up.

![Conversation tree with branches for finding, pinning, and forking a session](assets/tree-view.png)

</details>

<details>
<summary>Tool output and reasoning trace</summary>

Open a reasoning trace or tool result in a floating buffer. Press `q` to
return to the transcript.

![Reasoning trace comparing the session picker with the overview](assets/reasoning-view.png)

</details>

<details>
<summary>Subagent transcript</summary>

Open a worker to read its assignment and review in its own session.

![Subagent checking a directory search example against the session picker](assets/subagent-transcript.png)

</details>

<details>
<summary>Question picker</summary>

Choose an answer or type your own directly in the input pane. Your draft returns
when the dialog closes.

![Inline picker asking whether to resume, fork, or clone a conversation](assets/question-picker.png)

</details>

### Web UI

<p align="center">
  <img src="assets/webui-overview.png" alt="Mobile web UI session overview with filters and conversation statuses" width="300">
  <img src="assets/webui-conversation.png" alt="Mobile web UI conversation with a prompt, response, and collapsed activity" width="300">
</p>

**Web overview (left):** Filter sessions by title, directory, project, or host and see
each conversation's status.

**Web conversation (right):** Read prompts and responses, expand activity, and
compose a new prompt.

## Requirements

Developed with **Neovim 0.12, Pi 1.3.0, and tmux 3.7**. The optional tmux
integration supports **tmux 3.4+**.

Install these before starting (both installers check versions and required capabilities):

- Node.js >=22.19.0, Git >=2.45.0, Bash, curl, tar, npm, `openssl`, `realpath`, and `ripgrep`.
  Git must support `merge-tree --write-tree --merge-base` with raw tree operands.
- For a full client: Neovim >=0.12.0 with `vim.pack.add` and Tree-sitter runtime ABI >=13,
  tmux or Rex, `fzf`, `unzip`, Rust/Cargo, a C compiler, and Tree-sitter CLI >=0.26.1
  (`tree-sitter generate` and `tree-sitter build`; install through a package manager, not npm).
- On Linux, `bubblewrap` and `socat` for command sandboxing.

Pi >=1.3.0 is required only to start a local server or run `pi-stable`/`pi-dev`.
Both install modes include the server components without requiring Pi. Install Pi
later without reinstalling pi-console. Pairing requires a local server on both
machines. Server startup discovers `pi` on PATH and fails if it is missing or too old.

Initial setup downloads packages, plugins, and parsers, so it needs network
access. A Nerd Font and true-color terminal are recommended.

Neovim HTML previews require a terminal with Kitty graphics and Unicode image
placeholders (such as Kitty or Ghostty). In tmux, enable passthrough with
[`tmux/graphics.conf`](tmux/graphics.conf). Full installs try to download Chrome
Headless Shell on supported platforms. A compatible Chrome or Chromium on `PATH`
works if the bundle is absent. On Linux the browser needs its system libraries
(including NSS, NSPR and ALSA) and a working Chromium sandbox. Otherwise HTML
stays visible as code.

## Install and launch

Install the latest published release:

```sh
curl -fsSL https://raw.githubusercontent.com/inwonakng/pi-console/main/scripts/install.sh | bash
```

Make sure `~/.local/bin` is on your `PATH`, then run from your project directory:

```sh
pi-console
```

A local launch ensures the independent service and starts a conversation worker in
the invocation directory while you compose. The server accepts the first message
even during startup. Closing an unused window stops and deletes its empty session;
after work is accepted, closing Neovim leaves the conversation running.
Every service also listens on all IPv4 interfaces, port `8444` for stable or `8443`
for dev by default.
Register each machine on the other using `:PiHosts`, then [pair the hosts](docs/USAGE.md#pair-hosts).
Connect with `pi-console --remote https://HOST:8444`; `pi-console server status`
reports candidate URLs. Use `server start/restart/enable --port PORT` for another port.
Only pair hosts you trust to run commands as your user and approve browsers.

The optional [web UI](web/README.md#enable-and-connect) works over HTTPS. On the
serving machine, use `:PiHosts` to [pair a browser or Home Screen app](web/README.md#pair-a-browser-or-home-screen-app).

`pi-console --overview` and `--sidebar` create no conversation. Use `--resume ID`
to attach to a live conversation or restart a stopped one.

The installer also adds `pi-stable`, which runs Pi's terminal UI directly with the
same bundled extensions. Your regular `pi` command is unchanged.

Run the install command again to update. New frontends/TUIs use the selected
runtime. A running service, including conversations created after the update,
keeps its pinned runtime until an explicit guarded restart. The installer builds
the service/bridge using locked dependencies and never starts or restarts a service.
For a specific release or a development checkout, see
[Maintaining pi-console](MAINTAINING.md).

### Headless execution host

```sh
curl -fsSL https://raw.githubusercontent.com/inwonakng/pi-console/main/scripts/install.sh | bash -s -- --server-only
pi-console server start
```

Server-only mode needs no Neovim, tmux, fzf, Cargo or Tree-sitter tooling. It includes
the service, bridge and bundled extensions; `pi-stable` remains a direct Pi TUI.
Updates without a mode flag preserve the selected mode; use `--full` to switch back.
A full client can open a service conversation with `pi-console --resume ID`. See
[service usage](server/README.md) for private profiles and remote setup.

### Service management

Installation never enables startup. Enable it explicitly with macOS launchd or
Linux user-systemd:

```sh
pi-console server enable
pi-console server status
pi-console server restart
pi-console server disable
```

Normal stop/restart/disable refuses active work, queued prompts and approvals;
`--force` intentionally interrupts owned work. Idle conversations are stopped and
saved. Disable preserves histories, workspaces and credentials. Updates leave the
running release pinned; status reports running/selected builds and restart needs.
Startup captures PATH and the discovered Pi path, and finds Node through that saved
PATH without shell initialization.
LaunchAgents require login; Linux execution after logout requires user lingering.
Sleep suspends execution. See [service environment and startup](server/README.md#service-environment-and-startup).

## Your first conversation

Answer the project-trust prompt if one appears. Type in the prompt buffer and
press **Ctrl+Enter** to send. Prompts submitted while Pi is working are queued.

`<leader>` means Space; for example, `<leader>s` means Space followed by `s`
in normal mode.

| Key                       | Action                                        |
| ------------------------- | --------------------------------------------- |
| `<leader>?`               | Show help and the full key list               |
| `<leader>s`               | Resume a saved conversation                   |
| `<leader>h`               | Open the searchable conversation history tree |
| `<leader>m` / `<leader>t` | Choose the model / thinking level             |
| `<leader>cq`              | Review queued prompts                         |

The [user guide](docs/USAGE.md) covers conversation controls and optional features. To
coordinate work across sessions and hosts, see [Projects](docs/USAGE.md#projects).

## Use with tmux

Enable shortcuts with:

```sh
pi-console tmux setup
```

This saves the bindings to your configuration and applies them to the running
server. Detach and reattach existing clients when first enabling it.

On tmux 3.8+, destroying the session currently viewed in a popup closes that
popup. Intentional session switches keep it open, and normal clients retain
your `detach-on-destroy` policy. Older servers still support launching popups,
but do not automatically close their attachments after session destruction.

| Key         | Action                                                                         |
| ----------- | ------------------------------------------------------------------------------ |
| `<prefix>g` | Toggle the conversation popup                                                  |
| `<prefix>G` | Start a conversation in the agents session, using the current pane's directory |
| `<prefix>o` | Open or focus the overview                                                     |
| `<prefix> C-o` | Toggle the sidebar                                                             |

`<prefix>` is your tmux prefix key. In the overview or sidebar, use `j`/`k` and
Enter to select a conversation. See [tmux integration](docs/USAGE.md#tmux-integration)
for setup details.

## Use with Rex

With a local Rex server running, enable Remote Control in Rex.app and define a
`leader` key mode in your Rex config. Then run:

```sh
pi-console rex setup
```

This adds a block to `~/.config/rex/init.lua` (or under `$XDG_CONFIG_HOME`) that
loads the bindings and restore rules from this machine's install, and reloads the
running server. The install path is kept in `~/.local/state/pi-console/rex.lua`,
so the same `init.lua` can be shared with machines that use another install or
none. The same install works with both multiplexers; pi-console uses tmux when
nested inside it.

| Key | Action |
| --- | --- |
| `leader g` | Switch to the agents session, or go back from it |
| `leader G` | Start a conversation in the agents session at the current terminal's directory |
| `leader o` | Open or focus the overview, or go back if already on it |
| `leader Ctrl+O` | Toggle a companion sidebar in the current window |

Turn off **Autobalance splits** in Rex.app under **Settings > Interface > Panes**. Otherwise, Rex evens out the sidebar split and pi-console resizes it after it appears.

In a window on another Rex host, `leader g` and `leader o` use this machine's
agents session. `leader G` starts the conversation on the pi-console service that
runs as the same user beside that host's Rex server, in the terminal's directory.
That service must be one of your [hosts](docs/USAGE.md#configuration), and both
machines need a pi-console version that matches services to Rex servers. The
sidebar needs a window on this machine.

Rex has no Pi Console popups. A sidebar opened while the window is zoomed stays
hidden until you unzoom. Visibility is approximate because Rex does not report
which session the app is showing. In Rex 1.0.1, restore keeps the original launch's
host and cwd flags; only the reported `--resume` UUID updates.

## Permissions and configuration

**By default, the agent can read all files your user can read, including
credentials and private files.** In the default `auto` mode, it
can also write to the workspace, and a classifier model reviews writes outside
configured paths and shell network access. Without a [configured
classifier](docs/USAGE.md#auto-mode), sessions switch to `edit` and ask you instead.

Project trust controls whether Pi loads a project's configuration and executable
resources; it does not restrict file access. Credentials, settings, and history
are shared with your other Pi installations. Avoid opening the same conversation
for editing in multiple processes.

See the user guide to [change defaults](docs/USAGE.md#configuration),
[choose an access mode](docs/USAGE.md#access-modes), or
[enable subagents and workspaces](docs/USAGE.md#bundled-pi-extensions).

## Development

See [Maintaining pi-console](MAINTAINING.md) for checkout setup and publishing
releases.

## License

[MIT](LICENSE)
