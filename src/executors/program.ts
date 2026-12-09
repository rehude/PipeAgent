import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecContext, ExecOutcome, ProgramFn, ProgramResult } from "../exec.ts";
import { clip, emptyOutcome } from "../exec.ts";
import { safeJson } from "../prompt.ts";
import { renderDedupe } from "../prompt.ts";
import { buildArtifactSpec, missingRequiredForProgram } from "../artifacts.ts";

/**
 * program 执行器：加载入口文件，调用 default（或 run），带超时。
 * 入口相对配置文件所在目录；支持 .mjs / .js / .ts（Node 24 可直接跑 TS）。
 */
export async function runProgram(ctx: ExecContext): Promise<ExecOutcome> {
  const { task, cfg, log, store } = ctx;
  const type = cfg.types[task.type];
  if (!type?.entry) throw new Error(`类型 ${task.type} 没有配置 entry`);

  const entry = path.isAbsolute(type.entry) ? type.entry : path.resolve(cfg.rootDir, type.entry);
  const mod = (await import(`${pathToFileURL(entry).href}?v=${Date.now()}`)) as {
    default?: ProgramFn;
    run?: ProgramFn;
  };
  const fn = mod.default ?? mod.run;
  if (typeof fn !== "function") {
    throw new Error(`入口文件没有导出函数（export default 或 export function run）：${entry}`);
  }

  const payload = safeJson(task.payload);
  const produce = (input: {
    type: string;
    payload?: Record<string, unknown>;
    title?: string;
    dedupe?: string;
    runAt?: string;
    priority?: number;
    parentId?: string;
  }): { id: string; deduped: boolean } => {
    const childType = cfg.types[input.type];
    if (!childType) throw new Error(`produce 的任务类型未注册：${input.type}`);
    const p = input.payload ?? {};
    const key = input.dedupe ? renderDedupe(input.dedupe, p) : "";
    const r = store.produce({
      type: input.type,
      payload: p,
      title: input.title,
      dedupeKey: key,
      dedupeScope: childType.dedupeScope,
      runAt: input.runAt,
      priority: input.priority,
      parentId: input.parentId ?? task.id,
      maxAttempts: childType.maxAttempts,
    });
    log.info(`  ${task.id} → 产出 ${r.task.id}（${input.type}${r.deduped ? "，重复已挡" : ""}）`);
    return { id: r.task.id, deduped: r.deduped };
  };

  const work = Promise.resolve(fn({
    task,
    typeConfig: type,
    payload,
    title: task.title,
    workspace: cfg.workspace,
    data: cfg.data,
    code: cfg.code,
    sources: cfg.sources,
    firstRun: cfg.firstRun,
    notify: cfg.notify,
    rootCause: cfg.rootCause,
    api: { enabled: cfg.api.enabled, host: cfg.api.host, port: cfg.api.port },
    meta: { get: (k: string) => store.getMeta(k), set: (k: string, v: string) => store.setMeta(k, v) },
    produce,
    log: (msg: string) => log.info(`  ${task.id} ${msg}`),
  }));

  const timeoutMs = type.timeoutSeconds * 1000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`program 执行超时（>${type.timeoutSeconds}s）`)), timeoutMs);
    timer.unref?.();
  });

  let raw: ProgramResult;
  try {
    raw = await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const out = emptyOutcome();
  if (typeof raw === "string") {
    out.result = clip(raw);
  } else if (raw && typeof raw === "object") {
    out.result = clip(String(raw.result ?? ""));
    out.artifacts = Array.isArray(raw.artifacts) ? raw.artifacts.map(String) : [];
    out.retryable = raw.retryable !== false;
    out.rateLimited = raw.rateLimited === true;
  }

  const spec = buildArtifactSpec(type, task, cfg);
  if (spec && spec.require.length > 0) {
    const missing = missingRequiredForProgram(cfg.workspace, spec.require, out.artifacts, task.started_at);
    if (missing.length > 0) {
      throw new Error(`缺少产物：${missing.join("、")}（返回值与磁盘上都没有本次新建/更新的文件）`);
    }
  }
  return out;
}
