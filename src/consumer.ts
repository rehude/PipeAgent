import os from "node:os";
import fs from "node:fs";
import { loadConfig, type ResolvedConfig } from "./config.ts";
import { Logger } from "./log.ts";
import { Store, nowIso, type TaskRow } from "./store.ts";
import { resolveFx } from "./fx.ts";
import type { ExecContext, ExecMetrics, ExecOutcome } from "./exec.ts";
import { renderDedupe, safeJson } from "./prompt.ts";
import { OpenCodeRuntime } from "./runtime/opencode.ts";
import { runProgram } from "./executors/program.ts";
import { runAgent } from "./executors/agent.ts";
import { consumerInfoPath } from "./doctor.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ConsumeOptions = {
  configPath: string;
  once?: boolean;
  types?: string[];
  concurrency?: number;
};

function maxTimeoutSeconds(cfg: ResolvedConfig): number {
  let max = 60;
  for (const t of Object.values(cfg.types)) {
    if (t.enabled && t.timeoutSeconds > max) max = t.timeoutSeconds;
  }
  return max;
}

function leaseFor(cfg: ResolvedConfig, task: TaskRow): number {
  const t = cfg.types[task.type];
  const timeout = t?.timeoutSeconds ?? 900;
  return timeout + cfg.engine.leaseMarginSeconds;
}

