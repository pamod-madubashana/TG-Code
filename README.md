<div align='center'>
    <h1>TG-Code</h1>
    <br>
    <img src='assets/icon.png' width=200>
    <p>Telegram bridge for OpenCode. One long-running Rust daemon owns the Telegram bot connection; the OpenCode plugin is a thin TypeScript client.</p>
    <p>
        <a href="https://github.com/pamod-madubashana/TG-Code"><img src="https://img.shields.io/badge/version-0.1.0-blue" alt="Version"></a>
        <a href="https://github.com/pamod-madubashana/TG-Code"><img src="https://img.shields.io/badge/Windows-supported-46A75A?logo=windows&logoColor=white" alt="Windows"></a>
        <a href="https://github.com/pamod-madubashana/TG-Code"><img src="https://img.shields.io/badge/Linux-supported-46A75A?logo=linux&logoColor=white" alt="Linux"></a>
        <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/Built%20with-Rust-DEA584?logo=rust&logoColor=white" alt="Built with Rust"></a>
        <a href="https://github.com/anomalyco/opencode"><img src="https://img.shields.io/badge/OpenCode-1.18.34-8A2BE2" alt="OpenCode 1.18.34"></a>
    </p>
</div>


## Architecture

- `crates/daemon/` — Rust daemon with a single `getUpdates` loop, local HTTP/SSE API, topic management, media handling, and Telegram rate limiting.
- `src/plugin/` — OpenCode plugin: entry point, bridge, and session state.
- `src/daemon/` — Daemon discovery/spawn and HTTP/SSE client.
- `src/telegram/` — Telegram API wrapper and message formatting.
- `src/shared/` — Shared status/debug helpers.
- `tui/sidebar/` — TUI sidebar plugin that shows per-session status.
- `.tg/topic.json` — Per-project topic name, id, and status. The daemon creates a new topic when it is missing or deleted, and reuses open/closed ones.

## Install via AI agent

Copy this prompt into your AI coding agent:

```text
Install TG-Code from https://github.com/pamod-madubashana/TG-Code into this environment:
1. Clone the repository to a suitable location and cd into it.
2. Run `npm install`.
3. Run `npm run install:plugin` (builds the Rust daemon and TUI plugin, then registers plugin entries in ~/.config/opencode/opencode.jsonc and ~/.config/opencode/tui.jsonc; honor OPENCODE_CONFIG_DIR if set).
4. Ensure these environment variables are configured: TELEGRAM_BOT_TOKEN (required), TELEGRAM_ALLOWED_USERS, TELEGRAM_GROUP_ID, and optionally TG_CODE_DAEMON_BIN.
5. Restart OpenCode.
6. Verify with `npm run typecheck` and `cargo build --release`.
```

## Setup

Prebuilt daemon binaries for Windows and Linux are attached to GitHub releases; download one and set `TG_CODE_DAEMON_BIN` to its path to skip the Rust build.

Install from the repo root:

```sh
npm install
npm run install:plugin
```

The installer builds the Rust daemon and TUI plugin, then adds the plugin entries to `~/.config/opencode/opencode.jsonc` and `~/.config/opencode/tui.jsonc`. Use `OPENCODE_CONFIG_DIR` to override the config location.

Environment variables:

- `TELEGRAM_BOT_TOKEN` — bot token (required).
- `TELEGRAM_ALLOWED_USERS` — comma-separated chat/user ids.
- `TELEGRAM_GROUP_ID` — forum group id.
- `TG_CODE_DAEMON_BIN` — optional daemon binary override.

Restart OpenCode after installing.

## Usage

In Telegram: `/status`, `/project`, `/projects`, `/sessions`, `/attach <id>`, `/abort`, `/compact`, `/stream`, `/final`, `/all`, `/help`.

The agent can call `telegram_send_media` with a file path (and optional caption) to send screenshots, logs, or generated files.

The TUI sidebar shows TG-Code status from `status.json`; error toasts are rate-limited to one per 30 seconds.

## Development

```sh
npm run typecheck
cargo build --release
```
