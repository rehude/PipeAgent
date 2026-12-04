import path from "node:path";
import type { Logger } from "../../log.ts";
import { looksRateLimited } from "../../exec.ts";
import type { GatewayOpenCodeConfig } from "../config.ts";
import { BindingStore, bindingKey } from "../bindings.ts";
import type { HandlerContext, MessageHandler } from "../handler.ts";
import type { InboundMessage } from "../types.ts";

type ProgressPart = {
  type?: string;
  text?: string;
  name?: string;
  state?: { status?: string; input?: Record<string, unknown> };
};

export type ProgressMessage = {
  type?: string;
  time?: { created?: number };
  content?: ProgressPart[];
};

/** handler 需要的最小 runtime 能力；测试注入假实现，不依赖真实 serve */
export type OpenCodePort = {
  createSession(input: { title: string; model: string; directory?: string; agent?: string }): Promise<string>;
  prompt(sessionId: string, text: string): Promise<void>;
  waitForResult(
    sessionId: string,
    timeoutMs: number,
    opts?: { since?: number; signal?: AbortSignal },
  ): Promise<{
    status: "ok" | "timeout" | "failed";
    outcome: string;
    text: string;
    cost: number;
    tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
    model: string;
  }>;
  sessionExists(sessionId: string): Promise<boolean>;
  interrupt(sessionId: string): Promise<void>;
  messages(sessionId: string): Promise<ProgressMessage[]>;
};

function baseOf(input: Record<string, unknown> | undefined): string {
  const raw = String(input?.path ?? input?.file ?? "").trim();
  if (!raw) return "";
  return path.basename(raw);
}

/**
 * 从本轮消息里提取最近动作。只暴露工具名与文件名/短关键词，
 * 不把完整命令、文件正文或参数打进企微。
 */
export function summarizeProgress(messages: ProgressMessage[], since: number): string {
  let last: { kind: "tool"; name: string; input?: Record<string, unknown> } | { kind: "text" } | undefined;
  for (const m of messages) {
    if ((m.time?.created ?? 0) < since) continue;
    for (const part of m.content ?? []) {
      if (part.type === "tool" && part.name) {
        last = { kind: "tool", name: part.name, input: part.state?.input };
      } else if (part.type === "text" && part.text?.trim()) {
        last = { kind: "text" };
      }
    }
  }
  if (!last) return "";
  if (last.kind === "text") return "正在生成";

  const name = last.name.toLowerCase();
  const base = baseOf(last.input);
  if (name === "read") return base ? `正在读取 ${base}` : "正在读取文件";
  if (name === "edit" || name === "write" || name === "patch") return base ? `正在修改 ${base}` : "正在修改文件";
  if (name === "glob" || name === "grep") {
    const pattern = String(last.input?.pattern ?? "").trim().slice(0, 24);
    return pattern ? `正在搜索 ${pattern}` : "正在搜索";
  }
  if (name === "bash" || name === "shell") return "正在执行命令";
  if (name === "task") return "正在调用子任务";
  if (name === "webfetch" || name === "websearch") return "正在访问网络";
  return `正在执行 ${last.name}`;
}

export type OpenCodeHandlerDeps = {
  runtime: OpenCodePort;
  config: GatewayOpenCodeConfig;
  /** runtime.model；gateway.opencode.model 为空时用它 */
  runtimeModel: string;
  dataDir: string;
  log: Logger;
};

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 一个企微会话 ↔ 一个连续 opencode 会话。
 * 目录/agent 只在建会话时使用；/new 由 gateway 调 reset() 清掉绑定。
 */
