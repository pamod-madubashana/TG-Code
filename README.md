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

Build the daemon:

```sh
npm run build:daemon
```

Add the plugin to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugin": [
    ["/absolute/path/to/TG-Code", {
      "stream": true,
      "groupId": -1005700108119,
      "daemonBin": "/absolute/path/to/TG-Code/target/release/tg-code-daemon.exe"
    }]
  ]
}
```

Environment variables:

- `TELEGRAM_BOT_TOKEN` — bot token.
- `TELEGRAM_ALLOWED_USERS` — comma-separated chat/user ids.
- `TELEGRAM_GROUP_ID` — forum group id.
- `TG_CODE_DAEMON_BIN` — optional daemon binary override.

Restart OpenCode after changing config.

## Usage

In Telegram: `/status`, `/project`, `/projects`, `/sessions`, `/attach <id>`, `/abort`, `/compact`, `/stream`, `/final`, `/all`, `/help`.

The agent can call `telegram_send_media` with a file path (and optional caption) to send screenshots, logs, or generated files.

The TUI sidebar shows TG-Code status from `status.json`; error toasts are rate-limited to one per 30 seconds.

## Development

```sh
npm run typecheck
cargo build --release
```
