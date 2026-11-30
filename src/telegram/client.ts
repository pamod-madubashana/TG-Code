import { daemonJson, daemonRequest, type DaemonConnection } from "../daemon/client.js";

const API_METHODS = new Set([
  "sendMessage",
  "editMessageText",
  "deleteMessage",
  "answerCallbackQuery",
  "sendChatAction",
  "sendMessageDraft",
  "createForumTopic",
  "setMyCommands",
]);

export interface TGUpdate {
  update_id: number;
  message?: {
    chat: { id: number };
    text?: string;
    caption?: string;
    from?: { id: number };
    message_thread_id?: number;
    reply_to_message?: { message_id: number };
    photo?: { file_id: string; width: number; height: number }[];
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  };
  callback_query?: {
    id: string;
    data?: string;
    from?: { id: number };
    message?: {
      chat: { id: number };
      message_id: number;
      text?: string;
      reply_markup?: { inline_keyboard?: { text: string; callback_data?: string }[][] };
    };
  };
  stopped_message_generation?: { chat: { id: number }; message_id: number };
}

export class Telegram {
  threadId: number | null = null;

  constructor(
    public conn: DaemonConnection,
    public token: string,
  ) {}

  private withThread(opts: Record<string, unknown>): Record<string, unknown> {
    return this.threadId ? { message_thread_id: this.threadId, ...opts } : opts;
  }

  private async call(method: string, params: Record<string, unknown>): Promise<any> {
    if (!API_METHODS.has(method) && !method.startsWith("draft")) {
      throw new Error(`TG-Code: unsupported daemon method ${method}`);
    }
    return daemonJson<any>(this.conn, "/api/call", { method, params });
  }

  async sendMessage(
    chatId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<number> {
    const result = await this.call(
      "sendMessage",
      this.withThread({ chat_id: chatId, text, parse_mode: "HTML", ...opts }),
    );
    return Number(result?.message_id ?? 0);
  }

  async sendMessagePlain(
    chatId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<number> {
    return this.sendMessage(chatId, text, { parse_mode: undefined, ...opts });
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<void> {
    await this.call(
      "editMessageText",
      this.withThread({ chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", ...opts }),
    );
  }

  async editMessageTextPlain(
    chatId: number,
    messageId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<void> {
    await this.editMessageText(chatId, messageId, text, { parse_mode: undefined, ...opts });
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }

  private async sendMedia(
    kind: "photo" | "document",
    chatId: number,
    data: Uint8Array,
    filename: string,
    mime: string,
    caption?: string,
  ): Promise<number> {
    const form = new FormData();
    form.append("chatId", String(chatId));
    if (this.threadId) form.append("threadId", String(this.threadId));
    form.append("kind", kind);
    form.append("filename", filename);
    form.append("mime", mime);
    if (caption) form.append("caption", caption.slice(0, 1024));
    form.append("file", new Blob([data as BlobPart], { type: mime }), filename);
    const res = await daemonRequest(this.conn, "/api/media", { method: "POST", body: form });
    const json = (await res.json()) as { messageId?: number };
    return Number(json.messageId ?? 0);
  }

  async sendPhoto(
    chatId: number,
    data: Uint8Array,
    filename: string,
    mime: string,
    caption?: string,
  ): Promise<number> {
    return this.sendMedia("photo", chatId, data, filename, mime, caption);
  }

  async sendDocument(
    chatId: number,
    data: Uint8Array,
    filename: string,
    mime: string,
    caption?: string,
  ): Promise<number> {
    return this.sendMedia("document", chatId, data, filename, mime, caption);
  }

  async downloadFile(fileId: string): Promise<{ data: Uint8Array; path: string }> {
    const result = await daemonJson<{ data: string; path: string }>(this.conn, "/api/file", {
      file_id: fileId,
    });
    return { data: Uint8Array.from(Buffer.from(result.data, "base64")), path: result.path };
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: id, text });
  }

  async sendChatAction(chatId: number, action = "typing"): Promise<void> {
    await this.call("sendChatAction", this.withThread({ chat_id: chatId, action }));
  }

  async sendMessageDraft(
    chatId: number,
    draftId: number,
    text: string,
    opts: Record<string, unknown> = {},
  ): Promise<void> {
    await this.call(
      "sendMessageDraft",
      this.withThread({ chat_id: chatId, draft_id: draftId, text, ...opts }),
    );
  }

  async createForumTopic(chatId: number, name: string): Promise<number> {
    const result = await this.call("createForumTopic", { chat_id: chatId, name });
    return Number(result?.message_thread_id ?? 0);
  }

  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    await this.call("setMyCommands", { commands });
  }
}
