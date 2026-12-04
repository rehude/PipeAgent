import type { Logger } from "../log.ts";
import type { InboundMessage } from "./types.ts";

export type HandlerContext = {
  /** 会话当前目录——本轮只回显，下一轮直接当 opencode session 的 directory */
  dir: string;
  sessionId: string;
  log: Logger;
  signal: AbortSignal;
};

export type HandlerResult = {
  text: string;
  streaming?: boolean;
};

export type MessageHandler = {
  name: string;
  handle(msg: InboundMessage, ctx: HandlerContext): Promise<HandlerResult>;
};

const echo: MessageHandler = {
  name: "echo",
  async handle(msg, ctx) {
    return {
      text: [
        `收到：${msg.text}`,
        `目录：${ctx.dir}`,
        `平台：${msg.platform}`,
        `会话：${ctx.sessionId}`,
      ].join("\n"),
    };
  },
};

const help: MessageHandler = {
  name: "help",
  async handle() {
    return {
      text: [
        "pipeagent gateway 已连通。",
        "",
        "/dir   查看当前目录",
        "/new <绝对路径>   切换目录",
        "/help  看命令",
        "",
        "当前是 echo 处理器，只回显不执行；接 opencode 在下一轮。",
      ].join("\n"),
    };
  },
};

const dir: MessageHandler = {
  name: "dir",
  async handle(_msg, ctx) {
    return { text: `当前目录：${ctx.dir}` };
  },
};

const boom: MessageHandler = {
  name: "boom",
  // 测试桩：验证 handler 抛错时用户看得到提示、进程不退出
  async handle() {
    throw new Error("测试桩：handler 故意失败");
  },
};

const BUILTIN: Record<string, MessageHandler> = { echo, help, dir, boom };

export function handlerNames(): string[] {
  return Object.keys(BUILTIN).sort();
}

export function resolveHandler(name: string): MessageHandler {
  const found = BUILTIN[name];
  if (!found) throw new Error(`未知的 handler：${name || "空"}（可用：${handlerNames().join(" / ")}）`);
  return found;
}