export function createOpenCodeHandler(deps: OpenCodeHandlerDeps): MessageHandler {
  const model = deps.config.model || deps.runtimeModel;
  const bindings = new BindingStore(path.join(deps.dataDir, "gateway-opencode-sessions.json"), deps.log);

  return {
    name: "opencode",

    reset(chatKey: string): void {
      bindings.delete(chatKey);
    },

    async handle(msg: InboundMessage, ctx: HandlerContext) {
      if (!model) throw new Error("未配置模型：gateway.opencode.model 与 runtime.model 都为空");

      const key = bindingKey(msg);
      const since = Date.now();
      let binding = bindings.get(key);
      let created = false;

      if (!binding || binding.dir !== ctx.dir) {
        binding = undefined;
      } else {
        try {
          if (!(await deps.runtime.sessionExists(binding.sessionId))) binding = undefined;
        } catch (e) {
          throw new Error(`执行引擎不可用：${errText(e)}`);
        }
      }

      if (!binding) {
        const title = `企微 ${msg.userName || msg.userId || msg.chatId}`.slice(0, 80);
        try {
          const sessionId = await deps.runtime.createSession({
            title,
            model,
            directory: ctx.dir,
            agent: deps.config.agent,
          });
          binding = { sessionId, dir: ctx.dir, updatedAt: new Date().toISOString(), title };
          bindings.set(key, binding);
          created = true;
        } catch (e) {
          throw new Error(`创建 opencode 会话失败：${errText(e)}`);
        }
      }

      const sessionId = binding.sessionId;
      const onAbort = (): void => {
        void deps.runtime.interrupt(sessionId).catch(() => {});
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });

      const reportProgress = async (): Promise<void> => {
        if (ctx.signal.aborted || !ctx.progress) return;
        try {
          const messages = await deps.runtime.messages(sessionId);
          const summary = summarizeProgress(messages, since);
          const elapsed = Math.max(0, Math.floor((Date.now() - since) / 1000));
          ctx.progress(`正在处理…（已 ${elapsed}s）${summary ? `\n最近：${summary}` : ""}`);
        } catch {
          // 进度只是锦上添花；读不到消息不打断本轮
        }
      };
      const progressTimer = ctx.progress
        ? setInterval(() => { void reportProgress(); }, Math.max(1, deps.config.progressIntervalSeconds) * 1000)
        : undefined;

      let result: Awaited<ReturnType<OpenCodePort["waitForResult"]>>;
      try {
        await deps.runtime.prompt(sessionId, msg.text);
        result = await deps.runtime.waitForResult(sessionId, deps.config.timeoutSeconds * 1000, {
          since,
          signal: ctx.signal,
        });
      } catch (e) {
        if (ctx.signal.aborted) {
          await deps.runtime.interrupt(sessionId).catch(() => {});
          throw new Error("已停止");
        }
        throw e;
      } finally {
        if (progressTimer) clearInterval(progressTimer);
        ctx.signal.removeEventListener("abort", onAbort);
      }

      const ms = Date.now() - since;
      const tokens = result.tokens.input + result.tokens.output;
      deps.log.info(
        `[opencode] ${key} session=${sessionId} dir=${ctx.dir} ${result.status} ${ms}ms ` +
        `tokens=${tokens} cost=${result.cost.toFixed(6)} model=${result.model || "-"}`,
      );

      if (ctx.signal.aborted) {
        await deps.runtime.interrupt(sessionId).catch(() => {});
        throw new Error("已停止");
      }
      if (result.status === "timeout") {
        const minutes = Math.max(1, Math.round(deps.config.timeoutSeconds / 60));
        throw new Error(`执行超时（${minutes} 分钟），已中断`);
      }
      if (result.status === "failed") {
        if (looksRateLimited(`${result.outcome} ${result.text}`)) throw new Error("模型限流，请稍后再试");
        const detail = result.text ? `：${result.text.slice(0, 200)}` : "";
        throw new Error(`会话执行失败（outcome=${result.outcome || "?"}）${detail}`);
      }

      const body = result.text.trim() || "已执行完成（无文本输出）";
      return { text: created ? `（已新建会话）\n${body}` : body };
    },
  };
}
