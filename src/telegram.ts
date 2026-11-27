const API = "https://api.telegram.org";

export interface TGUpdate {
  update_id: number;
  message?: {
    chat: { id: number };
    text?: string;
    caption?: string;
    from?: { id: number };
    message_thread_id?: number;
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
  constructor(public token: string) {}

  private withThread(opts: Record<string, unknown>): Record<string, unknown> {
    return this.threadId ? { message_thread_id: this.threadId, ...opts } : opts;
  }

  private url(method: string): string {
    return `${API}/bot${this.token}/${method}`;
  }

  async getUpdates(offset: number, timeout = 25): Promise<TGUpdate[]> {
    const res = await fetch(this.url("getUpdates"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ offset, timeout, allowed_updates: ["message", "callback_query"] }),
    });
    const json = (await res.json()) as { ok: boolean; result?: TGUpdate[] };
    if (!json.ok) throw new Error("telegram getUpdates failed");
    return json.result ?? [];
  }

  async sendMessage(chatId: number, text: string, opts: Record<string, unknown> = {}): Promise<number> {
    const res = await fetch(this.url("sendMessage"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.withThread({ chat_id: chatId, text, parse_mode: "HTML", ...opts })),
    });
    const json = (await res.json()) as { ok: boolean; result?: { message_id: number } };
    if (!json.ok || !json.result) throw new Error("telegram sendMessage failed");
    return json.result.message_id;
  }

  async editMessageText(chatId: number, messageId: number, text: string, opts: Record<string, unknown> = {}): Promise<void> {
    await fetch(this.url("editMessageText"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.withThread({ chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", ...opts })),
    });
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    await fetch(this.url("deleteMessage"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
  }

  private async sendMedia(method: "sendPhoto" | "sendDocument", chatId: number, data: Uint8Array, filename: string, mime: string, caption?: string): Promise<number> {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (this.threadId) form.append("message_thread_id", String(this.threadId));
    form.append(method === "sendPhoto" ? "photo" : "document", new Blob([data as BlobPart], { type: mime }), filename);
    if (caption) form.append("caption", caption.slice(0, 1024));
    form.append("parse_mode", "HTML");
    const res = await fetch(this.url(method), { method: "POST", body: form });
    const json = (await res.json()) as { ok: boolean; result?: { message_id: number } };
    if (!json.ok || !json.result) throw new Error(`telegram ${method} failed`);
    return json.result.message_id;
  }

  async sendPhoto(chatId: number, data: Uint8Array, filename: string, mime: string, caption?: string): Promise<number> {
    return this.sendMedia("sendPhoto", chatId, data, filename, mime, caption);
  }

  async sendDocument(chatId: number, data: Uint8Array, filename: string, mime: string, caption?: string): Promise<number> {
    return this.sendMedia("sendDocument", chatId, data, filename, mime, caption);
  }

  async downloadFile(fileId: string): Promise<{ data: Uint8Array; path: string }> {
    const res = await fetch(this.url("getFile"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file_id: fileId }),
    });
    const json = (await res.json()) as { ok: boolean; result?: { file_path?: string } };
    if (!json.ok || !json.result?.file_path) throw new Error("telegram getFile failed");
    const path = json.result.file_path;
    const file = await fetch(`https://api.telegram.org/file/bot${this.token}/${path}`);
    if (!file.ok) throw new Error("telegram file download failed");
    return { data: new Uint8Array(await file.arrayBuffer()), path };
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    await fetch(this.url("answerCallbackQuery"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callback_query_id: id, text }),
    });
  }

  async sendChatAction(chatId: number, action = "typing"): Promise<void> {
    await fetch(this.url("sendChatAction"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.withThread({ chat_id: chatId, action })),
    });
  }

  async sendMessageDraft(chatId: number, draftId: number, text: string, opts: Record<string, unknown> = {}): Promise<void> {
    await fetch(this.url("sendMessageDraft"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.withThread({ chat_id: chatId, draft_id: draftId, text, parse_mode: "HTML", ...opts })),
    });
  }

  async createForumTopic(chatId: number, name: string): Promise<number> {
    const res = await fetch(this.url("createForumTopic"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, name }),
    });
    const json = (await res.json()) as { ok: boolean; result?: { message_thread_id: number } };
    if (!json.ok || !json.result) throw new Error("telegram createForumTopic failed");
    return json.result.message_thread_id;
  }

  async setMyCommands(commands: { command: string; description: string }[]): Promise<void> {
    await fetch(this.url("setMyCommands"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commands }),
    });
  }
}
