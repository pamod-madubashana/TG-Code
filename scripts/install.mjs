import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configDir = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode");
const repoPath = root.replace(/\\/g, "/");
const binName = platform() === "win32" ? "tg-code-daemon.exe" : "tg-code-daemon";
const envBin = process.env.TG_CODE_DAEMON_BIN;
const binPath = envBin ? resolve(envBin) : join(root, "target", "release", binName);
const binSpec = (envBin ? envBin : binPath).replace(/\\/g, "/");

function ensureArrayEntry(text, key, needle, entry) {
  const pattern = new RegExp(`("${key}"\\s*:\\s*\\[)`);
  if (!pattern.test(text)) {
    const closing = text.lastIndexOf("}");
    if (closing < 0) return text;
    return `${text.slice(0, closing)}\n  "${key}": [${JSON.stringify(entry)}]\n${text.slice(closing)}`;
  }
  if (text.includes(needle)) return text;
  return text.replace(pattern, `$1\n    ${JSON.stringify(entry)},`);
}

function updateConfig(name, update) {
  const path = join(configDir, name);
  if (!existsSync(path)) {
    console.log(`  skip ${name} (not found)`);
    return;
  }
  const before = readFileSync(path, "utf8");
  const after = update(before);
  if (after === before) {
    console.log(`  ${name} already configured`);
    return;
  }
  writeFileSync(path, after);
  console.log(`  updated ${name}`);
}

async function downloadLatestBinary() {
  if (process.arch !== "x64") return false;
  const isWin = platform() === "win32";
  const arch = "x86_64";
  const asset = isWin ? `tg-code-daemon-windows-${arch}.zip` : `tg-code-daemon-linux-${arch}.tar.gz`;
  const url = `https://github.com/pamod-madubashana/TG-Code/releases/latest/download/${asset}`;
  console.log(`  downloading ${asset}...`);
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const targetDir = join(root, "target", "release");
    mkdirSync(targetDir, { recursive: true });
    const tmp = join(targetDir, asset);
    writeFileSync(tmp, buf);
    if (isWin) {
      execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${tmp}' -DestinationPath '${targetDir}' -Force`], { stdio: "inherit" });
    } else {
      execFileSync("tar", ["-xzf", tmp, "-C", targetDir], { stdio: "inherit" });
    }
    if (!isWin) execFileSync("chmod", ["+x", binPath]);
    return existsSync(binPath);
  } catch (e) {
    console.log(`  download failed: ${e.message}`);
    return false;
  }
}

console.log("TG-Code install");
console.log(`  repo: ${root}`);
console.log(`  config: ${configDir}`);

if (!envBin && !existsSync(binPath)) {
  const downloaded = await downloadLatestBinary();
  if (!downloaded) {
    console.log("  building daemon (cargo build --release)...");
    execFileSync("cargo", ["build", "--release"], { cwd: root, stdio: "inherit" });
  } else {
    console.log("  downloaded daemon binary");
  }
} else if (envBin) {
  console.log(`  using daemon binary from TG_CODE_DAEMON_BIN: ${envBin}`);
}

console.log("  building TUI plugin...");
execFileSync(
  process.execPath,
  [join(root, "tui", "sidebar", "scripts", "build.mjs")],
  { cwd: root, stdio: "inherit" },
);

updateConfig("opencode.jsonc", (text) =>
  ensureArrayEntry(
    text,
    "plugin",
    repoPath,
    [repoPath, { stream: true, groupId: process.env.TELEGRAM_GROUP_ID ?? "", daemonBin: binSpec }],
  ),
);

updateConfig("opencode.json", (text) =>
  ensureArrayEntry(
    text,
    "plugin",
    repoPath,
    [repoPath, { stream: true, groupId: process.env.TELEGRAM_GROUP_ID ?? "", daemonBin: binSpec }],
  ),
);

updateConfig("tui.jsonc", (text) =>
  ensureArrayEntry(text, "plugin", "tui/sidebar", `file:///${join(root, "tui", "sidebar").replace(/\\/g, "/")}`),
);

updateConfig("tui.json", (text) =>
  ensureArrayEntry(text, "plugin", "tui/sidebar", `file:///${join(root, "tui", "sidebar").replace(/\\/g, "/")}`),
);

if (!process.env.TELEGRAM_BOT_TOKEN) {
  console.log("\nSet TELEGRAM_BOT_TOKEN (and optionally TELEGRAM_GROUP_ID / TELEGRAM_ALLOWED_USERS) before starting opencode.");
}
console.log("\nDone. Restart opencode to load the plugin and sidebar status.");
