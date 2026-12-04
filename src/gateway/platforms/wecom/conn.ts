import type { Logger } from "../../../log.ts";
import type { WecomPlatformConfig } from "./config.ts";

/** 企微返回的业务错误码：846608 / 846604 = 流式 / req_id 窗口过期，需要回退整条发送 */
export class WecomError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "WecomError";
    this.code = code;
  }
}

export function isWindowExpired(e: unknown): boolean {
  const code = e instanceof WecomError ? e.code : (e as { code?: unknown } | null)?.code;
  return code === 846608 || code === 846604;
}

export type WecomHandlers = {
  onMessage(frame: unknown): void;
  onEnterChat(frame: unknown): void;
  onConnected(): void;
  onDisconnected(reason: string): void;
  onError(err: Error): void;
};

/**
 * 只暴露胶水需要的部分：SDK 的认证 / 心跳 / 退避重连（1s→30s）全部内置，这里不重写。
 * 单测注入假实现即可覆盖回退、限流、被踢等行为。
 */
export type WecomConn = {
  connect(): Promise<void>;
  close(): Promise<void>;
  replyStream(frame: unknown, streamId: string, content: string, finish: boolean): Promise<void>;
  replyWelcome(frame: unknown, content: string): Promise<void>;
  sendMarkdown(chatId: string, content: string): Promise<void>;
  generateReqId(prefix: string): string;
};

function normalizeError(e: unknown): Error {
  if (e instanceof WecomError) return e;
  const err = e instanceof Error ? e : new Error(String(e));
  const raw = e as { code?: unknown; errcode?: unknown } | null;
  const code = raw?.code ?? raw?.errcode;
  if (typeof code === "number") return new WecomError(err.message, code);
  return err;
}

/** SDK 某些错误是「返回帧里带 errcode」而不是抛异常，两种都要认 */
function assertOk(frame: unknown, action: string): void {
  if (!frame || typeof frame !== "object") return;
  const f = frame as { errcode?: unknown; errmsg?: unknown };
  if (typeof f.errcode === "number" && f.errcode !== 0) {
    throw new WecomError(`${action}失败：${String(f.errmsg ?? "")}`.trim(), f.errcode);
  }
}

/** SDK 适配层：动态 import，保证 SDK 只在 wecom 平台内被触达 */
export function createSdkConn(cfg: WecomPlatformConfig, handlers: WecomHandlers, log: Logger): WecomConn {
  let client: any = null;
  let generateReqId: ((prefix: string) => string) | null = null;

  const requireClient = (): any => {
    if (!client) throw new Error("wecom 连接尚未建立");
    return client;
  };

  return {
    async connect(): Promise<void> {
      const mod: any = await import("@wecom/aibot-node-sdk");
      const AiBot = mod?.default ?? mod;
      if (typeof mod?.generateReqId === "function") generateReqId = mod.generateReqId;

      const options: Record<string, unknown> = {
        botId: cfg.botId,
        secret: cfg.secret,
        reconnectInterval: 1000,
        // -1 = 无限重连；被踢由 disconnected_event 单独处理，不靠次数上限兜
        maxReconnectAttempts: -1,
      };
      if (cfg.wsUrl) options.wsUrl = cfg.wsUrl;
      client = new AiBot.WSClient(options);

      client.on("message", (frame: unknown) => handlers.onMessage(frame));
      client.on("event.enter_chat", (frame: unknown) => handlers.onEnterChat(frame));
      // 被踢：同一 botId 有新连接进来，服务端主动断开旧连接
      client.on("event.disconnected_event", () => handlers.onDisconnected("同一 botId 已有其它实例连接"));
      client.on("authenticated", () => handlers.onConnected());
      client.on("error", (e: unknown) => handlers.onError(normalizeError(e)));
      client.on("reconnecting", (attempt: number) => log.warn(`[wecom] 第 ${attempt} 次重连…`));

      client.connect();
    },

    async close(): Promise<void> {
      try {
        client?.disconnect();
      } catch {
        // 已经断开
      }
      client = null;
    },

    async replyStream(frame, streamId, content, finish): Promise<void> {
      assertOk(await requireClient().replyStream(frame, streamId, content, finish), "流式回复");
    },

    async replyWelcome(frame, content): Promise<void> {
      assertOk(await requireClient().replyWelcome(frame, { msgtype: "text", text: { content } }), "欢迎语");
    },

    async sendMarkdown(chatId, content): Promise<void> {
      assertOk(await requireClient().sendMessage(chatId, { msgtype: "markdown", markdown: { content } }), "主动发送");
    },

    generateReqId(prefix: string): string {
      if (generateReqId) return generateReqId(prefix);
      return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    },
  };
}
