import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export type BridgeStatus = {
  status:
    | "connecting"
    | "connected"
    | "compacting"
    | "question"
    | "permission"
    | "error"
    | "disconnected";
  error?: string;
  ts: number;
};

export type BridgeStatusFile = {
  plugin?: BridgeStatus;
  sessions: Record<string, BridgeStatus>;
};

function rootDir(): string {
  if (platform() === "win32" && process.env.APPDATA) return process.env.APPDATA;
  return join(homedir(), ".config");
}

function configDir(): string {
  return join(rootDir(), "tg-code");
}

function statusPath(): string {
  return join(configDir(), "status.json");
}

export function debug(message: string): void {
  try {
    const dir = configDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "plugin-debug.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
  }
}

function readAll(): BridgeStatusFile {
  try {
    const parsed = JSON.parse(readFileSync(statusPath(), "utf8")) as BridgeStatusFile;
    return { ...parsed, sessions: parsed.sessions ?? {} };
  } catch {
    return { sessions: {} };
  }
}

let lastStatus = "";

export function writeStatus(
  status: BridgeStatus["status"],
  error?: string,
  sessionId?: string,
): void {
  try {
    const signature = `${sessionId ?? "plugin"}:${status}:${error ?? ""}`;
    if (signature === lastStatus) return;
    lastStatus = signature;
    const dir = configDir();
    mkdirSync(dir, { recursive: true });
    const data = readAll();
    const entry: BridgeStatus = { status, error, ts: Date.now() };
    if (sessionId) data.sessions[sessionId] = entry;
    else data.plugin = entry;
    writeFileSync(statusPath(), JSON.stringify(data));
  } catch {
  }
}

export function readStatus(sessionId?: string): BridgeStatus | null {
  const data = readAll();
  return (sessionId ? data.sessions[sessionId] : data.plugin) ?? null;
}
