import { randomBytes } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { isAbsolute, join, basename } from "node:path";
import { createOpencodeClient, OpencodeClient } from "@opencode-ai/sdk/v2";
import { Telegram, TGUpdate } from "../telegram/client.js";
import { debug, writeStatus } from "../shared/debug.js";
import {
  daemonJson,
  ensureDaemon,
  subscribe,
  type DaemonConnection,
} from "../daemon/client.js";
import { BridgeState, DraftState, PendingQuestion } from "./state.js";
import { chunkHtml, toTelegramBlocks, extractMediaRefs, escapeHtml, type MediaRef } from "../telegram/format.js";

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

function toPromptInput(text: string, parts: any[]): { text: string; files?: Array<{ uri: string; name?: string }> } {
  const files = parts
    .filter((part) => part?.type === "file" && typeof part.url === "string")
    .map((part) => ({ uri: String(part.url), name: part.filename ? String(part.filename) : undefined }));
  return {
    text: text || "See attached file.",
    files: files.length ? files : undefined,
  };
}

type CallbackEntry =
  | { kind: "permission"; requestId: string; decision: "once" | "always" | "reject" }
  | { kind: "question"; requestID: string; qIdx: number; optIdx: number }
  | { kind: "question-custom"; requestID: string; qIdx: number }
  | { kind: "session"; sessionId: string };

export class Bridge {
  client: any;
  state: BridgeState;
  tg: Telegram;
  activeChatId: number | null = null;
  private serverUrl: any;
  private v2: ReturnType<typeof createOpencodeClient> | null = null;
  private runningMessageId: number | null = null;
  private unsubscribe: (() => void) | null = null;
  private promptedPermissions = new Set<string>();
  private lastEventErrorLog = 0;
  private busy = false;
  private awaitingFinal = false;
  private assistantMessages = new Set<string>();
  private finalizedMessages = new Set<string>();
  private userMessages = new Set<string>();
  private partTypes = new Map<string, string>();
  private callbacks = new Map<string, CallbackEntry>();
  private compactingSessions = new Set<string>();
  private compactionMessages = new Set<string>();

  constructor(client: any, state: BridgeState, serverUrl: any) {
    this.client = client;
    this.state = state;
    this.tg = new Telegram(state.conn, state.config.token);
    this.serverUrl = serverUrl;
    try {
      const baseClient = (client as any)?._client;
      if (baseClient) {
        this.v2 = new OpencodeClient({ client: baseClient } as any);
        debug("v2 client ready via plugin client");
      } else if (serverUrl) {
        this.v2 = createOpencodeClient({
          baseUrl: String(serverUrl).replace(/\/$/, ""),
          directory: state.config.directory,
        });
        debug(`v2 client ready baseUrl=${String(serverUrl).replace(/\/$/, "")}`);
      }
    } catch (error) {
      debug(`v2 client init failed: ${String(error)}`);
    }
  }

  private registerCallback(entry: CallbackEntry): string {
    const token = `c:${randomBytes(4).toString("hex")}`;
    this.callbacks.set(token, entry);
    return token;
  }

  private resolveCallback(data: string): CallbackEntry | undefined {
    const entry = this.callbacks.get(data);
    if (entry) this.callbacks.delete(data);
    return entry;
  }

  private forgetCallbacks(predicate: (entry: CallbackEntry) => boolean): void {
    for (const [data, entry] of this.callbacks) {
      if (predicate(entry)) this.callbacks.delete(data);
    }
  }

  private setCompacting(sessionId: string, messageId?: string): void {
    this.compactingSessions.add(sessionId);
    if (messageId) this.compactionMessages.add(messageId);
    writeStatus("compacting", undefined, sessionId);
  }

  private clearCompacting(sessionId: string): void {
    this.compactingSessions.delete(sessionId);
    for (const [messageId, draft] of this.state.drafts) {
      if (draft.sessionId === sessionId) this.state.drafts.delete(messageId);
    }
    writeStatus("connected", undefined, sessionId);
  }

  private targetChatId(): number | null {
    return this.activeChatId ?? this.state.config.groupId ?? null;
  }

  private setActiveSession(sessionId?: string): void {
    if (!sessionId || sessionId === this.state.activeSessionId) return;
    this.state.activeSessionId = sessionId;
    this.resetDraft(sessionId);
  }

  private isAssistantMessage(messageId?: string): boolean {
    if (!messageId || this.userMessages.has(messageId) || this.compactionMessages.has(messageId)) {
      return false;
    }
    this.assistantMessages.add(messageId);
    return true;
  }

