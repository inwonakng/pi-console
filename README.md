<p align="center">
  <img src="web/logo.svg" alt="ubipi logo" width="128" height="128">
</p>

# ubipi

ubipi runs [Pi](https://pi.dev) coding agents on your own machines. Start a
thread in Neovim and close the editor while the agent works. If it needs your
approval, you can pick up the same thread on your phone.

Group related threads into a [project](docs/USAGE.md#projects) to share
instructions and memory. You can work directly with each thread or ask the
project's coordinator to split up a task across machines and report back.

ubipi uses your existing Pi credentials, settings and history. It runs Neovim
with a separate configuration, leaving your regular editor alone.

I use ubipi daily and share it as inspiration for similar setups. It's a work
in progress. I can't guarantee future maintenance or support.

[Get started](#getting-started) · [User guide](docs/USAGE.md) · [Web setup](web/README.md#enable-and-connect)

## Screenshots

Edit a Markdown prompt in one Neovim buffer and search the conversation in
another. Expand a tool call to see which file the agent read.

![Neovim thread about an iOS keyboard bug, with a follow-up prompt ready to edit](assets/regular.png)

The overview groups threads by project across hosts. Here the mobile guide
needs approval and a Safari check is waiting for the laptop to come online.

![Neovim overview showing projects, thread status, models and hosts](assets/overview.png)

<details>
<summary>Project coordinator</summary>

Ask the coordinator to run a check on another machine. The thread starts when
that machine reconnects, and the coordinator receives its report.

![The Web UI coordinator schedules a Safari check on the laptop](assets/coordinator.png)

</details>

<details>
<summary>Sidebar</summary>

Keep the thread list beside your code. Press Enter on a thread to open it.

![Thread status in a tmux sidebar next to a Lua file](assets/sidebar.png)

</details>

<details>
<summary>Find a thread or try a different approach</summary>

Press `Space s` to search by directory or title and preview the conversation.

![Thread picker with a preview of the selected conversation](assets/thread-picker.png)

Press `Space h` to explore branches. Fork to rewrite a prompt, or clone through
an answer to try a different follow-up.

![Thread tree with a preview of the selected turn](assets/tree-view.png)

</details>

### On your phone

Open a thread in the [web app](web/README.md) and tap **Take control** to reply.

<p align="center">
  <img src="assets/webui-overview.png" alt="Mobile overview of the same projects and threads" width="300">
  <img src="assets/webui-thread.png" alt="The iOS keyboard thread with a Take control button" width="300">
</p>

<details>
<summary>Review a file request or inspect an HTML mockup</summary>

<p align="center">
  <img src="assets/webui-approval.png" alt="Proposed file contents with options to allow or deny the write" width="300">
  <img src="assets/webui-preview.png" alt="A mockup of a saved drafts list rendered inside a reply" width="300">
</p>

</details>

## Getting started

For local use, you'll need Pi 1.3.0+, Neovim 0.12+, Node.js 22.19+, Git 2.45+
and either tmux 3.4+ or Rex. Check the [full requirements](docs/USAGE.md#requirements)
for build tools and Linux sandbox dependencies.

Install the latest release and make sure `~/.local/bin` is on your `PATH`:

```sh
curl -fsSL https://raw.githubusercontent.com/inwonakng/ubipi/main/scripts/install.sh | bash
```

**By default, agents can read any file you can, including credentials, and
write to the workspace.** In [auto mode](docs/USAGE.md#auto-mode), a classifier
reviews requests for wider access. Without a classifier, ubipi asks you instead.
[Project trust](docs/USAGE.md#project-trust) controls which resources Pi loads,
not which files it can read.

Run `ubipi` in your project directory. Answer the trust prompt if it appears,
then type a prompt and press **Ctrl+Enter**. In normal mode, press `Space ?`
for help. Run `ubipi --overview` to see your threads.

The service listens on all IPv4 interfaces on port `8443` by default. The web
app is off until you enable it. Only pair machines and browsers you trust to
run commands as your user.

## Documentation

- [User guide](docs/USAGE.md): [tmux](docs/USAGE.md#tmux-integration), [Rex](docs/USAGE.md#rex-integration), [headless hosts](docs/USAGE.md#headless-execution-host) and [updates](docs/USAGE.md#service-management)
- [Projects](docs/USAGE.md#projects) and [subagents](docs/USAGE.md#bundled-pi-extensions)
- [Web app and notifications](web/README.md) and [host pairing](docs/USAGE.md#pair-hosts)
- [Service reference](server/README.md) and [development](MAINTAINING.md)

## License

[MIT](LICENSE)
