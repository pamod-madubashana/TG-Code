/** @jsxImportSource @opentui/solid */
import { createSignal } from "solid-js";
import { daemonHealth } from "./daemon.js";
import { readStatus, type BridgeStatus } from "./debug.js";

const tui = async (api: any): Promise<void> => {
  const [status, setStatus] = createSignal<BridgeStatus | null>(null);
  let lastErrorTs = 0;
  let lastToast = 0;

  const refresh = async (): Promise<void> => {
    const stored = readStatus();
    let next = stored;
    if (stored?.status === "connected" && !(await daemonHealth())) {
      next = { status: "error", error: "daemon unreachable", ts: Date.now() };
    }
    setStatus(next);
    if (!next || next.status !== "error" || next.ts === lastErrorTs) return;
    lastErrorTs = next.ts;
    const now = Date.now();
    if (now - lastToast < 30_000) return;
    lastToast = now;
    const message = String(next.error ?? "Telegram bridge error").slice(0, 160);
    try {
      api.ui.toast({ title: "TG-Code", message, variant: "error", duration: 5000 });
    } catch {
      // ignore
    }
    try {
      void api.attention?.notify?.({ title: "TG-Code", message });
    } catch {
      // ignore
    }
  };

  void refresh();
  const timer = setInterval(() => void refresh(), 3000);
  try {
    api.lifecycle?.onDispose?.(() => clearInterval(timer));
  } catch {
    // ignore
  }

  api.slots.register({
    order: 120,
    slots: {
      sidebar_content() {
        const current = status();
        const state = current?.status ?? "offline";
        const label =
          state === "connected"
            ? "connected"
            : state === "connecting"
              ? "connecting…"
              : state === "error"
                ? "error"
                : "offline";
        const theme = api.theme.current;
        const color = state === "error" ? theme.error : theme.textMuted;
        return (
          <box flexDirection="column">
            <text style={{ fg: theme.text }}>
              <b>TG-Code</b>
            </text>
            <text style={{ fg: color }}>• {label}</text>
          </box>
        );
      },
    },
  });
};

export default { id: "tg-code.cli", tui };
