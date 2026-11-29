/** @jsxImportSource @opentui/solid */

import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createSignal } from "solid-js";

type BridgeStatus = {
  status: "connecting" | "connected" | "question" | "permission" | "error" | "disconnected";
  error?: string;
  ts: number;
};

function configDir(): string {
  if (platform() === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "tg-code");
  }
  return join(homedir(), ".config", "tg-code");
}

function readStatus(): BridgeStatus | null {
  try {
    return JSON.parse(readFileSync(join(configDir(), "status.json"), "utf8")) as BridgeStatus;
  } catch {
    return null;
  }
}

async function healthy(): Promise<boolean> {
  try {
    const lock = JSON.parse(
      readFileSync(join(configDir(), "daemon.json"), "utf8"),
    ) as { port: number; token: string };
    if (!lock.port || !lock.token) return false;
    const res = await fetch(`http://127.0.0.1:${lock.port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const tui: TuiPlugin = async (api) => {
  const [version, setVersion] = createSignal(0);
  let current = readStatus();
  let lastErrorTs = 0;
  let lastToast = 0;

  const refresh = async (): Promise<void> => {
    const stored = readStatus();
    let next = stored;
    if (stored?.status === "connected" && !(await healthy())) {
      next = { status: "error", error: "daemon unreachable", ts: Date.now() };
    }
    current = next;
    setVersion((value) => value + 1);
    if (!next || next.status !== "error" || next.ts === lastErrorTs) return;
    lastErrorTs = next.ts;
    const now = Date.now();
    if (now - lastToast < 30_000) return;
    lastToast = now;
    const message = String(next.error ?? "Telegram bridge error").slice(0, 160);
    const toast = api.ui.toast as any;
    if (typeof toast === "function") {
      toast({ title: "TG-Code", message, variant: "error", duration: 5000 });
    } else if (typeof toast?.show === "function") {
      toast.show({ title: "TG-Code", message, variant: "error", duration: 5000 });
    }
    void api.attention?.notify?.({ title: "TG-Code", message });
  };

  void refresh();
  const timer = setInterval(() => void refresh(), 3000);
  try {
    api.lifecycle?.onDispose?.(() => clearInterval(timer));
  } catch {
    // ignore
  }

  api.slots.register({
    order: 150,
    slots: {
      sidebar_content: () => {
        version();
        const state = current?.status ?? "offline";
        const label =
          state === "question"
            ? "question"
            : state === "permission"
              ? "permission"
              : state === "connected"
                ? "connected"
                : state === "connecting"
                  ? "connecting…"
                  : state === "error"
                    ? "error"
                    : "offline";
        const theme = api.theme.current;
        const activeColor =
          state === "error"
            ? theme.error
            : state === "question"
              ? theme.warning
              : state === "permission"
                ? theme.accent
                : theme.success;
        const dotColor = activeColor;
        const labelColor = state === "connected" ? theme.textMuted : activeColor;
        return (
          <box flexDirection="column">
            <text style={{ fg: theme.text }}>Telegram</text>
            <box flexDirection="row">
              <text style={{ fg: dotColor }}>• </text>
              <text style={{ fg: labelColor }}>{label}</text>
            </box>
          </box>
        );
      },
    },
  });
};

const plugin: TuiPluginModule & { id: string } = {
  id: "tg-code-sidebar",
  tui,
};

export default plugin;
