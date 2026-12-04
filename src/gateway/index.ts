import fs from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import {
  missingCredentials,
  resolvePlatformKind,
  tailOf,
  type GatewayConfig,
} from "./config.ts";
import { resolveHandler, type HandlerContext, type MessageHandler } from "./handler.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { bindingKey } from "./bindings.ts";
import { createOpenCodeHandler } from "./handlers/opencode.ts";
import { removeGatewayState, stateFileFor, stopFileFor, writeGatewayState, type GatewayState } from "./lifecycle.ts";
import { registerBuiltinPlatforms } from "./platforms/index.ts";
import { createPlatform, type Platform } from "./platform.ts";
import { SessionRuns } from "./runs.ts";
import { handleSessionCommand, prepareDir, SessionStore, type Session } from "./session.ts";
import { OpenCodeRuntime } from "../runtime/opencode.ts";
import { clampUtf8, nowText, preview } from "./text.ts";
import type { InboundMessage, ReplyTarget, StreamHandle } from "./types.ts";

export type RunGatewayOptions = {
  /** 显式指定平台；不传取配置里 enabled 的 */
  platform?: string;
  /** 临时覆盖默认目录，不写盘 */
  dir?: string;
  dryRun?: boolean;
  /** 测试用：指定锁文件位置 */
  lockFile?: string;
  /** 测试用：平台起来后回调（用于注入消息） */
  onReady?: (platform: Platform) => void;
  /** 测试用：外部停止信号 */
  signal?: AbortSignal;
  /** 测试用：缩短心跳间隔，默认 5 分钟 */
  heartbeatMs?: number;
  /** 后台子进程：日志只落文件，state 标记 background */
  background?: boolean;
  /** 测试用：覆盖 state / stop 文件位置 */
  stateFile?: string;
  stopFile?: string;
};

const EXIT_CONFIG = 2;
const EXIT_CONNECTION = 3;
const EXIT_LOCKED = 4;

const HEARTBEAT_MS = 5 * 60_000;

function reserveOf(perMinute: number): number {
  return Math.min(perMinute - 1, Math.max(1, Math.min(6, Math.floor(perMinute / 5))));
}

function banner(gw: GatewayConfig, kind: string, dir: string, dirNote: string, lockFile?: string): string[] {
  const lines = [
    `gateway ${kind}  启动`,
    kind === "wecom" ? `  botId     尾号 ${tailOf(gw.platforms.wecom.botId)}` : "  botId     （fake 无需凭证）",
    `  目录      ${dir}${dirNote}`,
    `  处理方式  ${gw.handler}`,
  ];
  if (kind === "wecom") {
    const limit = gw.platforms.wecom.rateLimitPerMinute;
    lines.push(`  限流      ${limit}/分钟/会话（${limit - reserveOf(limit)} 普通 + ${reserveOf(limit)} 保留）`);
    lines.push(`  群聊      ${gw.platforms.wecom.groupPolicy}｜单聊 ${gw.platforms.wecom.dmPolicy}`);
  }
  if (lockFile) lines.push(`  锁文件    ${lockFile}`);
  return lines;
}

