import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export type ExecutorKind = "program" | "agent";

export type TypeConfig = {
  executor: ExecutorKind;
  /** program 执行器：入口文件（相对配置文件所在目录） */
  entry: string;
  /** agent 执行器：提示词模板（相对配置文件所在目录） */
  prompt: string;
  /** agent 执行器：provider/model；空则用 runtime.model */
  model: string;
  timeoutSeconds: number;
  maxAttempts: number;
  /** 幂等键模板，支持 {payload 字段} / {date} / {bucket5m} */
  dedupe: string;
  enabled: boolean;
};

export type EngineConfig = {
  concurrency: number;
  pollSeconds: number;
  leaseMarginSeconds: number;
  heartbeatSeconds: number;
  retryGapMinutes: number;
  /** 租约过期后多久重新排队（崩溃恢复，不走业务重试间隔） */
  leaseRecoverySeconds: number;
  maxAttempts: number;
  eventKeepDays: number;
};

export type RuntimeConfig = {
  kind: "opencode";
  port: number;
  model: string;
  permissions: string;
};

export type ResolvedConfig = {
  configPath: string;
  rootDir: string;
  name: string;
  workspace: string;
  data: string;
  engine: EngineConfig;
  types: Record<string, TypeConfig>;
  runtime: RuntimeConfig;
  log: { dir: string; keepDays: number };
  dbPath: string;
  logDir: string;
};

const ENGINE_DEFAULTS: EngineConfig = {
  concurrency: 4,
  pollSeconds: 5,
  leaseMarginSeconds: 300,
  heartbeatSeconds: 60,
  retryGapMinutes: 15,
  leaseRecoverySeconds: 30,
  maxAttempts: 3,
  eventKeepDays: 30,
};

function expandPath(p: string): string {
  let s = p.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, key: string) => process.env[key] ?? "");
  if (s === "~") s = os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

export function findConfigPath(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.PIPEAGENT_CONFIG,
    path.resolve("pipeagent.yaml"),
    path.resolve("config.yaml"),
  ].filter((x): x is string => typeof x === "string" && x.length > 0);
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(abs)) return abs;
  }
  throw new Error(`找不到配置文件：试过 ${candidates.join(" / ")}（可用 --config 或 PIPEAGENT_CONFIG 指定）`);
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function loadConfig(explicitPath?: string): ResolvedConfig {
  const configPath = findConfigPath(explicitPath);
  const rootDir = path.dirname(configPath);
  const raw = (parseYaml(fs.readFileSync(configPath, "utf8")) ?? {}) as Record<string, unknown>;

  const workspaceRaw = str(raw.workspace);
  const dataRaw = str(raw.data);
  if (!workspaceRaw) throw new Error(`配置缺少 workspace（产物与 agent 的工作目录）：${configPath}`);
  if (!dataRaw) throw new Error(`配置缺少 data（数据库 / 日志目录）：${configPath}`);

  const workspace = expandPath(workspaceRaw);
  if (!fs.existsSync(workspace)) throw new Error(`workspace 不存在：${workspace}`);

  const data = expandPath(dataRaw);
  const engineRaw = (raw.engine ?? {}) as Record<string, unknown>;
  const engine: EngineConfig = {
    concurrency: Math.max(1, num(engineRaw.concurrency, ENGINE_DEFAULTS.concurrency)),
    pollSeconds: Math.max(1, num(engineRaw.pollSeconds, ENGINE_DEFAULTS.pollSeconds)),
    leaseMarginSeconds: Math.max(60, num(engineRaw.leaseMarginSeconds, ENGINE_DEFAULTS.leaseMarginSeconds)),
    heartbeatSeconds: Math.max(10, num(engineRaw.heartbeatSeconds, ENGINE_DEFAULTS.heartbeatSeconds)),
    retryGapMinutes: Math.max(0, num(engineRaw.retryGapMinutes, ENGINE_DEFAULTS.retryGapMinutes)),
    leaseRecoverySeconds: Math.max(0, num(engineRaw.leaseRecoverySeconds, ENGINE_DEFAULTS.leaseRecoverySeconds)),
    maxAttempts: Math.max(1, num(engineRaw.maxAttempts, ENGINE_DEFAULTS.maxAttempts)),
    eventKeepDays: Math.max(1, num(engineRaw.eventKeepDays, ENGINE_DEFAULTS.eventKeepDays)),
  };

  const runtimeRaw = (raw.runtime ?? {}) as Record<string, unknown>;
  const kind = str(runtimeRaw.kind, "opencode");
  if (kind !== "opencode") throw new Error(`runtime.kind 只支持 opencode，当前是：${kind}`);
  const runtime: RuntimeConfig = {
    kind: "opencode",
    port: Math.max(1, num(runtimeRaw.port, 4096)),
    model: str(runtimeRaw.model),
    permissions: str(runtimeRaw.permissions, "opencode.json"),
  };

  const typesRaw = (raw.types ?? {}) as Record<string, unknown>;
  const types: Record<string, TypeConfig> = {};
  for (const [name, value] of Object.entries(typesRaw)) {
    const t = (value ?? {}) as Record<string, unknown>;
    const executor = str(t.executor);
    if (executor !== "program" && executor !== "agent") {
      throw new Error(`types.${name}.executor 只能是 program 或 agent，当前是：${executor || "空"}`);
    }
    const type: TypeConfig = {
      executor,
      entry: str(t.entry),
      prompt: str(t.prompt),
      model: str(t.model),
      timeoutSeconds: Math.max(1, num(t.timeoutSeconds, 900)),
      maxAttempts: Math.max(1, num(t.maxAttempts, engine.maxAttempts)),
      dedupe: str(t.dedupe),
      enabled: t.enabled !== false,
    };
    if (type.executor === "program" && !type.entry) {
      throw new Error(`types.${name} 是 program 执行器，必须配 entry（入口文件）`);
    }
    if (type.executor === "agent" && !type.prompt) {
      throw new Error(`types.${name} 是 agent 执行器，必须配 prompt（提示词模板）`);
    }
    types[name] = type;
  }
  if (Object.keys(types).length === 0) throw new Error(`配置里 types 不能为空：${configPath}`);

  const logRaw = (raw.log ?? {}) as Record<string, unknown>;
  const logDir = str(logRaw.dir) ? expandPath(str(logRaw.dir)) : path.join(data, "logs");

  return {
    configPath,
    rootDir,
    name: str(raw.name, "pipeagent"),
    workspace,
    data,
    engine,
    types,
    runtime,
    log: { dir: logDir, keepDays: Math.max(1, num(logRaw.keepDays, 14)) },
    dbPath: path.join(data, "pipeagent.db"),
    logDir,
  };
}

/** 任务类型是否可用（未注册 / enabled=false 都算不可用） */
export function typeOf(cfg: ResolvedConfig, name: string): TypeConfig {
  const t = cfg.types[name];
  if (!t) {
    throw new Error(`任务类型未注册：${name}（已注册：${Object.keys(cfg.types).join(", ")}）`);
  }
  if (!t.enabled) throw new Error(`任务类型已停用：${name}（types.${name}.enabled=false）`);
  return t;
}
