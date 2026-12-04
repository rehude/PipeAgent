import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ResolvedConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { missingCredentials, resolvePlatformKind } from "./config.ts";
import { isPidAlive, readLock } from "./lock.ts";

export type GatewayMode = "foreground" | "background";

export type GatewayState = {
  pid: number;
  kind: string;
  mode: GatewayMode;
  startedAt: string;
  updatedAt: string;
  dir: string;
  logFile: string;
  received: number;
  sent: number;
  sessions: number;
  running: number;
  queued: number;
};

export type LifecycleOptions = {
  platform?: string;
  dir?: string;
  json?: boolean;
  /** cli.ts 的入口路径，后台子进程要用 */
  cliFile?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function lockFileFor(cfg: ResolvedConfig, kind: string): string {
  return path.join(cfg.data, `gateway-${kind}.lock`);
}

export function stateFileFor(cfg: ResolvedConfig, kind: string): string {
  return path.join(cfg.data, `gateway-${kind}.state.json`);
}

export function stopFileFor(cfg: ResolvedConfig, kind: string): string {
  return path.join(cfg.data, `gateway-${kind}.stop`);
}

export function readGatewayState(file: string): GatewayState | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<GatewayState>;
    if (!Number.isFinite(Number(j.pid))) return null;
    return {
      pid: Number(j.pid),
      kind: String(j.kind ?? ""),
      mode: j.mode === "background" ? "background" : "foreground",
      startedAt: String(j.startedAt ?? ""),
      updatedAt: String(j.updatedAt ?? ""),
      dir: String(j.dir ?? ""),
      logFile: String(j.logFile ?? ""),
      received: Number(j.received ?? 0) || 0,
      sent: Number(j.sent ?? 0) || 0,
      sessions: Number(j.sessions ?? 0) || 0,
      running: Number(j.running ?? 0) || 0,
      queued: Number(j.queued ?? 0) || 0,
    };
  } catch {
    return null;
  }
}

export function writeGatewayState(file: string, state: GatewayState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch {
    // 状态写不进去不影响 gateway 本身
  }
}

export function removeGatewayState(file: string): void {
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
}

