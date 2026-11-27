import { basename } from "node:path";
import { Bridge } from "./bridge.js";
import { BridgeState } from "./state.js";

export default async function plugin(input: any, options: any): Promise<any> {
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
  const state = new BridgeState({
    token,
    allowFrom,
    directory: input.directory,
    stream,
    groupId: groupId && !Number.isNaN(groupId) ? groupId : undefined,
    topicName,
    projectName,
  });
  const bridge = new Bridge(input.client, state, input.serverUrl);

  const pollPromise = bridge.start().catch((e) => console.error("TG-Code poll error", e));

  return {
    event: async ({ event }: { event: any }) => {
      await bridge.onEvent(event);
    },
    "permission.ask": async (permission: any, output: { status: string }) => {
      const decision = await bridge.askPermission(permission);
      if (decision) output.status = decision;
    },
    dispose: async () => {
      await bridge.dispose();
      await pollPromise.catch(() => {});
    },
  };
}
