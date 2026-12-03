import os from "node:os";
import fs from "node:fs";
import { loadConfig, resolvePools, typesOfGroup, type ResolvedConfig } from "./config.ts";
import { Logger } from "./log.ts";
import { Store, nowIso, type TaskRow } from "./store.ts";
import { OpenCodeRuntime } from "./runtime/opencode.ts";
import { runTaskOnce } from "./runner.ts";
import { consumerInfoPath } from "./doctor.ts";

export type ConsumeOptions = {
  configPath: string;
  once?: boolean;
  types?: string[];
  /** 覆盖 agent 池并发（兼容旧 --concurrency） */
  concurrency?: number;
  /** 覆盖任意组并发，如 { alert: 2 }（--group alert=2） */
  pools?: Record<string, number>;
  /** 优雅停止：不再认领新任务，等在跑的结束（测试 / 父进程控制用） */
  signal?: AbortSignal;
};

function maxTimeoutSeconds(cfg: ResolvedConfig): number {
  let max = 60;
  for (const t of Object.values(cfg.types)) {
    if (t.enabled && t.timeoutSeconds > max) max = t.timeoutSeconds;
  }
  return max;
}

/** "YYYY-MM-DD HH:mm:ss"（本机时区）→ 距现在多少毫秒；空 / 非法返回 null */
function msUntil(at: string | null): number | null {
  if (!at) return null;
  const t = new Date(at.replace(" ", "T")).getTime();
  return Number.isNaN(t) ? null : t - Date.now();
}

/**
 * 消费者：认领 → 执行 → 落结果。
 * 同一台机器可以起多个，靠数据库原子认领互斥。
 *
 * 调度模型（方案 1）：
 *   - 分组池：按 types.<t>.group（缺省 executor）分额度，组之间不互相饿死；
 *   - 三源唤醒：任务完成 / 下一个 run_at 到点 / 兜底轮询，任一发生就重新认领；
 *   - 每个被认领的任务自己一个 async 协程，互不等待（实现见 runner.runTaskOnce）。
 */
