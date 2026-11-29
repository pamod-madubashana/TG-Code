import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export type BridgeStatus = {
  status: "connecting" | "connected" | "question" | "permission" | "error" | "disconnected";
  error?: string;
  ts: number;
};

function rootDir(): string {
  if (platform() === "win32" && process.env.APPDATA) return process.env.APPDATA;
  return join(homedir(), ".config");
}

function configDir(): string {
  return join(rootDir(), "tg-code");
}

export function debug(message: string): void {
  try {
    const dir = configDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "plugin-debug.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // ignore
  }
}

let lastStatus = "";

export function writeStatus(
  status: BridgeStatus["status"],
  error?: string,
): void {
  try {
    const signature = `${status}:${error ?? ""}`;
    if (signature === lastStatus) return;
    lastStatus = signature;
    const dir = configDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ status, error, ts: Date.now() } satisfies BridgeStatus),
    );
  } catch {
    // ignore
  }
}

export function readStatus(): BridgeStatus | null {
  try {
    return JSON.parse(readFileSync(join(configDir(), "status.json"), "utf8")) as BridgeStatus;
  } catch {
    return null;
  }
}
