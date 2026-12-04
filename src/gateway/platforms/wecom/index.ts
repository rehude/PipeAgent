import type { Logger } from "../../../log.ts";
import type { Platform, PlatformDeps, PlatformEventMap } from "../../platform.ts";
import { nowText } from "../../text.ts";
import type { ChatType, InboundMessage, PlatformStatus, ReplyTarget, StreamHandle } from "../../types.ts";
import { createSdkConn, type WecomConn, type WecomHandlers } from "./conn.ts";
import { ChatQuota } from "./quota.ts";
import { WecomReplier, pushChatId } from "./reply.ts";

const WELCOME = [
  "你好，我是 pipeagent 的助手。",
  "",
  "直接发消息即可；/dir 看当前目录，/new <绝对路径> 切目录，/stop 停止当前任务，/help 看命令。",
].join("\n");

type FrameBody = {
  chatid?: string;
  chattype?: "single" | "group";
  from?: { userid?: string };
  msgtype?: string;
  text?: { content?: string };
};

function bodyOf(frame: unknown): FrameBody {
  const raw = frame as { body?: unknown } | null;
  return (raw?.body ?? {}) as FrameBody;
}

function toChatType(v: unknown): ChatType {
  return v === "group" ? "group" : "single";
}

/** 群消息形如 `@小米粒 你好`；只剥开头第一个 @，正文里的 @ 不动 */
export function stripGroupMention(text: string): string {
  return text.replace(/^\s*@[^\s@]+\s*/, "").trimStart();
}

export function createWecomPlatform(
  deps: PlatformDeps,
  connFactory: (handlers: WecomHandlers, log: Logger) => WecomConn = (h, l) => createSdkConn(deps.config.platforms.wecom, h, l),
): Platform {
  const cfg = deps.config.platforms.wecom;
  const log = deps.log;
  const listeners: { [K in keyof PlatformEventMap]: PlatformEventMap[K][] } = { message: [], status: [] };

  let conn: WecomConn | null = null;
  let quota = new ChatQuota({ perMinute: cfg.rateLimitPerMinute });
  let replier: WecomReplier | null = null;

  const emitMessage = (m: InboundMessage): void => {
    for (const fn of listeners.message) fn(m);
  };
  const emitStatus = (state: PlatformStatus["state"], detail?: string): void => {
    const status: PlatformStatus = { kind: "wecom", state, detail };
    for (const fn of listeners.status) fn(status);
  };

  /** 策略过滤：单聊按 allowlist，群聊按 groupPolicy（SDK 只推 @ 机器人的消息，mention 与 open 同义） */
  const allowed = (msg: InboundMessage): boolean => {
    if (msg.chatType === "single") {
      if (cfg.dmPolicy === "open") return true;
      const ok = cfg.allowFrom.includes(msg.userId);
      if (!ok) log.warn(`[wecom] 单聊被 allowlist 拦截：${msg.userId}`);
      return ok;
    }
    if (cfg.groupPolicy === "off") {
      log.debug(`[wecom] 群聊已关闭，忽略 ${msg.chatId}`);
      return false;
    }
    return true;
  };

  const handlers: WecomHandlers = {
    onMessage(frame: unknown): void {
      const b = bodyOf(frame);
      const msgtype = String(b.msgtype ?? "");
      const mediaType = msgtype === "text" ? undefined : msgtype || "unknown";
      const chatType = toChatType(b.chattype);
      const rawText = String(b.text?.content ?? "");
      const text = mediaType ? "" : chatType === "group" ? stripGroupMention(rawText) : rawText;
      const msg: InboundMessage = {
        platform: "wecom",
        chatId: pushChatId(frame) || "unknown",
        chatType,
        userId: String(b.from?.userid ?? ""),
        text,
        mediaType,
        receivedAt: nowText(),
        raw: frame,
      };
      if (!allowed(msg)) return;
      emitMessage(msg);
    },

    onEnterChat(frame: unknown): void {
      void (async () => {
        try {
          await replier?.welcome(frame, WELCOME);
        } catch (e) {
          log.warn(`[wecom] 欢迎语发送失败：${e instanceof Error ? e.message : String(e)}`);
        }
      })();
    },

    onConnected(): void {
      log.info(`[wecom] 已连接并认证成功（botId 尾号 ${cfg.botId.slice(-4)}）`);
      emitStatus("connected");
    },

    onDisconnected(reason: string): void {
      log.error(`[wecom] 被服务端断开：${reason}（不再重连，避免与新实例互踢）`);
      emitStatus("kicked", reason);
    },

    onError(err: Error): void {
      log.error(`[wecom] 连接错误：${err.message}`);
      const fatal = /AUTH_FAILURE|认证/i.test(`${err.name} ${err.message}`);
      if (fatal) emitStatus("failed", err.message);
    },
  };

  return {
    kind: "wecom",
    capabilities: { streaming: true, media: false, cards: false },

    async start(): Promise<void> {
      emitStatus("connecting");
      quota = new ChatQuota({ perMinute: cfg.rateLimitPerMinute });
      conn = connFactory(handlers, log);
      replier = new WecomReplier({ conn, quota, log });
      await conn.connect();
      log.info(`[wecom] 正在连接 openws（限流 ${cfg.rateLimitPerMinute}/分钟/会话）`);
    },

    async stop(): Promise<void> {
      await conn?.close();
      conn = null;
      emitStatus("stopped");
    },

    async send(target: ReplyTarget, text: string): Promise<void> {
      if (!replier) throw new Error("wecom 平台尚未启动");
      await replier.sendActive(target, text);
    },

    async openStream(target: ReplyTarget): Promise<StreamHandle> {
      if (!replier) throw new Error("wecom 平台尚未启动");
      return replier.open(target);
    },

    on<K extends keyof PlatformEventMap>(ev: K, fn: PlatformEventMap[K]): void {
      listeners[ev].push(fn);
    },
  };
}