export async function runConsume(opts: ConsumeOptions, log: Logger): Promise<number> {
  let cfg = loadConfig(opts.configPath);
  const store = new Store(cfg.dbPath);

  let runtime: OpenCodeRuntime | null = null;
  const runtimeFor = async (): Promise<OpenCodeRuntime> => {
    if (!runtime) runtime = new OpenCodeRuntime(cfg, log);
    await runtime.ensure();
    return runtime;
  };

  /** taskId → 所属组 + 协程；active.size 即全局在跑数 */
  const active = new Map<string, { group: string; promise: Promise<void> }>();
  const poolActive = new Map<string, number>();
  const activeIn = (group: string): number => poolActive.get(group) ?? 0;
  const totalActive = (): number => active.size;

  let stopping = false;
  let slot = 0;
  let lastPrune = 0;

  // ---- 三源唤醒 ----------------------------------------------------------
  let wake: (() => void) | null = null;
  let wakePending = false;

  const signalWake = (): void => {
    const w = wake;
    if (!w) { wakePending = true; return; }
    wake = null;
    w();
  };

  /** 睡 ms，或被 signalWake 提前叫醒（定时器必须保持 ref：否则无任务时进程会直接退出） */
  const sleepOrWake = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });

  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    log.warn("收到停止信号：不再认领新任务，等在跑的任务结束（再按一次强制退出）");
    signalWake();
    process.once("SIGINT", () => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const onAbort = (): void => onSignal();
  if (opts.signal) {
    if (opts.signal.aborted) onSignal();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  /** 挂一个任务协程：异常只记日志，绝不逃逸成未处理的 rejection */
  const startTask = (task: TaskRow, group: string): void => {
    poolActive.set(group, activeIn(group) + 1);
    const promise = runTaskOnce({
      cfg,
      store,
      log,
      runtime: runtimeFor,
      onFollowUp: signalWake,
    }, task)
      .then(() => undefined)
      .catch((e) => {
        log.error(`${task.id} 执行协程异常：${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        poolActive.set(group, Math.max(0, activeIn(group) - 1));
        active.delete(task.id);
        signalWake();
      });
    active.set(task.id, { group, promise });
  };

  const reap = (): void => {
    const rows = store.reapExpired(cfg.engine.leaseRecoverySeconds);
    for (const r of rows) {
      log.warn(`租约过期回收 ${r.id}（attempts=${r.attempts}/${r.max_attempts} → ${r.status}）`);
    }
  };

  /** 心跳文件：doctor 用它判断消费者是否活着（不写库，避免和任务状态混在一起） */
  const writePresence = (pools: Record<string, number>, maxTotal: number): void => {
    try {
      fs.mkdirSync(cfg.data, { recursive: true });
      fs.writeFileSync(consumerInfoPath(cfg), JSON.stringify({
        pid: process.pid,
        at: nowIso(),
        pollSeconds: cfg.engine.pollSeconds,
        concurrency: pools.agent ?? 0,
        pools,
        maxTotalConcurrency: maxTotal,
        types: opts.types ?? [],
        host: os.hostname(),
      }), "utf8");
    } catch { /* 写不进去不影响消费 */ }
  };

  try {
    while (!stopping) {
      try {
        cfg = loadConfig(opts.configPath);
      } catch (e) {
        // 配置被改坏（如新组没配池）不应让常驻进程崩溃重启；沿用上一轮配置继续跑
        log.error(`配置加载失败，沿用上一轮：${e instanceof Error ? e.message : String(e)}`);
        await sleepOrWake(Math.max(1, cfg.engine.pollSeconds) * 1000);
        continue;
      }
      const limits: Record<string, number> = { ...resolvePools(cfg), ...(opts.pools ?? {}) };
      if (opts.concurrency !== undefined) limits.agent = Math.max(1, opts.concurrency);
      const maxTotal = cfg.engine.maxTotalConcurrency > 0 ? cfg.engine.maxTotalConcurrency : Infinity;

      writePresence(limits, Number.isFinite(maxTotal) ? maxTotal : 0);
      reap();

      if (Date.now() - lastPrune > 3600_000) {
        store.pruneEvents(cfg.engine.eventKeepDays);
        lastPrune = Date.now();
      }

      for (const group of Object.keys(limits)) {
        const limit = Math.max(0, Math.floor(limits[group] ?? 0));
        if (limit <= 0) continue;
        // 空数组在 claim 里等于「不过滤」，必须跳过，否则会抢到别的组的任务
        const claimTypes = typesOfGroup(cfg, group, opts.types);
        if (claimTypes.length === 0) continue;

        while (!stopping && activeIn(group) < limit && totalActive() < maxTotal) {
          // 串行类型：库里已有 running 的就不认领（跨进程可靠，不只看本进程 active）
          const excludeTypes = cfg.engine.serialTypes.filter((t) => store.hasRunningType(t));
          const task = store.claim({
            worker: `${os.hostname()}#${process.pid}#${group}#${slot++}`,
            leaseSec: maxTimeoutSeconds(cfg) + cfg.engine.leaseMarginSeconds,
            retryGapMinutes: cfg.engine.retryGapMinutes,
            types: claimTypes,
            excludeTypes,
          });
          if (!task) break;
          log.info(`认领 ${task.id}（${group}:${task.type}${task.title ? `，${task.title}` : ""}，第 ${task.attempts} 次）`);
          startTask(task, group);
        }
      }

      if (opts.once) break;
      if (stopping) break;
      // 睡眠期间发生过完成事件：立刻回上面再认领一轮
      if (wakePending) { wakePending = false; continue; }

      const pollMs = Math.max(1, cfg.engine.pollSeconds) * 1000;
      const hasRoom = Object.entries(limits).some(([g, n]) =>
        activeIn(g) < Math.max(0, Math.floor(n ?? 0)) && totalActive() < maxTotal);
      const due = hasRoom ? msUntil(store.nextDueAt()) : null;
      const wait = due === null ? pollMs : Math.min(pollMs, Math.max(20, due));
      await sleepOrWake(wait);
    }

    if (active.size > 0) log.info(`等待 ${active.size} 条任务结束…`);
    await Promise.allSettled([...active.values()].map((v) => v.promise));
    return 0;
  } finally {
    for (const t of ["SIGINT", "SIGTERM"] as const) process.removeListener(t, onSignal);
    opts.signal?.removeEventListener("abort", onAbort);
    const rt = runtime as OpenCodeRuntime | null;
    if (rt !== null && rt.owned) rt.detach();
    try {
      const p = consumerInfoPath(cfg);
      const j = JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number };
      if (Number(j.pid) === process.pid) fs.unlinkSync(p);
    } catch { /* 没写过或已被删 */ }
    store.close();
  }
}
