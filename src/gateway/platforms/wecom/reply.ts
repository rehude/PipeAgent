import type { Logger } from "../../../log.ts";
import { clampUtf8, preview } from "../../text.ts";
import type { ReplyTarget, StreamHandle } from "../../types.ts";
import { isWindowExpired, WecomError, type WecomConn } from "./conn.ts";
import type { ChatQuota } from "./quota.ts";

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

/** 主动发送要的是会话 id：群聊是 chatid，单聊按官方文档填 userid */
export function pushChatId(frame: unknown): string {
  const b = bodyOf(frame);
  return String(b.chatid || b.from?.userid || "").trim();
}

export type WecomReplierOptions = {
  conn: WecomConn;
  quota: ChatQuota;
  log: Logger;
};

/**
 * 流式回复的三条出口：
 *  1. 正常：占位帧 → 增量帧 → finish 帧（同一 streamId）
 *  2. 窗口过期（846608 / 846604）：改用主动发送整条补发，保证用户拿到完整内容
 *  3. 拿不到会话 id：抛错，由 gateway 回「处理失败」
 */
export class WecomReplier {
  private readonly conn: WecomConn;
  private readonly quota: ChatQuota;
  private readonly log: Logger;

  constructor(opts: WecomReplierOptions) {
    this.conn = opts.conn;
    this.quota = opts.quota;
    this.log = opts.log;
  }

  private keyOf(target: ReplyTarget): string {
    return target.threadId ? `${target.chatId}:${target.threadId}` : target.chatId;
  }

  /** 整条补发（窗口过期 / 无流式能力时的出口） */
  async sendActive(target: ReplyTarget, text: string): Promise<void> {
    const chatId = pushChatId(target.raw);
    const body = clampUtf8(text);
    if (!body) return;
    if (!chatId) throw new WecomError("拿不到会话 id，无法发送");
    await this.quota.acquire(this.keyOf(target), "control");
    await this.conn.sendMarkdown(chatId, body);
    this.log.info(`[wecom] 已整条发送 ${Buffer.byteLength(body, "utf8")} 字节 → ${chatId}`);
  }

  async welcome(frame: unknown, text: string): Promise<void> {
    const key = pushChatId(frame) || "unknown";
    await this.quota.acquire(key, "control");
    await this.conn.replyWelcome(frame, clampUtf8(text));
  }

  open(target: ReplyTarget): StreamHandle {
    const frame = target.raw;
    const key = this.keyOf(target);
    const streamId = this.conn.generateReqId("stream");
    let latest = "";
    let closed = false;
    let expired = false;

    return {
      update: async (text: string): Promise<void> => {
        if (closed) return;
        latest = text;
        if (expired) return;
        await this.quota.acquire(key, "normal");
        try {
          await this.conn.replyStream(frame, streamId, clampUtf8(text), false);
        } catch (e) {
          if (isWindowExpired(e)) {
            expired = true;
            this.log.warn(`[wecom] 流窗口已过期（${streamId}），改为整条发送：${preview(text)}`);
            return;
          }
          throw e;
        }
      },

      finish: async (text?: string): Promise<void> => {
        if (closed) return;
        closed = true;
        const body = clampUtf8(text ?? latest);
        if (!body) return;
        if (!expired) {
          await this.quota.acquire(key, "control");
          try {
            await this.conn.replyStream(frame, streamId, body, true);
            return;
          } catch (e) {
            if (!isWindowExpired(e)) throw e;
            expired = true;
            this.log.warn(`[wecom] 收尾时窗口过期（${streamId}），改为整条发送`);
          }
        }
        await this.sendActive(target, body);
      },
    };
  }
}
