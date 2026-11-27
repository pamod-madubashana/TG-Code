import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { Telegram, TGUpdate } from "./telegram.js";
import { UpdateBus } from "./bus.js";
import { BridgeState, DraftState, PendingQuestion } from "./state.js";
import { chunkHtml, toTelegramBlocks, extractMediaRefs, escapeHtml, type MediaRef } from "./format.js";

function sanitizeCommand(name: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (!s) s = "cmd";
  if (!/^[a-z]/.test(s)) s = "c_" + s;
  return s.slice(0, 32);
}

function describeError(err: unknown): string {
  if (typeof err === "string") return err;
  const e = err as { data?: { message?: string }; message?: string; error?: { message?: string } };
  return e?.data?.message ?? e?.message ?? e?.error?.message ?? JSON.stringify(err);
}

function mimeOf(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", json: "application/json",
    csv: "text/csv", zip: "application/zip", py: "text/x-python",
    js: "text/javascript", ts: "text/plain", rs: "text/plain", go: "text/plain",
    sh: "text/x-shellscript", doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
  return map[ext] ?? "application/octet-stream";
}

export class Bridge {
  client: any;
  state: BridgeState;
  tg: Telegram;
  activeChatId: number | null = null;
  private serverUrl: any;
  private v2: any = null;
  private runningMessageId: number | null = null;
  private promptStartedAt = 0;
  private bus: UpdateBus | null = null;
  private promptedPermissions = new Set<string>();

  constructor(client: any, state: BridgeState, serverUrl: any) {
    this.client = client;
    this.state = state;
    this.tg = new Telegram(state.config.token);
    this.serverUrl = serverUrl;
  }

  private async compactSession(sessionId: string): Promise<void> {
    const base = String(this.serverUrl ?? "").replace(/\/$/, "");
    if (!base) throw new Error("server URL unavailable");
    const res = await fetch(`${base}/api/session/${encodeURIComponent(sessionId)}/compact`, { method: "POST" });
    if (!res.ok) throw new Error(`compact failed: ${res.status}`);
  }