  private isTextPart(part: any): boolean {
    if (!part || part.type !== "text" || part.ignored || part.synthetic) return false;
    const meta = part.metadata;
    if (meta?.kind === "reasoning" || meta?.type === "reasoning" || meta?.thinking === true) {
      return false;
    }
    return true;
  }

  private sessionIdOf(input: any): string | undefined {
    return (
      input?.sessionID ??
      input?.sessionId ??
      input?.session?.id ??
      input?.session?.ID ??
      undefined
    );
  }

  private v2Options(): { headers: Record<string, string> } {
    return {
      headers: {
        "x-opencode-directory": encodeURIComponent(String(this.state.config.directory ?? "")),
      },
    };
  }

  private async isSessionRunning(sid: string): Promise<boolean> {
    if (!this.v2) return this.busy;
    try {
      const result = await this.v2.v2.session.active(this.v2Options());
      if (result.error) return this.busy;
      const entry = (result.data as Record<string, unknown> | undefined)?.[sid];
      return (entry as { type?: string } | undefined)?.type === "running" || this.busy;
    } catch {
      return this.busy;
    }
  }

  private async selectTuiSession(sid: string): Promise<void> {
    if (!this.v2) return;
    try {
      const result = await this.v2.tui.selectSession({ sessionID: sid }, this.v2Options());
      if (result.error) debug(`tui select failed: ${JSON.stringify(result.error)}`);
    } catch (error) {
      debug(`tui select error: ${String(error)}`);
    }
  }

