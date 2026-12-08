import type { ResolvedConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { type Store, type TaskRow } from "./store.ts";
import { resolveFx } from "./fx.ts";
import type { ExecContext, ExecMetrics, ExecOutcome } from "./exec.ts";
import { renderDedupe, safeJson } from "./prompt.ts";
import { type OpenCodeRuntime, interruptBySavedServer } from "./runtime/opencode.ts";
import { runProgram } from "./executors/program.ts";
import { runAgent } from "./executors/agent.ts";
import { resolveRootCause } from "./rootcause.ts";

/** 一次执行的结局（由落库结果推导，供 CLI / worker 判断退出码） */
export type RunOutcome = "done" | "failed" | "rate_limited" | "lost" | "skipped";

export type RunDeps = {
  /** 本轮配置快照：任务用认领时的配置跑完，不受后续热加载影响 */
  cfg: ResolvedConfig;
  store: Store;
  log: Logger;
  /** agent 执行器用；program 任务不会调用 */
  runtime: () => Promise<OpenCodeRuntime>;
  /** 产了下游任务时通知调度层（可选） */
  onFollowUp?: () => void;
};

function leaseFor(cfg: ResolvedConfig, task: TaskRow): number {
  const timeout = cfg.types[task.type]?.timeoutSeconds ?? 900;
  return timeout + cfg.engine.leaseMarginSeconds;
}

/**
 * 单条任务的完整执行：租约心跳 → 执行器 → 落结果 → 产下游。
 *
 * 调用方必须已经认领（claim / claimById）并用 `task.worker` 与之匹配。
 * 消费者与 `run` / `run-one` 共用这一条路径，保证历史、成本、产物、通知口径一致。
 */
export async function runTaskOnce(deps: RunDeps, task: TaskRow): Promise<RunOutcome> {
  const { cfg, store, log } = deps;
  const type = cfg.types[task.type];
  const leaseSec = leaseFor(cfg, task);
  let lost = false;

  // claim 时用「最长的租约」保证不误判过期，认领后立刻按本任务时长收窄
  if (!store.heartbeat(task.id, task.worker, leaseSec)) {
    log.warn(`${task.id} 认领后租约已失效，跳过`);
    return "skipped";
  }

  const hb = setInterval(() => {
    if (lost) return;
    if (!store.heartbeat(task.id, task.worker, leaseSec)) {
      lost = true;
      log.warn(`${task.id} 租约丢失：中断会话并放弃本轮结果`);
      void abandonSession(cfg, store, log, task.id);
    }
  }, Math.max(10, cfg.engine.heartbeatSeconds) * 1000);
  hb.unref?.();

  const runId = store.startRun(task, task.worker);
  let metrics: ExecMetrics | null = null;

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

  const ctx: ExecContext = { task, cfg, log, store, runtime: deps.runtime };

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
    deps.onFollowUp?.();
  };

  try {
    const outcome = type?.executor === "agent" ? await runAgent(ctx) : await runProgram(ctx);
    metrics = { cost: outcome.cost, tokens: outcome.tokens, model: outcome.model };

    if (lost) return "lost";
    if (outcome.rateLimited) {
      await recordRun("rate_limited", { error: outcome.result || "provider 限流（429）" });
      store.rateLimited(task.id, task.worker, outcome.result || "provider 限流（429）");
      log.warn(`${task.id} 限流，退回队列（不计 attempts）`);
      return "rate_limited";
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
      return "lost";
    }
    produceFollowUps(outcome);
    // 根因：先解析回复/文档（0 成本），过长才调一次廉价模型压缩；失败不阻塞完成
    const rootCause = await resolveRootCause({
      resultText: outcome.result,
      artifacts: outcome.artifacts,
      workspace: cfg.workspace,
      opts: cfg.rootCause,
      log: (msg) => { log.info(`${task.id} ${msg}`); },
    });
    await recordRun("done", { rootCause });
    log.info(`完成 ${task.id}（${task.type}，${outcome.artifacts.length} 个产物，$${outcome.cost.toFixed(6)}）`);
    return "done";
  } catch (e) {
    if (lost) return "lost";
    const msg = e instanceof Error ? e.message : String(e);
    const m = (e as { metrics?: ExecMetrics }).metrics ?? metrics;
    await recordRun("failed", { error: msg, m });
    store.fail(task.id, task.worker, msg);
    log.error(`失败 ${task.id}（${task.type}）：${msg}`);
    return "failed";
  } finally {
    clearInterval(hb);
  }
}

/**
 * 租约丢失：中断在跑的会话，否则另一个 worker 接手后会双写。
 * 老 bugBot 的 LeaseKeeper 就是这个语义（见 docs/知识库/pipeagent/迭代/03 §3.1）。
 */
export async function abandonSession(
  cfg: ResolvedConfig,
  store: Store,
  log: Logger,
  taskId: string,
): Promise<void> {
  try {
    const row = store.get(taskId);
    const sid = row?.session_id ?? "";
    if (!sid) return;
    const ok = await interruptBySavedServer(cfg, sid);
    log.warn(`${taskId} ${ok ? "已中断会话" : "中断会话失败（serve 可能没在跑）"} ${sid}`);
  } catch (e) {
    log.warn(`${taskId} 中断会话异常：${e instanceof Error ? e.message : String(e)}`);
  }
}