function uptimeText(startedAt: string): string {
  const t = Date.parse(startedAt);
  if (!Number.isFinite(t)) return "-";
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}h${m}m` : m > 0 ? `${m}m${s}s` : `${s}s`;
}

function cleanup(cfg: ResolvedConfig, kind: string, removeLock: boolean): void {
  removeGatewayState(stateFileFor(cfg, kind));
  try { fs.rmSync(stopFileFor(cfg, kind), { force: true }); } catch { /* ignore */ }
  if (removeLock) {
    try { fs.rmSync(lockFileFor(cfg, kind), { force: true }); } catch { /* ignore */ }
  }
}

function alivePid(cfg: ResolvedConfig, kind: string): { pid: number; startedAt: string } | null {
  const lock = readLock(lockFileFor(cfg, kind));
  if (!lock || !isPidAlive(lock.pid)) return null;
  return { pid: lock.pid, startedAt: lock.startedAt };
}

/**
 * 后台子进程：detached + 忽略 stdio + windowsHide，父进程立即返回。
 * 子进程自己写 lock/state；父进程只等到 lock 出现，避免把“启动中”误判成失败太久。
 */
async function start(cfg: ResolvedConfig, kind: string, opts: LifecycleOptions, _log: Logger): Promise<number> {
  const running = alivePid(cfg, kind);
  if (running) {
    console.log(`gateway ${kind} 已在运行 pid=${running.pid}（启动于 ${running.startedAt}）`);
    return 0;
  }

  const missing = missingCredentials(cfg.gateway, kind);
  if (missing.length > 0) {
    console.error(`缺少凭证：${missing.join(" / ")}（写环境变量，或写进 config.local.yaml）`);
    return 2;
  }
  if (!opts.cliFile) {
    console.error("缺少 CLI 入口路径，无法后台启动");
    return 2;
  }

  // 陈旧锁/停止标记先清掉；子进程起来后会重新写自己的 lock
  try { fs.rmSync(lockFileFor(cfg, kind), { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(stopFileFor(cfg, kind), { force: true }); } catch { /* ignore */ }

  const args = ["--no-warnings", opts.cliFile, "gateway"];
  if (opts.platform) args.push(opts.platform);
  args.push("--background");
  if (opts.dir) args.push("--dir", opts.dir);
  if (cfg.configPath) args.push("--config", cfg.configPath);
  if (cfg.localPath) args.push("--local", cfg.localPath);

  const child = spawn(process.execPath, args, {
    cwd: cfg.rootDir,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid;
  if (!pid) {
    console.error(`gateway ${kind} 启动失败：拿不到子进程 pid`);
    return 3;
  }

  const exitState: { code: number | null } = { code: null };
  child.once("exit", (code) => { exitState.code = code ?? -1; });

  // 子进程要加载 runtime/连平台；最多等 15 秒
  for (let i = 0; i < 150; i++) {
    const lock = readLock(lockFileFor(cfg, kind));
    if (lock?.pid === pid && isPidAlive(pid)) {
      console.log(`gateway ${kind} 已在后台启动 pid=${pid}`);
      console.log(`  模式  background`);
      console.log(`  日志  ${cfg.logDir}`);
      console.log(`  状态  gateway status${opts.platform ? ` ${opts.platform}` : ""}`);
      return 0;
    }
    if (exitState.code !== null) break;
    await sleep(100);
  }

  console.error(`gateway ${kind} 启动失败或超时${exitState.code !== null ? `（退出码 ${exitState.code}）` : ""}；查看日志 ${cfg.logDir}`);
  return 3;
}

async function status(cfg: ResolvedConfig, kind: string, opts: LifecycleOptions): Promise<number> {
  const lock = readLock(lockFileFor(cfg, kind));
  const state = readGatewayState(stateFileFor(cfg, kind));
  const running = Boolean(lock && isPidAlive(lock.pid));
  const pid = lock?.pid ?? state?.pid ?? null;
  const payload = {
    kind,
    running,
    stale: Boolean(lock && !running),
    pid,
    mode: state?.mode ?? null,
    startedAt: state?.startedAt ?? lock?.startedAt ?? "",
    uptime: state?.startedAt ? uptimeText(state.startedAt) : (lock?.startedAt ?? ""),
    dir: state?.dir ?? "",
    logFile: state?.logFile ?? "",
    received: state?.received ?? 0,
    sent: state?.sent ?? 0,
    sessions: state?.sessions ?? 0,
    runningSessions: state?.running ?? 0,
    queued: state?.queued ?? 0,
    updatedAt: state?.updatedAt ?? "",
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return running ? 0 : 1;
  }

  if (!running) {
    console.log(`gateway ${kind} 未运行${lock ? `（陈旧锁 pid=${lock.pid}）` : ""}`);
    return 1;
  }
  console.log(`gateway ${kind} 运行中`);
  console.log(`  pid    ${pid}`);
  console.log(`  模式   ${payload.mode ?? "-"}`);
  console.log(`  启动   ${payload.startedAt || "-"}（已运行 ${payload.uptime || "-"}）`);
  if (payload.dir) console.log(`  目录   ${payload.dir}`);
  if (payload.logFile) console.log(`  日志   ${payload.logFile}`);
  console.log(`  统计   收=${payload.received} 发=${payload.sent} 会话=${payload.sessions} 运行=${payload.runningSessions} 排队=${payload.queued}`);
  return 0;
}

async function stop(cfg: ResolvedConfig, kind: string, opts: LifecycleOptions): Promise<number> {
  const lock = readLock(lockFileFor(cfg, kind));
  if (!lock || !isPidAlive(lock.pid)) {
    cleanup(cfg, kind, true);
    if (!opts.json) console.log(`gateway ${kind} 未运行`);
    return 0;
  }

  const file = stopFileFor(cfg, kind);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ pid: lock.pid, at: new Date().toISOString(), by: process.pid })}\n`, "utf8");
  } catch (e) {
    console.error(`写停止标记失败：${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  for (let i = 0; i < 100; i++) {
    if (!isPidAlive(lock.pid)) break;
    await sleep(100);
  }
  if (isPidAlive(lock.pid)) {
    console.error(`已写停止标记，但 10 秒内未退出：pid=${lock.pid}（可稍后 gateway status 查看）`);
    return 1;
  }

  cleanup(cfg, kind, true);
  if (!opts.json) console.log(`已停止 gateway ${kind}（pid=${lock.pid}）`);
  return 0;
}

export async function runLifecycle(
  cfg: ResolvedConfig,
  sub: "start" | "stop" | "status" | "restart" | "ensure",
  opts: LifecycleOptions,
  log: Logger,
): Promise<number> {
  let kind: string;
  try {
    kind = resolvePlatformKind(cfg.gateway, opts.platform);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }

  switch (sub) {
    case "start":
      return await start(cfg, kind, opts, log);
    case "status":
      return await status(cfg, kind, opts);
    case "stop":
      return await stop(cfg, kind, opts);
    case "restart": {
      const code = await stop(cfg, kind, opts);
      if (code !== 0) return code;
      return await start(cfg, kind, opts, log);
    }
    case "ensure": {
      if (alivePid(cfg, kind)) return 0;
      return await start(cfg, kind, opts, log);
    }
  }
}