  private async replyQuestion(requestID: string, directory: string, answers: string[][]): Promise<void> {
    const base = String(this.serverUrl ?? "").replace(/\/$/, "");
    if (!base) return;
    const url = `${base}/question/${encodeURIComponent(requestID)}/reply?directory=${encodeURIComponent(directory)}`;
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers }),
    });
  }

  private topicStorePath(): string {
    return join(this.state.projectDirectory, ".tg", "topics.json");
  }

  private loadThread(): number | null {
    try {
      const path = this.topicStorePath();
      if (!existsSync(path)) return null;
      const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
      return data[this.state.config.topicName] ?? null;
    } catch {
      return null;
    }
  }

  private saveThread(threadId: number): void {
    try {
      const path = this.topicStorePath();
      let data: Record<string, number> = {};
      if (existsSync(path)) data = JSON.parse(readFileSync(path, "utf8"));
      data[this.state.config.topicName] = threadId;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(data, null, 2));
    } catch {
      // ignore
    }
  }

  async ensureTopic(): Promise<boolean> {
    if (!this.state.config.groupId) return false;
    const saved = this.loadThread();
    if (saved) {
      this.state.threadId = saved;
      this.tg.threadId = saved;
      return false;
    }
    try {
      const id = await this.tg.createForumTopic(this.state.config.groupId, this.state.config.topicName);
      this.state.threadId = id;
      this.tg.threadId = id;
      this.saveThread(id);
      return true;
    } catch {
      // ignore
      return false;
    }
  }

  authorized(chatId: number, userId?: number): boolean {
    if (this.state.config.groupId && chatId === this.state.config.groupId) {
      if (!userId) return false;
      if (this.state.config.allowFrom.length === 0) return true;
      return this.state.config.allowFrom.includes(userId);
    }
    if (this.state.config.allowFrom.length === 0) return true;
    return this.state.config.allowFrom.includes(chatId);
  }

  async start(): Promise<void> {
    const created = await this.ensureTopic();
    await this.loadCommands();
    if (created && this.state.config.groupId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.tg.sendMessage(this.state.config.groupId, `${this.state.config.projectName} created`);
          break;
        } catch (e) {
          if (attempt === 2) console.error("TG-Code: failed to announce topic", e);
          else await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }
    this.bus = new UpdateBus(this.state.projectDirectory);
    this.bus.register(this.state.threadId, this.state.projectDirectory);
    const isPoller = this.bus.tryBecomePoller();
    if (isPoller) void this.pollToBus();
    void this.consumeBus(isPoller);
  }

  private async pollToBus(): Promise<void> {
    while (this.state.running) {
      try {
        const updates = await this.tg.getUpdates(this.state.botOffset);
        for (const u of updates) {
          this.state.botOffset = u.update_id + 1;
          await this.bus?.publish(u);
        }
        this.bus?.keepAlive();
      } catch {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  private async consumeBus(isPoller: boolean): Promise<void> {
    let amPoller = isPoller;
    let tick = 0;
    while (this.state.running) {
      if (!amPoller && ++tick % 20 === 0) {
        amPoller = this.bus?.tryBecomePoller() ?? false;
        if (amPoller) void this.pollToBus();
      }
      try {
        const updates = (await this.bus?.readNew()) ?? [];
        for (const u of updates) {
          const update = u as TGUpdate;
          const threadId = update.message?.message_thread_id ?? null;
          if (threadId != null) {
            if (threadId !== this.state.threadId) continue;
          } else if (update.callback_query) {
            const raw = update.callback_query.data ?? "";
            const separator = raw.indexOf("|");
            if (separator > 0) {
              if (raw.slice(0, separator) !== this.bus?.id) continue;
            } else if (!amPoller) {
              continue;
            }
          } else if (!amPoller) {
            continue;
          }
          await this.handleUpdate(update);
        }
        if (amPoller) this.bus?.keepAlive();
      } catch (e) {
        console.error("TG-Code: bus consume error", e);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  async dispose(): Promise<void> {
    this.state.running = false;
    this.bus?.release();
  }

  async loadCommands(): Promise<void> {
    const bridgeCmds = [
      { command: "status", description: "Show active session and project" },
      { command: "project", description: "Show current project" },
      { command: "projects", description: "List projects" },
      { command: "sessions", description: "List and switch sessions" },
      { command: "attach", description: "Attach to a session by ID" },
      { command: "abort", description: "Abort current session" },
      { command: "compact", description: "Compact the active session" },
      { command: "help", description: "Show help" },
    ];
    const seen = new Set(bridgeCmds.map((c) => c.command));
    const ocCmds: { command: string; description: string }[] = [];
    try {
      const r = await this.client.command.list({ query: { directory: this.state.config.directory } });
      const list = (r as any)?.data ?? r ?? [];
      for (const c of list) {
        const tg = sanitizeCommand(c.name);
        if (!tg || seen.has(tg)) continue;
        seen.add(tg);
        this.state.commands.set(tg, c.name);
        ocCmds.push({ command: tg, description: String(c.description || c.name).slice(0, 256) });
      }
    } catch {
      // ignore
    }
    const all = [...bridgeCmds, ...ocCmds].slice(0, 100);
    try {
      await this.tg.setMyCommands(all);
    } catch {
      // ignore
    }
  }

  async handleUpdate(u: TGUpdate): Promise<void> {
    if (u.stopped_message_generation) {
      const chatId = u.stopped_message_generation.chat.id;
      if (this.state.activeSessionId && this.authorized(chatId)) {
        await this.client.session.abort({ path: { id: this.state.activeSessionId }, query: { directory: this.state.config.directory } });
      }
      return;
    }

    if (u.callback_query) {
      const cq = u.callback_query;
      const chatId = cq.message?.chat.id;
      if (!chatId || !this.authorized(chatId, cq.from?.id)) return;
      const rawData = cq.data ?? "";
      const separator = rawData.indexOf("|");
      const data = separator > 0 ? rawData.slice(separator + 1) : rawData;
      if (data.startsWith("perm:")) {
        const [, decision, permId] = data.split(":");
        const reply = decision === "allow" ? "once" : decision === "always" ? "always" : "reject";
        try {
          await this.replyPermission(permId, reply);
        } catch (e) {
          console.error("TG-Code: permission reply failed", e);
        }
        const pending = this.state.pending.get(permId);
        if (pending) {
          pending.resolve(reply === "reject" ? "deny" : "allow");
          this.state.pending.delete(permId);
        }
        await this.tg.answerCallbackQuery(cq.id, "Recorded");
        await this.tg.editMessageText(chatId, cq.message!.message_id, `${escapeHtml(cq.message?.text ?? "")}\n\nResolved: ${decision}`);
      } else if (data.startsWith("sess:")) {
        const sid = data.slice(5);
        this.state.activeSessionId = sid;
        const label = cq.message?.reply_markup?.inline_keyboard
          ?.flat()
          .find((b) => b.callback_data === rawData)?.text ?? sid;
        await this.tg.answerCallbackQuery(cq.id, "Selected");
        await this.tg.editMessageText(chatId, cq.message!.message_id, `${escapeHtml(label)} selected`);
      } else if (data.startsWith("q:")) {
        const [, reqId, qIdxStr, optIdxStr] = data.split(":");
        const pending = this.state.pendingQuestions.get(reqId);
        if (pending) {
          const qIdx = Number(qIdxStr);
          const optIdx = Number(optIdxStr);
          const label = pending.questions[qIdx]?.options?.[optIdx]?.label;
          if (!pending.answers[qIdx]) pending.answers[qIdx] = [];
          if (label) pending.answers[qIdx] = [label];
          await this.tg.answerCallbackQuery(cq.id, "Selected");
          if (qIdx + 1 < pending.questions.length) {
            pending.current = qIdx + 1;
            await this.sendQuestion(pending);
          } else {
            try {
              await this.replyQuestion(reqId, this.state.config.directory, pending.answers);
            } catch {
              // ignore
            }
            this.state.pendingQuestions.delete(reqId);
            await this.tg.sendMessage(chatId, "✅ Answered.");
          }
        }
      }
      return;
    }

    const msg = u.message;
    const mediaItem = msg?.photo?.length ? msg.photo[msg.photo.length - 1] : msg?.document;
    if (!msg || (!msg.text && !mediaItem)) return;
    const chatId = msg.chat.id;
    if (!this.authorized(chatId, msg.from?.id)) return;

    if (this.state.config.groupId && chatId === this.state.config.groupId) {
      if (this.state.threadId && msg.message_thread_id && msg.message_thread_id !== this.state.threadId) return;
      if (!msg.message_thread_id && this.state.threadId) return;
    }

    if (this.state.config.allowFrom.length === 0) {
      await this.tg.sendMessage(chatId, `Your chat id: <code>${chatId}</code>\nAdd it to allowFrom and restart.`);
      return;
    }

    this.activeChatId = chatId;
    const text = (msg.text ?? "").trim();

    if (text.startsWith("/")) {
      const parts = text.slice(1).split(/\s+/);
      const cmd = parts[0].toLowerCase().split("@")[0];
      const args = parts.slice(1).join(" ");
      if (cmd === "start" || cmd === "help") {
        await this.tg.sendMessage(chatId, "TG-Code bridge.\nCommands: /status /project /projects /sessions /attach <id> /abort /cancel /stream /final /all /help\nOpenCode commands are also available.");
        return;
      }
      if (cmd === "status") {
        await this.tg.sendMessage(chatId, `Active session: ${this.state.activeSessionId ?? "(none)"}\nProject: ${this.state.projectDirectory}\nMode: ${this.state.config.stream ? "all messages" : "final only"}`);
        return;
      }
      if (cmd === "stream" || cmd === "mode") {
        this.state.config.stream = !this.state.config.stream;
        await this.tg.sendMessage(chatId, `Mode: ${this.state.config.stream ? "all messages" : "final only"}`);
        return;
      }
      if (cmd === "final") {
        this.state.config.stream = false;
        await this.tg.sendMessage(chatId, "Mode: final only");
        return;
      }
      if (cmd === "all") {
        this.state.config.stream = true;
        await this.tg.sendMessage(chatId, "Mode: all messages");
        return;
      }
      if (cmd === "project") {
        await this.handleProject(chatId);
        return;
      }
      if (cmd === "projects") {
        await this.handleProjects(chatId);
        return;
      }
      if (cmd === "sessions") {
        await this.handleSessions(chatId);
        return;
      }
      if (cmd === "attach") {
        this.state.activeSessionId = args.trim() || this.state.activeSessionId;
        await this.tg.sendMessage(chatId, `Attached ${this.state.activeSessionId}`);
        return;
      }
      if (cmd === "abort" || cmd === "cancel") {
        if (this.state.activeSessionId) {
          await this.client.session.abort({ path: { id: this.state.activeSessionId }, query: { directory: this.state.config.directory } });
          await this.tg.sendMessage(chatId, "Aborted.");
        }
        return;
      }
      if (cmd === "new") {
        await this.handleNewSession(chatId, true, true);
        return;
      }
      if (cmd === "compact") {
        if (!this.state.activeSessionId) {
          await this.tg.sendMessage(chatId, "No active session.");
          return;
        }
        try {
          await this.compactSession(this.state.activeSessionId);
          await this.tg.sendMessage(chatId, "✅ Compacted.");
        } catch (e) {
          await this.tg.sendMessage(chatId, `❌ ${escapeHtml(describeError(e))}`);
        }
        return;
      }
      // OpenCode command
      const ocName = this.state.commands.get(cmd);
      if (ocName && this.state.activeSessionId) {
        await this.client.session.command({
          path: { id: this.state.activeSessionId },
          query: { directory: this.state.config.directory },
          body: { command: ocName, arguments: args },
        });
        this.runningMessageId = await this.tg.sendMessage(chatId, "⏳ Running…");
        return;
      }
      await this.tg.sendMessage(chatId, `Unknown command: ${cmd}`);
      return;
    }

    const parts = await this.incomingParts(msg);
    if (parts === null) return;
    await this.runPrompt(chatId, text, parts);
  }

  private async incomingParts(msg: NonNullable<TGUpdate["message"]>): Promise<any[] | null> {
    const item = msg.photo?.length ? msg.photo[msg.photo.length - 1] : msg.document;
    if (!item) return [];
    if (msg.document?.file_size && msg.document.file_size > 10 * 1024 * 1024) {
      await this.tg.sendMessage(msg.chat.id, "Attachment is larger than 10 MB and was skipped.");
      return null;
    }
    try {
      const { data, path } = await this.tg.downloadFile(item.file_id);
      const mime = msg.document?.mime_type ?? mimeOf(path);
      const filename = msg.document?.file_name ?? basename(path);
      const url = `data:${mime};base64,${Buffer.from(data).toString("base64")}`;
      return [{ type: "file", mime, filename, url }];
    } catch (e) {
      console.error("TG-Code: failed to download attachment", e);
      return null;
    }
  }

  async runPrompt(chatId: number, text: string, extraParts: any[] = []): Promise<void> {
    if (!this.state.activeSessionId) {
      await this.handleNewSession(chatId, false);
    }
    const sid = this.state.activeSessionId;
    if (!sid) {
      await this.tg.sendMessage(chatId, "Could not create session.");
      return;
    }
    this.resetDraft(sid);
    this.promptStartedAt = Date.now();
    await this.tg.sendChatAction(chatId, "typing");
    const parts = [{ type: "text", text: text || "See attached file." }, ...extraParts];
    try {
      await this.client.session.promptAsync({
        path: { id: sid },
        query: { directory: this.state.config.directory },
        body: { parts },
      });
    } catch (e) {
      await this.tg.sendMessage(chatId, `❌ ${escapeHtml(describeError(e))}`);
      return;
    }
    this.runningMessageId = await this.tg.sendMessage(chatId, "⏳ Running…");
  }

  private async clearRunning(chatId: number): Promise<void> {
    if (this.runningMessageId == null) return;
    const id = this.runningMessageId;
    this.runningMessageId = null;
    try {
      await this.tg.deleteMessage(chatId, id);
    } catch {
      // ignore
    }
  }

  async handleNewSession(chatId: number, notify = true, forceNew = false): Promise<void> {
    let id: string | null = null;
    if (!forceNew) {
      try {
        const r = await this.client.session.list({ query: { directory: this.state.config.directory } });
        const list = (r as any)?.data ?? r ?? [];
        const sorted = [...list]
          .filter((s: any) => !s?.parentID && !s?.parentId && !s?.parent_id)
          .sort((a: any, b: any) => (b?.time?.updated ?? b?.updated ?? 0) - (a?.time?.updated ?? a?.updated ?? 0));
        id = sorted[0]?.id ?? null;
      } catch {
        // ignore
      }
    }
    if (!id) {
      const r = await this.client.session.create({ query: { directory: this.state.config.directory } });
      id = (r as any)?.data?.id ?? (r as any)?.id ?? null;
    }
    this.state.activeSessionId = id;
    if (notify && id) await this.tg.sendMessage(chatId, `Attached ${id}`);
  }

  async handleProject(chatId: number): Promise<void> {
    try {
      const r = await this.client.project.current({ query: { directory: this.state.config.directory } });
      const p = (r as any)?.data ?? r;
      await this.tg.sendMessage(chatId, `Project: ${escapeHtml(String(p?.name ?? ""))}\nPath: ${escapeHtml(String(p?.directory ?? this.state.config.directory))}`);
    } catch {
      await this.tg.sendMessage(chatId, `Project path: ${escapeHtml(this.state.config.directory)}`);
    }
  }

  async handleProjects(chatId: number): Promise<void> {
    try {
      const r = await this.client.project.list();
      const list = (r as any)?.data ?? r ?? [];
      const lines = list.slice(0, 20).map((p: any) => `- ${escapeHtml(String(p?.name ?? p?.directory ?? ""))}`);
      await this.tg.sendMessage(chatId, lines.length ? `Projects:\n${lines.join("\n")}` : "No projects.");
    } catch {
      await this.handleProject(chatId);
    }
  }

  async handleSessions(chatId: number): Promise<void> {
    try {
      const r = await this.client.session.list({ query: { directory: this.state.config.directory } });
      const list = (r as any)?.data ?? r ?? [];
      const recent = list.slice(0, 12);
      const lines = recent.map((s: any) => `- <code>${escapeHtml(String(s.id))}</code> ${escapeHtml(String(s.title ?? ""))}`);
      const pid = this.bus?.id ?? "local";
      const buttons = recent.map((s: any) => [{ text: String(s.title || s.id).slice(0, 40), callback_data: `${pid}|sess:${s.id}` }]);
      await this.tg.sendMessage(chatId, lines.length ? `Sessions:\n${lines.join("\n")}` : "No sessions.", { reply_markup: { inline_keyboard: buttons } });
    } catch (e) {
      await this.tg.sendMessage(chatId, `Failed to list sessions: ${escapeHtml(String(e))}`);
    }
  }

  async sendQuestion(pending: any): Promise<void> {
    const chatId = pending.chatId;
    const q = pending.questions[pending.current];
    if (!q) return;
    const short = q.options.every((o: any) => String(o.label).split(/\s+/).length <= 5);
    let text = `${escapeHtml(q.question)}`;
    const buttons: any[] = [];
    if (short) {
      for (let i = 0; i < q.options.length; i++) {
        const o = q.options[i];
        buttons.push([{ text: String(o.label).slice(0, 64), callback_data: `${this.bus?.id ?? "local"}|q:${pending.requestID}:${pending.current}:${i}` }]);
      }
      if (q.options.some((o: any) => o.description)) {
        text += "\n" + q.options.map((o: any, i: number) => `${i + 1}. ${escapeHtml(o.label)}${o.description ? " — " + escapeHtml(o.description) : ""}`).join("\n");
      }
    } else {
      text += "\n" + q.options.map((o: any, i: number) => `${i + 1}. ${escapeHtml(o.label)}${o.description ? " — " + escapeHtml(o.description) : ""}`).join("\n");
      for (let i = 0; i < q.options.length; i++) {
        buttons.push([{ text: String(i + 1), callback_data: `${this.bus?.id ?? "local"}|q:${pending.requestID}:${pending.current}:${i}` }]);
      }
    }
    await this.tg.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
  }

  private async replyPermission(requestId: string, reply: string): Promise<void> {
    const base = String(this.serverUrl ?? "").replace(/\/$/, "");
    if (!base) throw new Error("server URL unavailable");
    const url = `${base}/permission/${encodeURIComponent(requestId)}/reply?directory=${encodeURIComponent(this.state.config.directory)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reply, message: "via Telegram" }),
    });
    if (!res.ok) throw new Error(`permission reply failed: ${res.status}`);
  }

  private async promptPermission(id: string, name: string, patterns: string[]): Promise<void> {
    if (!id || this.promptedPermissions.has(id)) return;
    this.promptedPermissions.add(id);
    const chatId = this.activeChatId ?? this.state.config.groupId ?? null;
    if (!chatId) return;
    const msg = [
      "Permission requested:",
      `<b>${escapeHtml(name || "tool")}</b>`,
      ...patterns.map((p) => `<code>${escapeHtml(p)}</code>`),
    ].join("\n");
    await this.tg.sendMessage(chatId, msg, {
      reply_markup: {
        inline_keyboard: [[
          { text: "Allow once", callback_data: `${this.bus?.id ?? "local"}|perm:allow:${id}` },
          { text: "Always", callback_data: `${this.bus?.id ?? "local"}|perm:always:${id}` },
          { text: "Reject", callback_data: `${this.bus?.id ?? "local"}|perm:deny:${id}` },
        ]],
      },
    });
  }

  resetDraft(sessionId: string): void {
    this.state.drafts.clear();
  }

  async onEvent(event: any): Promise<void> {
    const type = event?.type;
    if (type === "permission.asked" || type === "permission.v2.asked") {
      const props = event?.properties ?? {};
      const data = props.data ?? props;
      await this.promptPermission(
        String(data.id ?? data.requestID ?? props.id ?? ""),
        String(data.permission ?? props.permission ?? "tool"),
        Array.isArray(data.patterns) ? data.patterns : Array.isArray(props.patterns) ? props.patterns : [],
      );
      return;
    }
    if (type === "session.created") {
      const id = event?.properties?.info?.id ?? event?.properties?.sessionID;
      if (id && !this.state.activeSessionId) this.state.activeSessionId = id;
    }
    if (type === "question.asked") {
      const props = event?.properties;
      const sid = props?.sessionID;
      if (sid && sid === this.state.activeSessionId && this.activeChatId) {
        const reqId = props.id;
        const pending: PendingQuestion = {
          requestID: reqId,
          sessionID: sid,
          chatId: this.activeChatId,
          questions: props.questions ?? [],
          answers: [],
          current: 0,
        };
        this.state.pendingQuestions.set(reqId, pending);
        await this.sendQuestion(pending);
      }
      return;
    }
    if (type === "message.part.updated") {
      const part = event?.properties?.part;
      const delta = event?.properties?.delta;
      if (part?.type === "text" && part?.sessionID === this.state.activeSessionId && delta) {
        await this.streamDelta(part.messageID, delta);
      }
    }
    if (type === "session.idle") {
      const sid = event?.properties?.sessionID;
      if (sid && sid === this.state.activeSessionId) await this.finalizeStream(sid);
    }
    if (type === "session.error") {
      const sid = event?.properties?.sessionID;
      if (!sid || sid === this.state.activeSessionId) {
        if (this.activeChatId) {
          await this.clearRunning(this.activeChatId);
          const err = event?.properties?.error ?? "Unknown error";
          await this.tg.sendMessage(this.activeChatId, `❌ ${escapeHtml(describeError(err))}`);
        }
      }
    }
  }

  async streamDelta(messageId: string, delta: string): Promise<void> {
    const chatId = this.activeChatId;
    if (!chatId) return;
    let draft = this.state.drafts.get(messageId);
    if (!draft) {
      draft = { chatId, draftId: this.state.draftCounter++, text: "", lastSent: 0, timer: null };
      this.state.drafts.set(messageId, draft);
    }
    draft.text += delta;
    if (!this.state.config.stream) return;
    const now = Date.now();
    if (now - draft.lastSent >= 1000) {
      draft.lastSent = now;
      await this.tg.sendMessageDraft(chatId, draft.draftId, draft.text);
    } else {
      if (draft.timer) clearTimeout(draft.timer);
      draft.timer = setTimeout(async () => {
        draft!.lastSent = Date.now();
        await this.tg.sendMessageDraft(chatId, draft!.draftId, draft!.text);
      }, 1000 - (now - draft.lastSent));
    }
  }

  private recentFiles(since: number): string[] {
    const root = this.state.projectDirectory;
    const skip = new Set(["node_modules", ".git", ".tg", "dist", "target", "build", ".cache"]);
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 3 || found.length >= 5) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (skip.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path, depth + 1);
        } else if (entry.isFile()) {
          try {
            const st = statSync(path);
            if (st.mtimeMs >= since && st.size > 0 && st.size <= 10 * 1024 * 1024) found.push(path);
          } catch {
            // ignore
          }
        }
      }
    };
    walk(root, 0);
    return found;
  }

  private async sendMediaFiles(chatId: number, refs: MediaRef[]): Promise<void> {
    for (const ref of refs) {
      if (!existsSync(ref.path)) continue;
      try {
        const data = readFileSync(ref.path);
        if (data.length > 10 * 1024 * 1024) continue;
        const name = basename(ref.path);
        const mime = mimeOf(name);
        const image = ref.image || mime.startsWith("image/");
        if (image) await this.tg.sendPhoto(chatId, data, name, mime, escapeHtml(name));
        else await this.tg.sendDocument(chatId, data, name, mime, escapeHtml(name));
      } catch (e) {
        console.error("TG-Code: failed to send attachment", e);
      }
    }
  }

  async finalizeStream(sessionId: string): Promise<void> {
    const chatId = this.activeChatId;
    if (!chatId) return;
    await this.clearRunning(chatId);
    // clear timers
    for (const d of this.state.drafts.values()) {
      if (d.timer) clearTimeout(d.timer);
    }
    // Prefer accumulated stream text (works for TUI-driven sessions too).
    let text = Array.from(this.state.drafts.values())
      .map((d) => d.text)
      .join("\n")
      .trim();
    if (!text) {
      try {
        const r = await this.client.session.messages({
          path: { id: sessionId },
          query: { directory: this.state.config.directory },
        });
        const msgs = (r as any)?.data ?? r;
        const last = Array.isArray(msgs) ? [...msgs].reverse().find((m: any) => m?.info?.role === "assistant") : null;
        text = last?.parts?.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") ?? "";
      } catch {
        // ignore
      }
    }
    if (text.trim()) {
      for (const part of chunkHtml(toTelegramBlocks(text))) {
        await this.tg.sendMessage(chatId, part);
      }
    } else {
      await this.tg.sendMessage(chatId, "✅ Done.");
    }

    const refs = extractMediaRefs(text);
    const seen = new Set(refs.map((r) => r.path));
    for (const path of this.recentFiles(this.promptStartedAt)) {
      if (seen.has(path)) continue;
      seen.add(path);
      refs.push({ path, image: mimeOf(path).startsWith("image/") });
    }
    await this.sendMediaFiles(chatId, refs);
    this.state.drafts.clear();
  }
}