  private async compactSession(sessionId: string): Promise<void> {
    if (this.v2) {
      const result = await this.v2.v2.session.compact({ sessionID: sessionId }, this.v2Options());
      if (result.error) throw result.error;
      return;
    }
    const base = String(this.serverUrl ?? "").replace(/\/$/, "");
    if (!base) throw new Error("server URL unavailable");
    const res = await fetch(`${base}/api/session/${encodeURIComponent(sessionId)}/compact`, { method: "POST" });
    if (!res.ok) throw new Error(`compact failed: ${res.status}`);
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

  private async registerWithDaemon(conn: DaemonConnection): Promise<void> {
    const registration = await daemonJson<{ threadId: number | null }>(
      conn,
      "/api/register",
      {
        client_id: this.state.clientId,
        project_id: this.state.projectId,
        directory: this.state.config.directory,
        topic_name: this.state.config.topicName,
        token: this.state.config.token,
        group_id: this.state.config.groupId ?? null,
        thread_id: null,
      },
    );
    if (registration.threadId) {
      this.state.threadId = registration.threadId;
      this.tg.threadId = registration.threadId;
    }
  }

  private async reconnect(): Promise<DaemonConnection> {
    const conn = await ensureDaemon(this.state.daemonBin);
    this.state.conn = conn;
    this.tg.conn = conn;
    await this.registerWithDaemon(conn);
    return conn;
  }

  async start(): Promise<void> {
    await this.registerWithDaemon(this.state.conn);
    await this.loadCommands();
    this.unsubscribe = subscribe(
      () => this.reconnect(),
      this.state.clientId,
      (update) => {
        writeStatus("connected");
        void this.handleUpdate(update as TGUpdate);
      },
      (error) => {
        const now = Date.now();
        if (now - this.lastEventErrorLog < 10_000) return;
        this.lastEventErrorLog = now;
        writeStatus("error", String(error));
        console.error("TG-Code: daemon event error", error);
      },
    );
  }

  async dispose(): Promise<void> {
    this.state.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    try {
      await daemonJson(this.state.conn, "/api/unregister", {
        client_id: this.state.clientId,
      });
    } catch {
      // ignore
    }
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
      const registered = this.resolveCallback(rawData);
      const separator = rawData.indexOf("|");
      const legacy = separator > 0 ? rawData.slice(separator + 1) : rawData;
      const data = registered
        ? registered.kind === "permission"
          ? `perm:${registered.decision === "once" ? "allow" : registered.decision === "always" ? "always" : "deny"}:${registered.requestId}`
          : registered.kind === "session"
            ? `sess:${registered.sessionId}`
            : registered.kind === "question-custom"
              ? `qc:${registered.requestID}:${registered.qIdx}`
              : `q:${registered.requestID}:${registered.qIdx}:${registered.optIdx}`
        : legacy;
      debug(`callback ${data}`);
      if (data.startsWith("perm:")) {
        const [, decision, permId] = data.split(":");
        const reply = decision === "allow" ? "once" : decision === "always" ? "always" : "reject";
        try {
          await this.replyPermission(permId, reply);
        } catch (e) {
          debug(`permission reply failed: ${String(e)}`);
          console.error("TG-Code: permission reply failed", e);
        }
        const pending = this.state.pending.get(permId);
        if (pending) {
          pending.resolve(reply === "reject" ? "deny" : "allow");
          this.state.pending.delete(permId);
        }
        this.forgetCallbacks((entry) => entry.kind === "permission" && entry.requestId === permId);
        writeStatus("connected", undefined, this.state.activeSessionId ?? undefined);
        await this.tg.answerCallbackQuery(cq.id, "Recorded");
        await this.tg.editMessageText(chatId, cq.message!.message_id, `${escapeHtml(cq.message?.text ?? "")}\n\nResolved: ${decision}`);
      } else if (data.startsWith("sess:")) {
        const sid = data.slice(5);
        this.state.activeSessionId = sid;
        this.forgetCallbacks((entry) => entry.kind === "session" && entry.sessionId === sid);
        const label = cq.message?.reply_markup?.inline_keyboard
          ?.flat()
          .find((b) => b.callback_data === rawData)?.text ?? sid;
        await this.tg.answerCallbackQuery(cq.id, "Selected");
        await this.tg.editMessageText(chatId, cq.message!.message_id, `${escapeHtml(label)} selected`);
      } else if (data.startsWith("qc:")) {
        const [, reqId, qIdxStr] = data.split(":");
        const pending = this.state.pendingQuestions.get(reqId);
        if (pending) {
          pending.current = Number(qIdxStr);
          pending.awaitingCustom = true;
          await this.tg.answerCallbackQuery(cq.id, "Type your answer in chat");
          const question = pending.questions[pending.current];
          const customText = `<b>${escapeHtml(String(question?.header ?? "Custom answer"))}</b>\n${escapeHtml(String(question?.question ?? ""))}`;
          if (pending.messageId) {
            await this.tg.editMessageText(chatId, pending.messageId, customText, {
              reply_markup: { inline_keyboard: [] },
            });
          }
          pending.customReplyMessageId = await this.tg.sendMessage(
            chatId,
            "Reply to this message with your answer…",
            { reply_markup: { force_reply: true } },
          );
          writeStatus("question", undefined, pending.sessionID);
        }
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
            await this.completeQuestion(pending, chatId);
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

    const customPending = Array.from(this.state.pendingQuestions.values()).find(
      (pending) => pending.awaitingCustom && pending.chatId === chatId,
    );
    if (customPending && text && !text.startsWith("/")) {
      customPending.awaitingCustom = false;
      customPending.answers[customPending.current] = [text];
      await this.completeQuestion(customPending, chatId);
      return;
    }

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
        const sid = this.state.activeSessionId;
        this.setCompacting(sid);
        try {
          await this.compactSession(sid);
          setTimeout(() => {
            if (this.compactingSessions.has(sid)) this.clearCompacting(sid);
          }, 10_000);
        } catch (e) {
          writeStatus("error", describeError(e), sid);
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
    this.activeChatId = chatId;
    if (!this.state.activeSessionId) {
      await this.handleNewSession(chatId, false);
    }
    const sid = this.state.activeSessionId;
    if (!sid) {
      await this.tg.sendMessage(chatId, "Could not create session.");
      return;
    }
    const running = await this.isSessionRunning(sid);
    const queued = running && !!this.v2;
    debug(`runPrompt sid=${sid} busy=${this.busy} running=${running} queued=${queued} text=${text.slice(0, 120)}`);
    if (!queued) {
      this.busy = true;
      this.awaitingFinal = true;
      this.resetDraft(sid);
      await this.tg.sendChatAction(chatId, "typing");
    }
    try {
      if (this.v2) {
        await this.selectTuiSession(sid);
        const result = await this.v2.v2.session.prompt(
          {
            sessionID: sid,
            prompt: toPromptInput(text, extraParts),
            delivery: queued ? "queue" : undefined,
          },
          this.v2Options(),
        );
        if (result.error) throw result.error;
        debug(`prompt accepted sid=${sid} queued=${queued}`);
      } else {
        const parts = [{ type: "text", text: text || "See attached file." }, ...extraParts];
        await this.client.session.promptAsync({
          path: { id: sid },
          query: { directory: this.state.config.directory },
          body: { parts },
        });
      }
    } catch (e) {
      if (!queued) {
        this.busy = false;
        this.awaitingFinal = false;
      }
      await this.tg.sendMessage(chatId, `❌ ${escapeHtml(describeError(e))}`);
    }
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
      const buttons = recent.map((s: any) => [{
        text: String(s.title || s.id).slice(0, 40),
        callback_data: this.registerCallback({ kind: "session", sessionId: String(s.id) }),
      }]);
      await this.tg.sendMessage(chatId, lines.length ? `Sessions:\n${lines.join("\n")}` : "No sessions.", { reply_markup: { inline_keyboard: buttons } });
    } catch (e) {
      await this.tg.sendMessage(chatId, `Failed to list sessions: ${escapeHtml(String(e))}`);
    }
  }

  private questionBody(pending: PendingQuestion): { text: string; buttons: any[] } {
    const q = pending.questions[pending.current];
    const short = q.options.every((o: any) => String(o.label).split(/\s+/).length <= 5);
    let text = `<b>${escapeHtml(String(q.header ?? `Question ${pending.current + 1}/${pending.questions.length}`))}</b>\n${escapeHtml(String(q.question ?? ""))}`;
    const buttons: any[] = [];
    if (short) {
      for (let i = 0; i < q.options.length; i++) {
        const o = q.options[i];
        buttons.push([{
          text: String(o.label).slice(0, 64),
          callback_data: this.registerCallback({
            kind: "question",
            requestID: pending.requestID,
            qIdx: pending.current,
            optIdx: i,
          }),
        }]);
      }
      if (q.options.some((o: any) => o.description)) {
        text += "\n" + q.options.map((o: any, i: number) => `${i + 1}. ${escapeHtml(o.label)}${o.description ? " — " + escapeHtml(o.description) : ""}`).join("\n");
      }
    } else {
      text += "\n" + q.options.map((o: any, i: number) => `${i + 1}. ${escapeHtml(o.label)}${o.description ? " — " + escapeHtml(o.description) : ""}`).join("\n");
      for (let i = 0; i < q.options.length; i++) {
        buttons.push([{
          text: String(i + 1),
          callback_data: this.registerCallback({
            kind: "question",
            requestID: pending.requestID,
            qIdx: pending.current,
            optIdx: i,
          }),
        }]);
      }
    }
    if (q.custom !== false) {
      buttons.push([{
        text: "Type your own answer",
        callback_data: this.registerCallback({
          kind: "question-custom",
          requestID: pending.requestID,
          qIdx: pending.current,
        }),
      }]);
    }
    return { text, buttons };
  }

  private answerSummary(pending: PendingQuestion): string {
    const lines = ["<b>Questions</b>"];
    for (let i = 0; i < pending.questions.length; i++) {
      lines.push(escapeHtml(String(pending.questions[i]?.question ?? "")));
      for (const answer of pending.answers[i] ?? []) {
        lines.push(`<b>${escapeHtml(String(answer))}</b>`);
      }
    }
    return lines.join("\n");
  }

  private async completeQuestion(pending: PendingQuestion, chatId: number): Promise<void> {
    try {
      await this.replyQuestion(
        pending.requestID,
        this.state.config.directory,
        pending.answers,
        pending.sessionID,
      );
    } catch (e) {
      debug(`question reply failed: ${String(e)}`);
      console.error("TG-Code: question reply failed", e);
    }
    const summary = this.answerSummary(pending);
    if (pending.messageId) {
      await this.tg.editMessageText(chatId, pending.messageId, summary, {
        reply_markup: { inline_keyboard: [] },
      });
    } else {
      await this.tg.sendMessage(chatId, summary);
    }
    if (pending.customReplyMessageId) {
      try {
        await this.tg.deleteMessage(chatId, pending.customReplyMessageId);
      } catch {
        // ignore
      }
      pending.customReplyMessageId = undefined;
    }
    this.state.pendingQuestions.delete(pending.requestID);
    this.forgetCallbacks(
      (entry) =>
        (entry.kind === "question" || entry.kind === "question-custom") &&
        entry.requestID === pending.requestID,
    );
    writeStatus("connected", undefined, pending.sessionID);
  }

  async sendQuestion(pending: PendingQuestion): Promise<void> {
    const chatId = pending.chatId;
    const { text, buttons } = this.questionBody(pending);
    const opts = { reply_markup: { inline_keyboard: buttons } };
    if (pending.messageId) {
      await this.tg.editMessageText(chatId, pending.messageId, text, opts);
      return;
    }
    pending.messageId = await this.tg.sendMessage(chatId, text, opts);
  }

  private async replyQuestion(
    requestID: string,
    directory: string,
    answers: string[][],
    _sessionID?: string,
  ): Promise<void> {
    if (this.v2) {
      debug(`question reply ${requestID} via v2`);
      const modern = await this.v2.question.reply({
        requestID,
        directory,
        answers,
      });
      if (modern.error) throw describeError(modern.error);
      return;
    }
    const legacy = await this.client.question.reply({
      path: { requestID },
      query: { directory },
      body: { answers },
    });
    if (legacy.error) throw describeError(legacy.error);
  }

  private async replyPermission(requestId: string, reply: string): Promise<void> {
    if (this.v2) {
      debug(`permission reply ${requestId} via v2`);
      const modern = await this.v2.permission.reply({
        requestID: requestId,
        directory: this.state.config.directory,
        reply: reply as "once" | "always" | "reject",
        message: "via Telegram",
      });
      if (modern.error) throw describeError(modern.error);
      return;
    }
    const legacy = await this.client.permission.reply({
      path: { requestID: requestId },
      query: { directory: this.state.config.directory },
      body: { reply, message: "via Telegram" },
    });
    if (legacy.error) throw describeError(legacy.error);
  }

  private async promptPermission(
    id: string,
    name: string,
    patterns: string[],
    onDecision?: (status: "allow" | "deny") => void,
  ): Promise<void> {
    if (!id) return;
    const chatId = this.activeChatId ?? this.state.config.groupId ?? null;
    if (!chatId) return;
    let pending = this.state.pending.get(id);
    if (!pending) {
      pending = {
        resolve: (status) => onDecision?.(status),
        chatId,
        messageId: 0,
      };
      this.state.pending.set(id, pending);
    }
    if (this.promptedPermissions.has(id)) return;
    this.promptedPermissions.add(id);
    const msg = [
      "Permission requested:",
      `<b>${escapeHtml(name || "tool")}</b>`,
      ...patterns.map((p) => `<code>${escapeHtml(p)}</code>`),
    ].join("\n");
    const callbackData = {
      once: this.registerCallback({ kind: "permission", requestId: id, decision: "once" }),
      always: this.registerCallback({ kind: "permission", requestId: id, decision: "always" }),
      reject: this.registerCallback({ kind: "permission", requestId: id, decision: "reject" }),
    };
    const opts = {
      reply_markup: {
        inline_keyboard: [[
          { text: "Allow once", callback_data: callbackData.once },
          { text: "Always", callback_data: callbackData.always },
          { text: "Reject", callback_data: callbackData.reject },
        ]],
      },
    };
    debug(`permission prompt ${id} chat=${chatId} thread=${this.tg.threadId ?? "none"}`);
    let sent = false;
    try {
      pending.messageId = await this.tg.sendMessage(chatId, msg, opts);
      sent = true;
    } catch (error) {
      debug(`permission prompt failed: ${String(error)}`);
      const threadId = this.tg.threadId;
      this.tg.threadId = null;
      try {
        pending.messageId = await this.tg.sendMessage(chatId, msg, opts);
        sent = true;
      } catch (fallbackError) {
        debug(`permission prompt fallback failed: ${String(fallbackError)}`);
      } finally {
        this.tg.threadId = threadId;
      }
    }
    if (!sent) {
      for (const token of Object.values(callbackData)) this.callbacks.delete(token);
      this.promptedPermissions.delete(id);
      this.state.pending.delete(id);
    }
  }

  resetDraft(sessionId: string): void {
    for (const [messageId, draft] of this.state.drafts) {
      if (draft.sessionId === sessionId) this.state.drafts.delete(messageId);
    }
  }

  async onPermissionAsk(
    input: any,
    output: { status: "ask" | "deny" | "allow" },
  ): Promise<void> {
    const id = String(input?.id ?? input?.requestID ?? "");
    const statusSid = this.sessionIdOf(input) ?? this.state.activeSessionId ?? undefined;
    if (!id) {
      output.status = "ask";
      return;
    }
    writeStatus("permission", undefined, statusSid);
    const patterns = Array.isArray(input?.patterns)
      ? input.patterns
      : Array.isArray(input?.resources)
        ? input.resources
        : [];
    let settle!: (status: "allow" | "deny") => void;
    const decision = new Promise<"allow" | "deny">((resolve) => {
      settle = resolve;
    });
    await this.promptPermission(
      id,
      String(input?.permission ?? input?.action ?? "tool"),
      patterns.map(String),
      settle,
    );
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 60_000));
    const result = await Promise.race([decision, timeout]);
    writeStatus("connected", undefined, statusSid);
    output.status = result === "allow" ? "allow" : result === "deny" ? "deny" : "ask";
  }