/**
 * 消费者：认领 → 执行 → 落结果。
 * 同一台机器可以起多个，靠数据库原子认领互斥。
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

  const active = new Map<string, Promise<void>>();
  let stopping = false;
  let slot = 0;
  let lastPrune = 0;

  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    log.warn("收到停止信号：不再认领新任务，等在跑的任务结束（再按一次强制退出）");
    process.once("SIGINT", () => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const execute = async (task: TaskRow): Promise<void> => {
    const type = cfg.types[task.type];
    const timeout = type?.timeoutSeconds ?? 900;
    const leaseSec = leaseFor(cfg, task);
    let lost = false;

    // claim 时用「最长的租约」保证不误判过期，认领后立刻按本任务时长收窄
    if (!store.heartbeat(task.id, task.worker, leaseSec)) {
      log.warn(`${task.id} 认领后租约已失效，跳过`);
      return;
    }

    const hb = setInterval(() => {
      if (!store.heartbeat(task.id, task.worker, leaseSec)) {
        lost = true;
        log.warn(`${task.id} 租约丢失：放弃本轮结果`);
      }
    }, Math.max(10, cfg.engine.heartbeatSeconds) * 1000);
    hb.unref?.();

    const runId = store.startRun(task, task.worker);
    let metrics: ExecMetrics | null = null;

    const rootCauseOf = (text: string): string => {
      const m = /^根因[:：]\s*(.+)$/m.exec(text ?? "");
      return m ? (m[1] ?? "").trim().slice(0, 500) : "";
    };

    /** 收尾这次执行：有花费才取汇率，取不到不影响主流程 */
    const recordRun = async (
      status: "done" | "failed" | "rate_limited",
      input: { error?: string; rootCause?: string; m?: ExecMetrics | null },
    ): Promise<void> => {
      const m = input.m ?? metrics;
      let fxRate = 0;
      let costCny = 0;
      if (m && m.cost > 0) {
        try {
          const fx = await resolveFx(store);
          fxRate = fx.rate;
          costCny = m.cost * fx.rate;
        } catch { /* 汇率失败不影响任务 */ }
      }
      store.finishRun(runId, {
        status,
        costUsd: m?.cost ?? 0,
        fxRate,
        costCny,
        tokens: m?.tokens,
        model: m?.model,
        error: input.error,
        rootCause: input.rootCause,
      });
    };

    const ctx: ExecContext = { task, cfg, log, store, runtime: runtimeFor };

    /** 成功后按类型配置产下游（N10：analyze → commit）；失败只记日志，不影响主任务 */
    const produceFollowUps = (outcome: ExecOutcome): void => {
      const childTypes = cfg.types[task.type]?.followUps ?? [];
      if (childTypes.length === 0) return;
      const payload = safeJson(task.payload);
      const base = {
        parent_task_id: task.id,
        analyze_task_id: task.id,
        task_id: task.id,
        bug_id: String(payload.id ?? ""),
        title: task.title,
        artifacts: outcome.artifacts,
      };
      for (const childName of childTypes) {
        const child = cfg.types[childName];
        if (!child) continue;
        try {
          const key = child.dedupe ? renderDedupe(child.dedupe, base) : "";
          const r = store.produce({
            type: childName,
            payload: base,
            title: `${childName} ${task.id}`.slice(0, 80),
            dedupeKey: key,
            dedupeScope: child.dedupeScope,
            parentId: task.id,
            maxAttempts: child.maxAttempts,
          });
          log.info(`  ${task.id} → 下游 ${r.task.id}（${childName}${r.deduped ? "，重复已挡" : ""}）`);
        } catch (e) {
          log.error(`${task.id} 产下游 ${childName} 失败：${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };

    try {
      const outcome = type?.executor === "agent" ? await runAgent(ctx) : await runProgram(ctx);
      metrics = { cost: outcome.cost, tokens: outcome.tokens, model: outcome.model };

      if (lost) return;
      if (outcome.rateLimited) {
        await recordRun("rate_limited", { error: outcome.result || "provider 限流（429）" });
        store.rateLimited(task.id, task.worker, outcome.result || "provider 限流（429）");
        log.warn(`${task.id} 限流，退回队列（不计 attempts）`);
        return;
      }
      if (type?.requireArtifacts && outcome.artifacts.length === 0) {
        throw new Error(`没有产生任何产物（types.${task.type}.requireArtifacts=true）`);
      }
      const ok = store.complete(task.id, task.worker, {
        result: outcome.result,
        artifacts: outcome.artifacts,
        sessionId: outcome.sessionId,
      });
      if (!ok) {
        store.closeRunningRuns(task.id, "crashed", "完成时已不持有租约");
        log.warn(`${task.id} 完成时已不持有租约，结果作废`);
        return;
      }
      produceFollowUps(outcome);
      await recordRun("done", { rootCause: rootCauseOf(outcome.result) });
      log.info(`完成 ${task.id}（${task.type}，${outcome.artifacts.length} 个产物，$${outcome.cost.toFixed(6)}）`);
    } catch (e) {
      if (lost) return;
      const msg = e instanceof Error ? e.message : String(e);
      const m = (e as { metrics?: ExecMetrics }).metrics ?? metrics;
      await recordRun("failed", { error: msg, m });
      store.fail(task.id, task.worker, msg);
      log.error(`失败 ${task.id}（${task.type}）：${msg}`);
    } finally {
      clearInterval(hb);
    }
  };

  const reap = (): void => {
    const rows = store.reapExpired(cfg.engine.leaseRecoverySeconds);
    for (const r of rows) {
      log.warn(`租约过期回收 ${r.id}（attempts=${r.attempts}/${r.max_attempts} → ${r.status}）`);
    }
  };

  /** 心跳文件：doctor 用它判断消费者是否活着（不写库，避免和任务状态混在一起） */
  const writePresence = (concurrency: number): void => {
    try {
      fs.mkdirSync(cfg.data, { recursive: true });
      fs.writeFileSync(consumerInfoPath(cfg), JSON.stringify({
        pid: process.pid,
        at: nowIso(),
        pollSeconds: cfg.engine.pollSeconds,
        concurrency,
        types: opts.types ?? [],
        host: os.hostname(),
      }), "utf8");
    } catch { /* 写不进去不影响消费 */ }
  };

  try {
    while (!stopping) {
      cfg = loadConfig(opts.configPath);
      const concurrency = Math.max(1, opts.concurrency ?? cfg.engine.concurrency);
      writePresence(concurrency);
      reap();

      if (Date.now() - lastPrune > 3600_000) {
        store.pruneEvents(cfg.engine.eventKeepDays);
        lastPrune = Date.now();
      }

      while (!stopping && active.size < concurrency) {
        // 串行类型：库里已有 running 的就不认领（跨进程可靠，不只看本进程 active）
        const excludeTypes = cfg.engine.serialTypes.filter((t) => store.hasRunningType(t));
        const task = store.claim({
          worker: `${os.hostname()}#${process.pid}#${slot++}`,
          leaseSec: maxTimeoutSeconds(cfg) + cfg.engine.leaseMarginSeconds,
          retryGapMinutes: cfg.engine.retryGapMinutes,
          types: opts.types,
          excludeTypes,
        });
        if (!task) break;
        log.info(`认领 ${task.id}（${task.type}${task.title ? `，${task.title}` : ""}，第 ${task.attempts} 次）`);
        const p = execute(task).finally(() => { active.delete(task.id); });
        active.set(task.id, p);
      }

      if (opts.once) break;
      await sleep(Math.max(1, cfg.engine.pollSeconds) * 1000);
    }

    if (active.size > 0) log.info(`等待 ${active.size} 条任务结束…`);
    await Promise.allSettled([...active.values()]);
    return 0;
  } finally {
    for (const t of ["SIGINT", "SIGTERM"] as const) process.removeListener(t, onSignal);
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