export async function runGateway(cfg: ResolvedConfig, opts: RunGatewayOptions, log: Logger): Promise<number> {
  registerBuiltinPlatforms();
  const gw = cfg.gateway;

  if (!gw.enabled) {
    log.error("gateway 未启用：配置里 gateway.enabled=false");
    return EXIT_CONFIG;
  }

  let kind: string;
  try {
    kind = resolvePlatformKind(gw, opts.platform);
  } catch (e) {
    log.error(e instanceof Error ? e.message : String(e));
    return EXIT_CONFIG;
  }

  const missing = missingCredentials(gw, kind);
  if (missing.length > 0) {
    log.error(`缺少凭证：${missing.join(" / ")}（写环境变量，或写进 config.local.yaml）`);
    return EXIT_CONFIG;
  }

  if (gw.handler !== "opencode") {
    try {
      resolveHandler(gw.handler);
    } catch (e) {
      log.error(e instanceof Error ? e.message : String(e));
      return EXIT_CONFIG;
    }
  }

  const dirText = path.resolve(opts.dir ?? gw.defaultDir);

  if (opts.dryRun) {
    const note = gw.defaultDirExplicit || opts.dir ? "" : "（未配置 defaultDir，使用 workspace）";
    for (const line of banner(gw, kind, dirText, `${note}（dry-run，未连接）`)) console.log(line);
    return 0;
  }

  const prepared = prepareDir(dirText);
  if (prepared.created) log.info(`已创建目录 ${prepared.dir}`);
  else log.info(`工作目录 ${prepared.dir}`);
  if (!gw.defaultDirExplicit && !opts.dir) log.info(`未配置 gateway.defaultDir，使用 workspace：${prepared.dir}`);

  const lockFile = opts.lockFile ?? path.join(cfg.data, `gateway-${kind}.lock`);
  const lock = acquireLock(lockFile, {
    pid: process.pid,
    kind,
    botIdTail: kind === "wecom" ? tailOf(gw.platforms.wecom.botId) : undefined,
    startedAt: nowText(),
  });
  if (!lock.ok) {
    log.error(`已有 gateway 实例在运行：pid=${lock.holder.pid}（${lock.holder.kind}，启动于 ${lock.holder.startedAt}）`);
    log.error("同一个 bot 只允许一条连接，已拒绝本次启动（不与旧实例互踢）。");
    return EXIT_LOCKED;
  }

  let runtime: OpenCodeRuntime | null = null;
  let handler: MessageHandler;
  if (gw.handler === "opencode") {
    runtime = new OpenCodeRuntime(cfg, log);
    try {
      await runtime.ensure();
      if (!(await runtime.hasAgent(gw.opencode.agent))) {
        throw new Error(
          `共享 opencode serve 未加载 gateway agent「${gw.opencode.agent}」。` +
          `请等当前任务结束后重启 serve，或在 opencode.json 的 agents.${gw.opencode.agent} 配置后重启。`,
        );
      }
      handler = createOpenCodeHandler({
        runtime,
        config: gw.opencode,
        runtimeModel: cfg.runtime.model,
        dataDir: cfg.data,
        log,
      });
    } catch (e) {
      runtime.detach();
      releaseLock(lockFile);
      log.error(e instanceof Error ? e.message : String(e));
      return EXIT_CONNECTION;
    }
  } else {
    handler = resolveHandler(gw.handler);
  }

  let platform: Platform;
  try {
    platform = createPlatform(kind, { log, config: gw });
  } catch (e) {
    runtime?.detach();
    releaseLock(lockFile);
    log.error(e instanceof Error ? e.message : String(e));
    return EXIT_CONFIG;
  }

  const sessions = new SessionStore(prepared.dir);
  const abort = new AbortController();
  const runs = new SessionRuns(abort.signal);
  // 只有长任务 handler 需要排队提示；echo 这类瞬时回显保持上一轮的干净输出
  const queueFeedback = gw.handler === "opencode";
  let stopping = false;
  let fatal = false;
  let received = 0;
  let sent = 0;
  const startedAtIso = new Date().toISOString();
  const stateFile = opts.stateFile ?? stateFileFor(cfg, kind);
  const stopFile = opts.stopFile ?? stopFileFor(cfg, kind);

  const writeStateNow = (): void => {
    const all = sessions.list();
    const state: GatewayState = {
      pid: process.pid,
      kind,
      mode: opts.background ? "background" : "foreground",
      startedAt: startedAtIso,
      updatedAt: new Date().toISOString(),
      dir: prepared.dir,
      logFile: log.logFile,
      received,
      sent,
      sessions: all.length,
      running: all.filter((s) => s.current !== undefined).length,
      queued: all.reduce((n, s) => n + s.pending, 0),
    };
    writeGatewayState(stateFile, state);
  };

  let resolveStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });

  const stop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`正在停止：${reason}`);
    abort.abort();
    resolveStop();
  };

  platform.on("status", (s) => {
    switch (s.state) {
      case "connected":
        log.info(`[${kind}] 已连接`);
        break;
      case "reconnecting":
        log.warn(`[${kind}] 重连中${s.detail ? `：${s.detail}` : ""}`);
        break;
      case "kicked":
        fatal = true;
        log.error(`[${kind}] 被踢下线：${s.detail ?? ""}`);
        stop("被踢下线，不再重连");
        break;
      case "failed":
        fatal = true;
        log.error(`[${kind}] 连接不可恢复：${s.detail ?? ""}`);
        stop("连接不可恢复");
        break;
      case "stopped":
        // 平台自己停了（例如 fake 的 stdin 关闭）：外部没下停止指令时按正常退出处理
        if (!stopping) stop("平台已停止");
        break;
      default:
        break;
    }
  });

  const targetOf = (m: InboundMessage): ReplyTarget => ({ chatId: m.chatId, threadId: m.threadId, raw: m.raw });

  const replyText = async (target: ReplyTarget, text: string): Promise<void> => {
    const body = clampUtf8(text);
    if (!body) return;
    if (platform.capabilities.streaming && platform.openStream) {
      const stream = await platform.openStream(target);
      await stream.finish(body);
    } else {
      await platform.send(target, body);
    }
    sent++;
  };

  const handleMessage = async (msg: InboundMessage, session: Session, signal: AbortSignal): Promise<void> => {
    const target = targetOf(msg);
    log.info(`[${kind}] 收到 ${msg.chatType} 消息 ${msg.userId || "-"}：${preview(msg.text || `<${msg.mediaType}>`)}`);

    if (msg.mediaType) {
      await replyText(target, `暂不支持该消息类型（${msg.mediaType}）`);
      return;
    }
    if (!msg.text.trim()) {
      await replyText(target, "请发送具体内容。");
      return;
    }

    const command = handleSessionCommand(sessions, session, msg.text);
    if (command.handled) {
      if (command.command === "new") handler.reset?.(bindingKey(msg));
      await replyText(target, command.text);
      return;
    }

    let stream: StreamHandle | undefined;
    let streamBroken = false;
    let finished = false;
    const canStream = platform.capabilities.streaming && typeof platform.openStream === "function";
    const startedAt = Date.now();
    let lastProgressAt = 0;
    let lastLongNoticeAt = 0;

    const progress = (text: string): void => {
      if (finished) return;
      const now = Date.now();
      const intervalMs = Math.max(1, gw.opencode.progressIntervalSeconds) * 1000;
      if (now - lastProgressAt < intervalMs) return;
      lastProgressAt = now;

      const body = clampUtf8(text);
      if (!body) return;
      const windowMs = Math.max(1, gw.opencode.progressWindowMinutes) * 60_000;
      const inWindow = now - startedAt < windowMs;

      if (stream && !streamBroken && inWindow) {
        void stream.update(body).catch((e) => {
          streamBroken = true;
          log.warn(`[${kind}] 进度刷新失败：${sendErrorText(e)}`);
        });
        return;
      }

      // 超过流窗口，或平台本来就不支持流式：按长任务节奏发主动消息
      const noticeMs = Math.max(1, gw.opencode.longTaskNoticeMinutes) * 60_000;
      if (now - startedAt >= windowMs) {
        if (lastLongNoticeAt !== 0 && now - lastLongNoticeAt < noticeMs) return;
        lastLongNoticeAt = now;
      }
      void platform.send(target, body).then(() => { sent++; }).catch((e) => {
        log.warn(`[${kind}] 进度发送失败：${sendErrorText(e)}`);
      });
    };

    try {
      if (canStream && platform.openStream) {
        stream = await platform.openStream(target);
        await stream.update("正在处理…");
      }
      const ctx: HandlerContext = { dir: session.dir, sessionId: session.id, log, signal, progress };
      const result = await handler.handle(msg, ctx);
      finished = true;
      const body = clampUtf8(result.text);
      if (stream) await stream.finish(body);
      else await platform.send(target, body);
      sent++;
      log.info(`[${kind}] 已回复 ${msg.chatId}（${Buffer.byteLength(body, "utf8")} 字节）`);
    } catch (e) {
      finished = true;
      if (signal.aborted) {
        log.info(`[${kind}] 已停止 ${msg.chatId}`);
        // /stop：把当前这条流收成「已停止」，让用户看到的任务有终态；
        // Ctrl+C 退出时不再发消息，避免关进程还要等平台。
        if (!stopping) {
          try {
            if (stream) await stream.finish("已停止");
            else await platform.send(target, "已停止");
            sent++;
          } catch (sendErr) {
            log.warn(`[${kind}] 停止提示发送失败：${sendErrorText(sendErr)}`);
          }
        }
        return;
      }
      const detail = e instanceof Error ? e.message : String(e);
      log.error(`[${kind}] 处理失败：${detail}`);
      const text = clampUtf8(`处理失败：${detail}`);
      try {
        if (stream) await stream.finish(text);
        else await platform.send(target, text);
        sent++;
      } catch (sendErr) {
        log.error(`[${kind}] 失败提示也发不出去：${sendErrorText(sendErr)}`);
      }
    }
  };

  platform.on("message", (msg) => {
    received++;
    const key = msg.threadId ? `${msg.chatId}:${msg.threadId}` : msg.chatId;
    const session = sessions.getOrCreate(key);
    session.lastActiveAt = nowText();

    // /stop 不进 FIFO：长任务跑着时，排队等它等于永远停不下来
    if (isStopCommand(msg.text)) {
      const { running, cleared } = runs.stop(session);
      // 正在跑的那条会由 handleMessage 的 abort 分支把流收成「已停止」；
      // 只有没有运行任务时才需要在这里回一条。
      if (!running) {
        void replyText(targetOf(msg), cleared > 0 ? `队列已清空 ${cleared} 条` : "当前没有在执行");
      }
      return;
    }

    const ticket = runs.run(session, (signal) => handleMessage(msg, session, signal));
    if (ticket.queued && queueFeedback) {
      void replyText(targetOf(msg), `已收到，前面还有 ${ticket.ahead} 条，处理完按顺序回复`);
    }
  });

  // 必须保持 ref：进程靠它撑住事件循环，否则 await stopped 期间会以「unsettled top-level await」退出
  const heartbeat = setInterval(() => {
    log.info(`[${kind}] 心跳 收=${received} 发=${sent} 会话=${sessions.size()}`);
    writeStateNow();
  }, opts.heartbeatMs ?? HEARTBEAT_MS);

  // 后台 stop 用本地停止标记，不新增监听端口
  const stopPoll = setInterval(() => {
    try {
      if (fs.existsSync(stopFile)) stop("收到停止标记");
    } catch {
      // 文件系统瞬时错误不打断运行
    }
  }, 1000);

  const onSignal = (): void => stop("收到退出信号");
  if (opts.signal) {
    if (opts.signal.aborted) stop("外部已请求停止");
    else opts.signal.addEventListener("abort", () => stop("外部请求停止"), { once: true });
  } else {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  for (const line of banner(gw, kind, prepared.dir, prepared.created ? "（已创建）" : "", lockFile)) log.info(line);
  writeStateNow();

  try {
    await platform.start();
    opts.onReady?.(platform);
    log.info(`[${kind}] 就绪，等待消息${opts.background ? "（后台）" : opts.signal ? "" : "（Ctrl+C 退出）"}`);
    await stopped;
    return fatal ? EXIT_CONNECTION : 0;
  } catch (e) {
    log.error(`[${kind}] 启动失败：${sendErrorText(e)}`);
    return EXIT_CONNECTION;
  } finally {
    clearInterval(heartbeat);
    clearInterval(stopPoll);
    removeGatewayState(stateFile);
    try { fs.rmSync(stopFile, { force: true }); } catch { /* ignore */ }
    try {
      await platform.stop();
    } catch {
      // 已经断开
    }
    runtime?.detach();
    releaseLock(lockFile);
    if (!opts.signal) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    log.info(`[${kind}] 已断开`);
  }
}

function isStopCommand(text: string): boolean {
  const t = text.trim().toLowerCase();
  return t === "/stop" || t.startsWith("/stop ");
}

function sendErrorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

