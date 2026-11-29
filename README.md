# TG-Code

Telegram bridge for OpenCode. One long-running Rust daemon owns the Telegram bot connection; the OpenCode plugin is a thin TypeScript client.

## Architecture

- `crates/tg-code-daemon/` — Rust daemon. Single `getUpdates` loop, persisted offset, local HTTP + SSE server, topic management, media upload/download, and draft throttling.
- `src/index.ts` — OpenCode plugin entry. Registers the project with the daemon and subscribes to updates.
- `src/daemon.ts` — Daemon discovery/spawn and HTTP/SSE client.
- `src/telegram.ts` — Telegram API wrapper that forwards calls to the daemon.
- `src/bridge.ts` — Message/command/permission/question handling.
- `.tg/topic.json` — Per-project topic name, id, and status. The daemon creates a new topic when it is missing or deleted, and reuses open/closed ones.

## Setup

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