  async onEvent(event: any): Promise<void> {
    const type = event?.type;
    const props = event?.properties ?? event?.data ?? event ?? {};
    const data = props.data ?? props;
    const sid = props.sessionID ?? props.sessionId ?? props.info?.sessionID ?? props.info?.sessionId;

    if (
      type === "session.next.compaction.started" ||
      type === "session.next.compaction.ended" ||
      type === "session.compacted"
    ) {
      const compactSid = String(data.sessionID ?? sid ?? "");
      const compactMid = data.messageID ? String(data.messageID) : undefined;
      if (compactSid) this.setCompacting(compactSid, compactMid);
      return;
    }

    if (
      type === "session.created" ||
      type === "session.updated" ||
      type === "message.updated" ||
      type === "session.status" ||
      type === "message.part.updated" ||
      type === "message.part.delta"
    ) {
      if (sid && !props.info?.parentID && !props.info?.parentId) this.setActiveSession(sid);
    }

    if (type === "message.updated") {
      const info = props.info ?? props.message?.info ?? props.message;
      const messageId = info?.id ?? props.messageID;
      if (messageId) {
        if (info?.role === "user") {
          this.userMessages.add(String(messageId));
          this.assistantMessages.delete(String(messageId));
          this.state.drafts.delete(String(messageId));
        } else if (info?.role === "assistant") {
          this.assistantMessages.add(String(messageId));
          this.userMessages.delete(String(messageId));
        }
      }
    }

    if (type === "session.status") {
      const status = props.status;
      if (status?.type === "busy" || status?.type === "retry") this.busy = true;
      if (status?.type === "idle") {
        this.busy = false;
        if (sid && this.compactingSessions.has(sid)) {
          this.clearCompacting(sid);
        } else if (sid) {
          await this.finalizeStream(sid);
        }
      }
    }

    if (type === "permission.asked" || type === "permission.v2.asked") {
      const permissionSid = data.sessionID ?? props.sessionID ?? sid ?? undefined;
      const patterns = Array.isArray(data.patterns)
        ? data.patterns
        : Array.isArray(data.resources)
          ? data.resources
          : [];
      debug(`permission event ${type} ${JSON.stringify(data)}`);
      writeStatus("permission", undefined, permissionSid);
      if (permissionSid) this.setActiveSession(permissionSid);
      try {
        await this.promptPermission(
          String(data.id ?? data.requestID ?? props.id ?? ""),
          String(data.permission ?? data.action ?? props.action ?? props.permission ?? "tool"),
          patterns.map(String),
        );
      } catch (error) {
        debug(`permission event prompt failed: ${String(error)}`);
      }
      return;
    }

    if (type === "permission.replied" || type === "permission.v2.replied") {
      const replySid = data.sessionID ?? sid ?? undefined;
      if (!this.compactingSessions.has(String(replySid ?? ""))) {
        writeStatus("connected", undefined, replySid);
      }
      const requestId = String(data.requestID ?? data.id ?? props.requestID ?? props.id ?? "");
      if (requestId) {
        this.promptedPermissions.delete(requestId);
        this.forgetCallbacks((entry) => entry.kind === "permission" && entry.requestId === requestId);
        const pending = this.state.pending.get(requestId);
        if (pending) {
          this.state.pending.delete(requestId);
          pending.resolve(data.reply === "reject" ? "deny" : "allow");
          if (pending.messageId) {
            const label =
              data.reply === "reject"
                ? "Rejected"
                : data.reply === "always"
                  ? "Allowed always"
                  : "Allowed once";
            try {
              await this.tg.editMessageText(pending.chatId, pending.messageId, `<b>Permission ${label}</b>`);
            } catch {
              // ignore
            }
          }
        }
      }
      return;
    }

    if (
      type === "question.replied" ||
      type === "question.rejected" ||
      type === "question.v2.replied" ||
      type === "question.v2.rejected"
    ) {
      writeStatus("connected", undefined, sid ?? undefined);
      const requestId = String(data.requestID ?? data.id ?? props.requestID ?? props.id ?? "");
      const pending = requestId ? this.state.pendingQuestions.get(requestId) : undefined;
      if (pending) {
        const rejected = type === "question.rejected";
        if (!rejected && Array.isArray(data.answers)) pending.answers = data.answers;
        this.forgetCallbacks(
          (entry) =>
            (entry.kind === "question" || entry.kind === "question-custom") &&
            entry.requestID === requestId,
        );
        const chatId = pending.chatId || this.targetChatId();
        if (chatId) {
          const text = rejected ? "<b>Questions rejected</b>" : this.answerSummary(pending);
          if (pending.messageId) {
            try {
              await this.tg.editMessageText(chatId, pending.messageId, text, {
                reply_markup: { inline_keyboard: [] },
              });
            } catch {
              await this.tg.sendMessage(chatId, text);
            }
          } else {
            await this.tg.sendMessage(chatId, text);
          }
        }
        if (chatId && pending.customReplyMessageId) {
          try {
            await this.tg.deleteMessage(chatId, pending.customReplyMessageId);
          } catch {
            // ignore
          }
        }
        this.state.pendingQuestions.delete(requestId);
      }
      return;
    }

    if (type === "question.asked" || type === "question.v2.asked") {
      debug(`question event ${type} ${JSON.stringify(data)}`);
      writeStatus("question", undefined, sid ?? undefined);
      if (sid) this.setActiveSession(sid);
      const chatId = this.targetChatId();
      if (sid && chatId) {
        if (!this.activeChatId) this.activeChatId = chatId;
        const reqId = String(data.id ?? props.id ?? "");
        const pending: PendingQuestion = {
          requestID: reqId,
          sessionID: sid,
          chatId,
          questions: data.questions ?? props.questions ?? [],
          answers: [],
          current: 0,
        };
        this.state.pendingQuestions.set(reqId, pending);
        await this.sendQuestion(pending);
      }
      return;
    }

    if (type === "message.part.delta") {
      if (sid && sid !== this.state.activeSessionId) return;
      if (sid && this.compactingSessions.has(sid)) return;
      if (props.field && props.field !== "text") return;
      const partId = String(props.partID ?? props.part?.id ?? "");
      if (!partId || this.partTypes.get(partId) !== "text") return;
      const messageId = String(props.messageID ?? props.part?.messageID ?? "");
      if (this.isAssistantMessage(messageId) && typeof props.delta === "string") {
        await this.streamDelta(messageId, props.delta, sid ?? this.state.activeSessionId ?? "");
      }
      return;
    }

    if (type === "message.part.updated") {
      const part = props.part;
      if (part?.id) this.partTypes.set(String(part.id), String(part.type ?? ""));
      if (sid && sid !== this.state.activeSessionId) return;
      if (sid && this.compactingSessions.has(sid)) return;
      if (!this.isTextPart(part)) return;
      const messageId = String(part?.messageID ?? props.messageID ?? "");
      if (!this.isAssistantMessage(messageId)) return;
      if (typeof props.delta === "string" && props.delta) {
        await this.streamDelta(messageId, props.delta, sid ?? this.state.activeSessionId ?? "");
      } else {
        await this.setStreamText(messageId, String(part?.text ?? ""), sid ?? this.state.activeSessionId ?? "");
      }
      return;
    }

    if (type === "session.idle") {
      const idleSid = sid ?? this.state.activeSessionId;
      const compacting = idleSid ? this.compactingSessions.has(idleSid) : false;
      if (compacting && idleSid) {
        this.clearCompacting(idleSid);
      } else {
        writeStatus("connected", undefined, idleSid ?? undefined);
        if (idleSid) await this.finalizeStream(idleSid);
      }
      if (idleSid) this.setActiveSession(idleSid);
      this.busy = false;
      return;
    }

    if (type === "session.error") {
      writeStatus("error", describeError(props.error ?? "Unknown error"), sid ?? undefined);
      if (!sid || sid === this.state.activeSessionId) {
        const chatId = this.targetChatId();
        if (chatId) {
          await this.clearRunning(chatId);
          const err = props.error ?? "Unknown error";
          await this.tg.sendMessage(chatId, `❌ ${escapeHtml(describeError(err))}`);
        }
        this.busy = false;
        this.awaitingFinal = false;
      }
    }
  }

