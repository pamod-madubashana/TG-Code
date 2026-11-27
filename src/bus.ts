import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface Lease {
  id: string;
  ts: number;
}

export class UpdateBus {
  readonly id: string;
  private root: string;
  private leasePath: string;
  private updatesPath: string;
  private cursorPath: string;
  private regPath: string;

  constructor(directory: string) {
    this.id = createHash("sha256").update(directory).digest("hex").slice(0, 16);
    this.root = join(homedir(), ".config", "opencode", "tg-code-bus");
    this.leasePath = join(this.root, "poller.json");
    this.updatesPath = join(this.root, "updates.jsonl");
    this.cursorPath = join(this.root, "cursors", `${this.id}.json`);
    this.regPath = join(this.root, "instances", `${this.id}.json`);
    mkdirSync(join(this.root, "cursors"), { recursive: true });
    mkdirSync(join(this.root, "instances"), { recursive: true });
  }

  register(topicId: number | null, directory: string): void {
    writeFileSync(this.regPath, JSON.stringify({ id: this.id, topicId, directory, ts: Date.now() }));
  }

  tryBecomePoller(): boolean {
    let lease: Lease | null = null;
    try {
      lease = JSON.parse(readFileSync(this.leasePath, "utf8")) as Lease;
    } catch {
      // ignore
    }
    if (lease?.id === this.id) {
      this.keepAlive();
      return true;
    }
    if (lease && Date.now() - lease.ts < 20000) return false;
    try {
      writeFileSync(this.leasePath, JSON.stringify({ id: this.id, ts: Date.now() }), { flag: "wx" });
      return true;
    } catch {
      try {
        const current = JSON.parse(readFileSync(this.leasePath, "utf8")) as Lease;
        if (current.id === this.id) {
          this.keepAlive();
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    }
  }

  keepAlive(): void {
    try {
      writeFileSync(this.leasePath, JSON.stringify({ id: this.id, ts: Date.now() }));
    } catch {
      // ignore
    }
  }

  release(): void {
    try {
      const lease = JSON.parse(readFileSync(this.leasePath, "utf8")) as Lease;
      if (lease.id === this.id) writeFileSync(this.leasePath, JSON.stringify({ id: "", ts: 0 }));
    } catch {
      // ignore
    }
  }

  async publish(update: unknown): Promise<void> {
    appendFileSync(this.updatesPath, `${JSON.stringify(update)}\n`);
  }

  async readNew(): Promise<unknown[]> {
    if (!existsSync(this.updatesPath)) return [];
    let cursor = 0;
    try {
      cursor = Number((JSON.parse(readFileSync(this.cursorPath, "utf8")) as { line: number }).line) || 0;
    } catch {
      // ignore
    }
    const lines = readFileSync(this.updatesPath, "utf8").split("\n").filter(Boolean);
    if (lines.length <= cursor) return [];
    const fresh = lines.slice(cursor);
    writeFileSync(this.cursorPath, JSON.stringify({ line: lines.length }));
    const out: unknown[] = [];
    for (const line of fresh) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore
      }
    }
    return out;
  }
}
