import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import { tool } from "@opencode-ai/plugin";
import { Bridge } from "./bridge.js";
import { debug, writeStatus } from "../shared/debug.js";
import { ensureDaemon } from "../daemon/client.js";
import { BridgeState } from "./state.js";

export default async function plugin(input: any, options: any): Promise<any> {
  debug(`plugin loaded dir=${input?.directory} opts=${JSON.stringify(options ?? {})}`);
  const opts = options ?? {};
  const token = String(opts.token ?? process.env.TELEGRAM_BOT_TOKEN ?? "");
  if (!token) {
    console.warn("TG-Code: no telegram token configured");
    return {};
  }
  const allowFrom = Array.isArray(opts.allowFrom)
    ? opts.allowFrom.map((x: unknown) => Number(x)).filter((n: number) => !Number.isNaN(n))
    : String(process.env.TELEGRAM_ALLOWED_USERS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => Number(s))
        .filter((n) => !Number.isNaN(n));

  const stream = opts.stream !== false && opts.stream !== "false" && opts.stream !== "final";
  const groupIdRaw = opts.groupId ?? process.env.TELEGRAM_GROUP_ID ?? "";
  const groupId = groupIdRaw ? Number(groupIdRaw) : undefined;
  const projectName = basename(String(input.directory ?? ""));
  const topicName = String(opts.topicName ?? projectName);
  const daemonBin =
    typeof opts.daemonBin === "string" && opts.daemonBin ? opts.daemonBin : undefined;
  const conn = await ensureDaemon(daemonBin);
  writeStatus("connecting");
  debug(`daemon ${conn.baseUrl} group=${groupId ?? "none"}`);
  const projectId = createHash("sha256")
    .update(String(input.directory ?? ""))
    .digest("hex")
    .slice(0, 16);
  const clientId = `${projectId}-${randomBytes(4).toString("hex")}`;
  const state = new BridgeState(
    {
      token,
      allowFrom,
      directory: input.directory,
      stream,
      groupId: groupId && !Number.isNaN(groupId) ? groupId : undefined,
      topicName,
      projectName,
    },
    conn,
    clientId,
    projectId,
    daemonBin,
  );
  const bridge = new Bridge(input.client, state, input.serverUrl);

  const startPromise = bridge
    .start()
    .then(() => {
      debug("bridge started");
      writeStatus("connected");
    })
    .catch((e) => {
      debug(`bridge start failed: ${String(e)}`);
      writeStatus("error", String(e));
      console.error("TG-Code start error", e);
    });

  return {
    event: async ({ event }: { event: any }) => {
      debug(`event ${event?.type}`);
      await bridge.onEvent(event);
    },
    "permission.ask": async (input: any, output: any) => {
      debug(`permission.ask ${JSON.stringify(input)}`);
      await bridge.onPermissionAsk(input, output);
    },
    tool: {
      telegram_send_media: tool({
        description:
          "Send a local image or file to the active Telegram chat. Use this to share screenshots, charts, logs, or any generated file. Paths may be relative to the current project.",
        args: {
          path: tool.schema.string().describe("Path to the file to send"),
          caption: tool.schema.string().optional().describe("Optional caption"),
        },
        execute: async (args, context) => {
          await bridge.sendMediaFile(args.path, args.caption, context.directory);
          return `Sent ${args.path} to Telegram.`;
        },
      }),
    },
    dispose: async () => {
      await bridge.dispose();
      writeStatus("disconnected");
      await startPromise.catch(() => {});
    },
  };
}
