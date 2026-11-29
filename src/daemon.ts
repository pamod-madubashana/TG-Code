import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface DaemonConnection {
  baseUrl: string;
  token: string;
}

interface LockFile {
  port: number;
  token: string;
  pid: number;
  fingerprint?: string;
}

function configDir(): string {
  const override = process.env.TG_CODE_DAEMON_CONFIG_DIR;
  if (override) return override;
  if (platform() === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "tg-code");
  }
  return join(homedir(), ".config", "tg-code");
}

function lockPath(): string {
  return join(configDir(), "daemon.json");
}

function readLock(): (DaemonConnection & LockFile) | null {
  try {
    const lock = JSON.parse(readFileSync(lockPath(), "utf8")) as LockFile;
    if (!lock.port || !lock.token) return null;
    return {
      baseUrl: `http://127.0.0.1:${lock.port}`,
      token: lock.token,
      port: lock.port,
      pid: lock.pid,
      fingerprint: lock.fingerprint,
    };
  } catch {
    return null;
  }
}

export async function daemonHealth(): Promise<boolean> {
  const conn = readLock();
  return conn ? healthy(conn) : false;
}

function fingerprintOf(bin: string): string {
  try {
    const stat = statSync(bin);
    return createHash("sha256")
      .update(`${bin}:${stat.mtimeMs}:${stat.size}`)
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "unknown";
  }
}

async function healthy(conn: DaemonConnection): Promise<boolean> {
  try {
    const res = await fetch(`${conn.baseUrl}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function binaryName(): string {
  return platform() === "win32" ? "tg-code-daemon.exe" : "tg-code-daemon";
}

function platformKey(): string {
  const os = platform();
  const cpu = arch();
  if (os === "win32") return `win32-${cpu}-msvc`;
  if (os === "darwin") return `darwin-${cpu}`;
  if (os === "linux") return `linux-${cpu}-gnu`;
  return `${os}-${cpu}`;
}

function binaryPath(): string {
  const explicit = process.env.TG_CODE_DAEMON_BIN;
  if (explicit) return explicit;
  const bundled = new URL(`../bin/${platformKey()}/${binaryName()}`, import.meta.url);
  if (existsSync(bundled)) return fileURLToPath(bundled);
  for (const profile of ["release", "debug"]) {
    const local = new URL(`../target/${profile}/${binaryName()}`, import.meta.url);
    if (existsSync(local)) return fileURLToPath(local);
  }
  return "tg-code-daemon";
}

export async function ensureDaemon(binOverride?: string): Promise<DaemonConnection> {
  if (existsSync(join(configDir(), "disabled"))) {
    throw new Error("TG-Code: daemon is disabled");
  }
  const bin = binOverride || binaryPath();
  const fingerprint = fingerprintOf(bin);
  const existing = readLock();

  if (existing && existing.fingerprint !== fingerprint) {
    try {
      process.kill(existing.pid, "SIGTERM");
    } catch {
      // already gone
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!(await healthy(existing))) break;
    }
  } else if (existing && (await healthy(existing))) {
    return existing;
  }

  const child = spawn(bin, ["--foreground", "--fingerprint", fingerprint], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const conn = readLock();
    if (conn && conn.fingerprint === fingerprint && (await healthy(conn))) return conn;
  }
  throw new Error(
    "TG-Code: could not start tg-code-daemon. Set TG_CODE_DAEMON_BIN to the binary path.",
  );
}

export async function daemonRequest(
  conn: DaemonConnection,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const res = await fetch(`${conn.baseUrl}${path}`, {
    ...init,
    headers: {
      "x-tg-code-token": conn.token,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`tg-code-daemon ${path}: ${res.status} ${detail}`);
  }
  return res;
}

export async function daemonJson<T>(
  conn: DaemonConnection,
  path: string,
  body: unknown,
): Promise<T> {
  const res = await daemonRequest(conn, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as T;
}

export function subscribe(
  resolveConn: () => Promise<DaemonConnection>,
  clientId: string,
  onUpdate: (update: unknown) => void,
  onError: (error: unknown) => void,
): () => void {
  let cancelled = false;
  let cursor = 0;
  let controller: AbortController | null = null;

  const loop = async (): Promise<void> => {
    while (!cancelled) {
      try {
        const conn = await resolveConn();
        if (cancelled) break;
        const abort = new AbortController();
        controller = abort;
        const url = `${conn.baseUrl}/api/events?client_id=${encodeURIComponent(clientId)}&cursor=${cursor}`;
        const res = await fetch(url, {
          headers: { "x-tg-code-token": conn.token },
          signal: abort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`daemon SSE: ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let id: number | undefined;
            let data: string | undefined;
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("id:")) id = Number(line.slice(3).trim());
              else if (line.startsWith("data:")) data = line.slice(5).trimStart();
            }
            if (id != null && Number.isFinite(id) && data) {
              cursor = id;
              try {
                onUpdate(JSON.parse(data));
              } catch (error) {
                onError(error);
              }
            }
          }
        }
      } catch (error) {
        if (!cancelled) onError(error);
      }
      if (!cancelled) await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  void loop();

  return () => {
    cancelled = true;
    controller?.abort();
  };
}