  private async renderDraft(draft: DraftState, force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - draft.lastEdit < 1000) return;
    draft.lastEdit = now;
    if (!draft.messageId) {
      draft.messageId = await this.tg.sendMessagePlain(draft.chatId, draft.text || "…");
      return;
    }
    const visible =
      draft.text.length > 3900 ? `${draft.text.slice(-3899)}…` : draft.text || "…";
    await this.tg.editMessageTextPlain(draft.chatId, draft.messageId, visible);
  }

  async streamDelta(messageId: string, delta: string, sessionId: string): Promise<void> {
    if (!delta) return;
    const chatId = this.targetChatId();
    if (!chatId || !sessionId) return;
    if (!this.awaitingFinal && !this.state.drafts.has(messageId)) return;
    let draft = this.state.drafts.get(messageId);
    if (!draft) {
      draft = { chatId, sessionId, text: "", lastEdit: 0 };
      this.state.drafts.set(messageId, draft);
    }
    draft.text += delta;
    if (!this.state.config.stream) return;
    try {
      await this.renderDraft(draft);
    } catch (error) {
      console.error("TG-Code: stream edit failed", error);
    }
  }

  private async setStreamText(messageId: string, text: string, sessionId: string): Promise<void> {
    const chatId = this.targetChatId();
    if (!chatId || !sessionId) return;
    if (!this.awaitingFinal && !this.state.drafts.has(messageId)) return;
    let draft = this.state.drafts.get(messageId);
    if (!draft) {
      draft = { chatId, sessionId, text, lastEdit: 0 };
      this.state.drafts.set(messageId, draft);
    } else {
      draft.text = text;
    }
    if (!this.state.config.stream || !text) return;
    try {
      await this.renderDraft(draft);
    } catch (error) {
      console.error("TG-Code: stream edit failed", error);
    }
  }

  private async sendHtmlChunks(
    chatId: number,
    text: string,
    firstMessageId?: number,
  ): Promise<void> {
    const chunks = text.trim() ? chunkHtml(toTelegramBlocks(text)) : ["✅ Done."];
    for (let i = 0; i < chunks.length; i++) {
      if (i === 0 && firstMessageId) {
        try {
          await this.tg.editMessageText(chatId, firstMessageId, chunks[i]);
          continue;
        } catch {
          // fall back to a new message
        }
      }
      await this.tg.sendMessage(chatId, chunks[i]);
    }
  }

  async sendMediaFile(filePath: string, caption: string | undefined, directory: string): Promise<void> {
    const resolved = isAbsolute(filePath) ? filePath : join(directory, filePath);
    if (!existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
    const size = statSync(resolved).size;
    if (size > 10 * 1024 * 1024) throw new Error("File exceeds 10 MB");
    const chatId = this.activeChatId ?? this.state.config.groupId ?? null;
    if (!chatId) throw new Error("No Telegram chat available");
    const data = readFileSync(resolved);
    const name = basename(resolved);
    const mime = mimeOf(name);
    const text = caption ? escapeHtml(caption) : escapeHtml(name);
    if (mime.startsWith("image/")) {
      await this.tg.sendPhoto(chatId, data, name, mime, text);
    } else {
      await this.tg.sendDocument(chatId, data, name, mime, text);
    }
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
    const chatId = this.targetChatId();
    if (!chatId) return;
    if (sessionId && this.compactingSessions.has(sessionId)) return;
    await this.clearRunning(chatId);
    const drafts = Array.from(this.state.drafts.entries()).filter(
      ([key, draft]) =>
        (!sessionId || draft.sessionId === sessionId) && !this.finalizedMessages.has(key),
    );
    debug(`finalize session=${sessionId} drafts=${drafts.length} awaiting=${this.awaitingFinal}`);
    if (drafts.length === 0 && !this.awaitingFinal) return;
    this.awaitingFinal = false;

    let allText = "";
    for (const [key, draft] of drafts) {
      if (this.finalizedMessages.has(key)) continue;
      this.finalizedMessages.add(key);
      allText += `${draft.text}\n`;
      await this.sendHtmlChunks(chatId, draft.text, draft.messageId);
      this.state.drafts.delete(key);
    }

    if (drafts.length === 0) {
      let text = "";
      let lastId = "";
      if (sessionId) {
        try {
          const r = await this.client.session.messages({
            path: { id: sessionId },
            query: { directory: this.state.config.directory },
          });
          const msgs = (r as any)?.data ?? r;
          const last = Array.isArray(msgs)
            ? [...msgs].reverse().find(
                (m: any) =>
                  m?.info?.role === "assistant" &&
                  !this.compactionMessages.has(String(m?.info?.id ?? "")) &&
                  !this.finalizedMessages.has(String(m?.info?.id ?? "")),
              )
            : null;
          lastId = String(last?.info?.id ?? "");
          const parts = Array.isArray(last?.parts)
            ? last.parts.filter((p: any) => this.isTextPart(p))
            : [];
          text = parts.map((p: any) => String(p.text ?? "")).join("\n");
        } catch {
          // ignore
        }
      }
      if (lastId) this.finalizedMessages.add(lastId);
      if (text) {
        allText = text;
        await this.sendHtmlChunks(chatId, text);
      }
    }

    await this.sendMediaFiles(chatId, extractMediaRefs(allText));
  }
}
