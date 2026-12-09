import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseGatewayConfig, type GatewayConfig } from "./gateway/config.ts";
import { DEFAULT_ROOT_CAUSE, type RootCauseConfig } from "./rootcause.ts";

export type ExecutorKind = "program" | "agent";

export type DedupeScope = "active" | "ever";

export type SourceMode = "full" | "delta";

export type SourceConfig = {
  id: string;
  name: string;
  workspaces: "auto" | number[];
  filter: Record<string, string>;
  mode: SourceMode;
  overlapMinutes: number;
  /** 取数后客户端过滤掉的状态码（默认 ["closed"]；空数组 = 不过滤） */
  skipStatus: string[];
  enabled: boolean;
};

export type ArtifactConfig = {
  /** 必须存在且本次新建/更新的文件（相对 workspace，支持 {{payload 字段}} 模板） */
  require: string[];
  /** 快照范围（目录）；空则由 require 的父目录推导 */
  watch: string[];
};

/**
 * 内置类型的中文名 / 说明 / 入参。
 * 目的是让控制台不出现「analyze、notify-drain」这种机器名；
 * config 里的 `label` / `description` / `payload` 可以逐项覆盖。
 */
const TYPE_DEFAULTS: Record<string, {
  label: string;
  description: string;
  payloadHint: string;
  payloadFields: PayloadField[];
}> = {
  scan: {
    label: "缺陷巡检",
    description: "定时拉取 TAPD 缺陷，按内容指纹产出「缺陷分析」任务",
    payloadHint: "巡检由 cron 触发，不需要入参",
    payloadFields: [],
  },
  analyze: {
    label: "缺陷分析",
    description: "一条缺陷开一个会话，产出原因分析文档；成功后自动提交",
    payloadHint: "只需要 TAPD 缺陷号；同一缺陷内容没变时不会重复分析",
    payloadFields: [{ name: "id", label: "TAPD 缺陷号", required: true, placeholder: "例如 1122334" }],
  },
  commit: {
    label: "提交产物",
    description: "把某条分析任务产出的文档提交到 git（只 commit，不 push）",
    payloadHint: "填分析任务 ID；产物路径从该任务读取",
    payloadFields: [{ name: "analyze_task_id", label: "分析任务 ID", required: true, placeholder: "例如 t_20261204_98bd9b" }],
  },
  "commit-reconcile": {
    label: "提交对账",
    description: "补齐「分析已完成、但没来得及提交」的孤儿任务",
    payloadHint: "不需要入参",
    payloadFields: [],
  },
  report: {
    label: "日报",
    description: "汇总指定时段的任务与花费并推送",
    payloadHint: "选择报表时段",
    payloadFields: [{ name: "slot", label: "时段", placeholder: "yesterday / today / weekly" }],
  },
  remind: {
    label: "定时提醒",
    description: "到点通过通知渠道推送一条提醒",
    payloadHint: "建议用右侧「登记提醒」表单，会先校验通知渠道是否可用",
    payloadFields: [
      { name: "text", label: "提醒内容", required: true },
      { name: "at", label: "提醒时间", required: true, placeholder: "2026-12-05 09:00" },
    ],
  },
  "notify-drain": {
    label: "通知补发",
    description: "扫描完成/失败但还没通知的任务，补发通知",
    payloadHint: "不需要入参",
    payloadFields: [],
  },
  "mirror-sync": {
    label: "代码镜像同步",
    description: "同步只读代码镜像，供分析任务读代码",
    payloadHint: "不需要入参",
    payloadFields: [],
  },
  "gread-check": {
    label: "读代码自检",
    description: "验证 agent 能通过 gread 读到代码",
    payloadHint: "不需要入参",
    payloadFields: [],
  },
};

function parsePayloadFields(raw: unknown, fallback: PayloadField[], typeName: string): PayloadField[] {
  if (!Array.isArray(raw)) return fallback;
  const out: PayloadField[] = [];
  for (const item of raw) {
    const f = (item ?? {}) as Record<string, unknown>;
    const name = str(f.name);
    if (!name) throw new Error(`types.${typeName}.payload.fields 里有一项缺少 name`);
    out.push({
      name,
      label: str(f.label, name),
      required: f.required === true,
      placeholder: str(f.placeholder),
    });
  }
  return out;
}

/** payload 的一个入参：有它就渲染成表单，避免让人手写 JSON */
export type PayloadField = {
  /** payload 里的字段名 */
  name: string;
  /** 界面上的中文名 */
  label: string;
  required?: boolean;
  placeholder?: string;
};

export type TypeConfig = {
  executor: ExecutorKind;
  /** 界面展示名（中文）；可用 config 的 label 覆盖，缺省取内置名 */
  label: string;
  /** 一句话说明这个类型干什么 */
  description: string;
  /** payload 的统一提示（「这个入参是干嘛的」） */
  payloadHint: string;
  /** 结构化入参：非空时控制台渲染成表单；为空时退回 JSON 文本域 */
  payloadFields: PayloadField[];
  /** 并发分组：缺省取 executor（agent / program）；多渠道时按组限流，组名必须在 engine.pools 里有对应额度 */
  group: string;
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
  /** active = 仅未结束任务占键；ever = 已完成的任务也占键（同输入不重复分析） */
  dedupeScope: DedupeScope;
  /** 产物校验（09 方案 N1）；空 = 不校验 */
  artifacts: ArtifactConfig;
  /** 成功后自动产出的下游任务类型（N10：analyze → commit） */
  followUps: string[];
  /** 提交任务：允许提交的目录（相对 workspace） */
  commitPaths: string[];
  /** push 任务：远端与分支（显式配置，不猜当前分支） */
  remote: string;
  branch: string;
  /** @deprecated 用 artifacts.require 代替；true = 工作区任一文件变化即算有产物 */
  requireArtifacts: boolean;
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
  /** 同类型同时只跑一条（如 commit / push） */
  serialTypes: string[];
  /** 分组池：组名 → 并发上限；未写 agent / program 时取缺省（concurrency / 1） */
  pools: Record<string, number>;
  /** 所有池合计并发上限；0 = 不限 */
  maxTotalConcurrency: number;
};

export type RuntimeConfig = {
  kind: "opencode";
  port: number;
  model: string;
  permissions: string;
};

/**
 * 鉴权模式：
 * - `auto`（默认）：浏览器打开控制台时自动下发 HttpOnly cookie，脚本仍用 Bearer token
 * - `none`：完全不校验（仅建议在确定只有本机回环访问时使用）
 */
export type ApiAuthMode = "auto" | "none";

export type ApiConfig = {
  /** 是否启动 HTTP 服务（默认关；开了才有端口监听） */
  enabled: boolean;
  /** 绑定地址：默认只回环；改 0.0.0.0 需自行加防火墙 */
  host: string;
  port: number;
  /** token 文件；空 = <data>/api-token（首次启动自动生成） */
  tokenFile: string;
  /** 鉴权模式；默认 auto */
  auth: ApiAuthMode;
  /** 官方 opencode Web UI 的反代端口：0 = api.port + 1，-1 = 关闭 */
  uiPort: number;
};

export type CronnConfig = {
  /** 本机 cronn 的任务定义（yml），用于 doctor 校验；空 = 不校验 */
  config: string;
  /** cronn 的 API 地址，用于查 job 启停状态；空 = 不查 */
  api: string;
};

export type NotifyEventConfig = { enabled: boolean; types: string[] };

/** 通知里「文档：」怎么点开：api=本机 HTTP 查看器，vscode=vscode:// 协议，both=两个都给，off=纯路径 */
export type DocLinkMode = "api" | "vscode" | "both" | "off";

/** 完成通知附件的格式：pdf 手机可直接预览，md 原样，html 渲染好的网页 */
export type DocFileFormat = "pdf" | "md" | "html";

export type NotifyConfig = {
  enabled: boolean;
  /** 事件 → 是否推送 + 只推送哪些任务类型 */
  events: Record<string, NotifyEventConfig>;
  channels: string[];
  wecom: { keyFile: string; mention: string[] };
  console: { enabled: boolean };
  /** 完成通知里「文档：」那一行的可点击方式 */
  docLink: { mode: DocLinkMode };
  /** 完成通知是否追加「文档」附件（手机端可看；pdf 依赖本机 Edge/Chrome） */
  docFile: { enabled: boolean; format: DocFileFormat; browserPath: string; timeoutMs: number };
  policy: {
    sameBugPerDay: boolean;
    windowHours: number;
    mergeCommitIntoDone: boolean;
    mergeWindowMinutes: number;
  };
};

export type CodeConfig = {
  /** 只读镜像目录（gread 与 mirror-sync 共用） */
  mirrors: string;
  /** 仓清单（JSON：{repos:[{name,branches}]}） */
  repos: string;
};

export type ResolvedConfig = {
  configPath: string;
  /** 本机覆盖文件；空 = 未使用 */
  localPath: string;
  rootDir: string;
  name: string;
  workspace: string;
  data: string;
  engine: EngineConfig;
  types: Record<string, TypeConfig>;
  /** 数据源（TAPD 巡检用） */
  sources: SourceConfig[];
  /** 首跑策略：since = 最近 N 天创建的才分析；all = 全部；none = 只建基线不动 */
  firstRun: { mode: "since" | "all" | "none"; sinceDays: number };
  runtime: RuntimeConfig;
  cronn: CronnConfig;
  api: ApiConfig;
  notify: NotifyConfig;
  /** 通知里「根因」这一句怎么来：本地解析为主，必要时调一次廉价模型压缩 */
  rootCause: RootCauseConfig;
  code: CodeConfig;
  /** IM 网关（gateway 子命令）：只做双向会话，不参与任务调度 */
  gateway: GatewayConfig;
  /** 必须存在的项：`consume` 或 `produce <type>` */
  required: string[];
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
  serialTypes: [],
  pools: {},
  maxTotalConcurrency: 0,
};

function expandPath(p: string): string {
  let s = p.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, key: string) => process.env[key] ?? "");
  if (s === "~") s = os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

/** 相对路径按「配置文件所在目录」解析；~ 与 %VAR% 按绝对路径处理 */
function resolveFrom(base: string, p: string): string {
  if (p.startsWith("~") || /%[A-Za-z_][A-Za-z0-9_]*%/.test(p)) return expandPath(p);
  return path.resolve(base, p);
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 深合并：对象逐键合并，数组/标量直接覆盖（本机覆盖文件用） */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

function readYamlFile(file: string): Record<string, unknown> {
  const parsed = parseYaml(fs.readFileSync(file, "utf8")) ?? {};
  if (!isPlainObject(parsed)) throw new Error(`配置文件顶层必须是对象：${file}`);
  return parsed;
}

/** 本机覆盖文件：显式指定 > PIPEAGENT_LOCAL > 配置同目录的 config.local.yaml */
export function resolveLocalPath(rootDir: string, explicit?: string): string {
  const candidates = [
    explicit,
    process.env.PIPEAGENT_LOCAL,
    path.join(rootDir, "config.local.yaml"),
  ].filter((x): x is string => typeof x === "string" && x.length > 0);
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(abs)) return abs;
  }
  return "";
}

function parseDedupeScope(v: unknown, typeName: string): DedupeScope {  const scope = typeof v === "string" ? v : "active";
  if (scope !== "active" && scope !== "ever") {
    throw new Error(`types.${typeName}.dedupeScope 只能是 active 或 ever，当前是：${scope}`);
  }
  return scope;
}

function parseSources(v: unknown): SourceConfig[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("sources 必须是数组");
  const out: SourceConfig[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const s = (item ?? {}) as Record<string, unknown>;
    const id = str(s.id).trim();
    if (!id) throw new Error("source 缺少 id");
    if (seen.has(id)) throw new Error(`source id 重复：${id}`);
    seen.add(id);

    const mode = str(s.mode, "full");
    if (mode !== "full" && mode !== "delta") throw new Error(`source ${id} 的 mode 只能是 full 或 delta`);

    const wsRaw = s.workspaces;
    let workspaces: "auto" | number[];
    if (wsRaw === "auto") {
      workspaces = "auto";
    } else if (Array.isArray(wsRaw)) {
      workspaces = wsRaw.map((x) => Number(x)).filter((n) => Number.isFinite(n));
      if (workspaces.length === 0) throw new Error(`source ${id} 的 workspaces 为空`);
    } else {
      throw new Error(`source ${id} 的 workspaces 只能是 "auto" 或数字数组`);
    }

    const filterRaw = (s.filter ?? {}) as Record<string, unknown>;
    const filter: Record<string, string> = {};
    for (const [k, val] of Object.entries(filterRaw)) {
      if (typeof val !== "string") throw new Error(`source ${id} 的 filter.${k} 必须是字符串`);
      filter[k] = val;
    }

    out.push({
      id,
      name: str(s.name, id),
      workspaces,
      filter,
      mode,
      overlapMinutes: Math.max(0, num(s.overlapMinutes, 30)),
      skipStatus: parseSkipStatus(s.skipStatus, id),
      enabled: s.enabled !== false,
    });
  }
  return out;
}

function parseSkipStatus(v: unknown, sourceId: string): string[] {
  if (v === undefined) return ["closed"];
  if (!Array.isArray(v)) throw new Error(`source ${sourceId} 的 skipStatus 必须是字符串数组`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`source ${sourceId} 的 skipStatus 里有非法项：${String(item)}`);
    }
    out.push(item.trim().toLowerCase());
  }
  return out;
}

/** engine.pools：组名 → 并发上限（>=1 的整数） */
function parsePools(v: unknown): Record<string, number> {
  if (v === undefined) return {};
  if (!isPlainObject(v)) throw new Error("engine.pools 必须是对象：{ agent: 2, program: 1 }");
  const out: Record<string, number> = {};
  for (const [name, raw] of Object.entries(v)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error(`engine.pools.${name} 必须是 >=1 的数字，当前是：${String(raw)}`);
    }
    out[name] = Math.floor(n);
  }
  return out;
}

function parseArtifacts(v: unknown, typeName: string): ArtifactConfig {
  if (v === undefined) return { require: [], watch: [] };
  if (!isPlainObject(v)) throw new Error(`types.${typeName}.artifacts 必须是对象`);
  const read = (key: "require" | "watch"): string[] => {
    const raw = v[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new Error(`types.${typeName}.artifacts.${key} 必须是字符串数组`);
    return raw.map((item) => {
      if (typeof item !== "string" || !item.trim()) {
        throw new Error(`types.${typeName}.artifacts.${key} 里有非法项：${String(item)}`);
      }
      return item.trim();
    });
  };
  const out = { require: read("require"), watch: read("watch") };
  if (out.require.length === 0 && out.watch.length === 0) {
    throw new Error(`types.${typeName}.artifacts 是空的：require 与 watch 至少写一个`);
  }
  return out;
}

const NOTIFY_EVENT_DEFAULTS: Record<string, NotifyEventConfig> = {
  done: { enabled: true, types: ["analyze"] },
  failedFirst: { enabled: true, types: ["analyze"] },
  failedFinal: { enabled: true, types: ["*"] },
  report: { enabled: true, types: ["report"] },
  remind: { enabled: true, types: ["remind"] },
  committed: { enabled: false, types: ["commit"] },
};

function parseNotify(raw: unknown): NotifyConfig {
  const r = isPlainObject(raw) ? raw : {};
  const rawEvents = isPlainObject(r.events) ? r.events : {};
  const events: Record<string, NotifyEventConfig> = {};
  // 默认表先铺底，再并入配置里出现的其他事件。
  // 只遍历默认表会把「配置写了、表里没有」的事件静默丢掉（remind 就这样丢过一次：
  // 任务照常跑完，通知判定「未启用」，只在 notifications 落一行 skipped）。
  const keys = [...new Set([...Object.keys(NOTIFY_EVENT_DEFAULTS), ...Object.keys(rawEvents)])];
  for (const key of keys) {
    const def = NOTIFY_EVENT_DEFAULTS[key];
    const v = rawEvents[key];
    if (v === undefined) {
      if (!def) continue;
      events[key] = { enabled: def.enabled, types: [...def.types] };
      continue;
    }
    if (!isPlainObject(v)) throw new Error(`notify.events.${key} 必须是对象`);
    // 未知事件没写 types 时按事件名推断，保证「配置了就能收到」
    let types = def ? [...def.types] : [key];
    if (v.types !== undefined) {
      if (!Array.isArray(v.types)) throw new Error(`notify.events.${key}.types 必须是字符串数组`);
      types = v.types.map((x) => String(x));
    }
    events[key] = { enabled: v.enabled !== false, types };
  }
  const wecom = isPlainObject(r.wecom) ? r.wecom : {};
  const consoleRaw = isPlainObject(r.console) ? r.console : {};
  const policyRaw = isPlainObject(r.policy) ? r.policy : {};
  const docLinkRaw = isPlainObject(r.docLink) ? r.docLink : {};
  const docLinkMode = str(docLinkRaw.mode, "api");
  const docLinkModes: DocLinkMode[] = ["api", "vscode", "both", "off"];
  const docFileRaw = isPlainObject(r.docFile) ? r.docFile : {};
  return {
    enabled: r.enabled !== false,
    events,
    channels: Array.isArray(r.channels) ? r.channels.map(String) : ["wecom"],
    wecom: {
      keyFile: str(wecom.keyFile, "%LOCALAPPDATA%/tapd-bug-bot/notify.json"),
      mention: Array.isArray(wecom.mention) ? wecom.mention.map(String) : [],
    },
    console: { enabled: consoleRaw.enabled === true },
    docLink: { mode: (docLinkModes.includes(docLinkMode as DocLinkMode) ? docLinkMode : "api") as DocLinkMode },
    docFile: {
      // 默认关闭：群里只发文字通知，需要附件时显式 enabled: true
      enabled: docFileRaw.enabled === true,
      format: (["pdf", "md", "html"].includes(str(docFileRaw.format, "pdf").toLowerCase())
        ? str(docFileRaw.format, "pdf").toLowerCase()
        : "pdf") as DocFileFormat,
      browserPath: str(docFileRaw.browserPath),
      timeoutMs: Math.max(3000, Math.floor(num(docFileRaw.timeoutMs, 25_000))),
    },
    policy: {
      sameBugPerDay: policyRaw.sameBugPerDay !== false,
      windowHours: Math.max(1, num(policyRaw.windowHours, 48)),
      mergeCommitIntoDone: policyRaw.mergeCommitIntoDone !== false,
      mergeWindowMinutes: Math.max(1, num(policyRaw.mergeWindowMinutes, 15)),
    },
  };
}

/**
 * 根因压缩配置：`rootCause.summarize.*`，也兼容直接写在 `rootCause.*` 下。
 * 默认开（enabled=true），但只有「解析出来超过 maxChars」才会真的发请求。
 */
function parseRootCause(raw: unknown): RootCauseConfig {
  const r = isPlainObject(raw) ? raw : {};
  const s = isPlainObject(r.summarize) ? r.summarize : r;
  return {
    enabled: s.enabled !== false,
    endpoint: str(s.endpoint, DEFAULT_ROOT_CAUSE.endpoint),
    model: str(s.model, DEFAULT_ROOT_CAUSE.model),
    keyEnv: str(s.keyEnv, DEFAULT_ROOT_CAUSE.keyEnv),
    keyFile: str(s.keyFile, "%LOCALAPPDATA%/tapd-bug-bot/llm.json"),
    maxChars: Math.max(20, Math.floor(num(s.maxChars, DEFAULT_ROOT_CAUSE.maxChars))),
    timeoutMs: Math.max(1000, Math.floor(num(s.timeoutMs, DEFAULT_ROOT_CAUSE.timeoutMs))),
  };
}

function parseFirstRun(v: unknown): { mode: "since" | "all" | "none"; sinceDays: number } {  const raw = (v ?? {}) as Record<string, unknown>;
  const mode = str(raw.mode, "since");
  if (mode !== "since" && mode !== "all" && mode !== "none") {
    throw new Error(`firstRun.mode 只能是 since / all / none，当前是：${mode}`);
  }
  return { mode, sinceDays: Math.max(1, num(raw.sinceDays, 7)) };
}

export function loadConfig(explicitPath?: string, explicitLocal?: string): ResolvedConfig {  const configPath = findConfigPath(explicitPath);
  const rootDir = path.dirname(configPath);
  const localPath = resolveLocalPath(rootDir, explicitLocal);
  const baseRaw = readYamlFile(configPath);
  const raw = (localPath ? deepMerge(baseRaw, readYamlFile(localPath)) : baseRaw) as Record<string, unknown>;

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
    serialTypes: Array.isArray(engineRaw.serialTypes)
      ? engineRaw.serialTypes.map((x) => String(x)).filter(Boolean)
      : [],
    pools: parsePools(engineRaw.pools),
    maxTotalConcurrency: Math.max(0, Math.floor(num(engineRaw.maxTotalConcurrency, 0))),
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
    const payloadRaw = (t.payload ?? {}) as Record<string, unknown>;
    const executor = str(t.executor);
    if (executor !== "program" && executor !== "agent") {
      throw new Error(`types.${name}.executor 只能是 program 或 agent，当前是：${executor || "空"}`);
    }
    const type: TypeConfig = {
      executor,
      label: str(t.label, TYPE_DEFAULTS[name]?.label ?? name),
      description: str(t.description, TYPE_DEFAULTS[name]?.description ?? ""),
      payloadHint: str(payloadRaw.hint, TYPE_DEFAULTS[name]?.payloadHint ?? ""),
      payloadFields: parsePayloadFields(
        payloadRaw.fields,
        TYPE_DEFAULTS[name]?.payloadFields ?? [],
        name,
      ),
      group: str(t.group),
      entry: str(t.entry),
      prompt: str(t.prompt),
      model: str(t.model),
      timeoutSeconds: Math.max(1, num(t.timeoutSeconds, 900)),
      maxAttempts: Math.max(1, num(t.maxAttempts, engine.maxAttempts)),
      dedupe: str(t.dedupe),
      dedupeScope: parseDedupeScope(t.dedupeScope, name),
      artifacts: parseArtifacts(t.artifacts, name),
      followUps: Array.isArray(t.followUps) ? t.followUps.map((x) => String(x)).filter(Boolean) : [],
      commitPaths: Array.isArray(t.commitPaths) ? t.commitPaths.map((x) => String(x)).filter(Boolean) : [],
      remote: str(t.remote),
      branch: str(t.branch),
      requireArtifacts: t.requireArtifacts === true,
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

  for (const [name, t] of Object.entries(types)) {
    for (const child of t.followUps) {
      if (!types[child]) throw new Error(`types.${name}.followUps 指向未注册类型：${child}`);
    }
  }
  // 分组自检：自定义 group 必须有对应额度，否则任务永远认领不到（比静默饿死好）
  const knownPools = new Set<string>([...Object.keys(engine.pools), "agent", "program"]);
  for (const [name, t] of Object.entries(types)) {
    const g = t.group || t.executor;
    if (!knownPools.has(g)) {
      throw new Error(
        `types.${name}.group=${g} 没有对应的 engine.pools.${g}：新增渠道分组时，组名和额度要成对配置`,
      );
    }
  }
  for (const s of engine.serialTypes) {
    if (!types[s]) throw new Error(`engine.serialTypes 指向未注册类型：${s}`);
  }

  const sources = parseSources(raw.sources);
  const firstRun = parseFirstRun(raw.firstRun);

  const logRaw = (raw.log ?? {}) as Record<string, unknown>;
  const logDir = str(logRaw.dir) ? expandPath(str(logRaw.dir)) : path.join(data, "logs");

  const cronnRaw = (raw.cronn ?? {}) as Record<string, unknown>;
  const cronnConfigRaw = str(cronnRaw.config);
  const cronn: CronnConfig = {
    config: cronnConfigRaw ? resolveFrom(rootDir, cronnConfigRaw) : "",
    api: str(cronnRaw.api),
  };

  const notify = parseNotify(raw.notify);
  notify.wecom.keyFile = expandPath(notify.wecom.keyFile);
  const rootCause = parseRootCause(raw.rootCause);
  if (rootCause.keyFile) rootCause.keyFile = expandPath(rootCause.keyFile);

  const apiRaw = (raw.api ?? {}) as Record<string, unknown>;
  const api: ApiConfig = {
    enabled: apiRaw.enabled === true,
    host: str(apiRaw.host, "127.0.0.1"),
    port: Math.max(1, Math.floor(num(apiRaw.port, 8787))),
    tokenFile: str(apiRaw.tokenFile) ? expandPath(str(apiRaw.tokenFile)) : "",
    auth: str(apiRaw.auth, "auto") === "none" ? "none" : "auto",
    uiPort: Math.floor(num(apiRaw.uiPort, 0)),
  };

  const codeRaw = (raw.code ?? {}) as Record<string, unknown>;
  const code: CodeConfig = {
    mirrors: str(codeRaw.mirrors) ? resolveFrom(rootDir, str(codeRaw.mirrors)) : path.join(data, "mirrors"),
    repos: str(codeRaw.repos) ? resolveFrom(rootDir, str(codeRaw.repos)) : path.join(rootDir, "repos.json"),
  };

  const requiredRaw = Array.isArray(raw.required) ? (raw.required as unknown[]) : [];
  const required = requiredRaw.map((v) => String(v ?? "").trim()).filter(Boolean);
  for (const item of required) {
    if (item !== "consume" && !/^produce\s+\S+$/.test(item)) {
      throw new Error(`required 只支持 "consume" 或 "produce <type>"，当前是：${item}`);
    }
  }

  return {
    configPath,
    localPath,
    rootDir,
    name: str(raw.name, "pipeagent"),
    workspace,
    data,
    engine,
    types,
    sources,
    firstRun,
    runtime,
    cronn,
    api,
    notify,
    rootCause,
    code,
    gateway: parseGatewayConfig(raw.gateway, { rootDir, workspace, data }),
    required,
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

/** 任务类型所属并发组：显式 group 优先，否则按执行器（agent / program） */
export function groupOfType(cfg: ResolvedConfig, name: string): string {
  const t = cfg.types[name];
  if (!t) return "";
  return t.group || t.executor;
}

/**
 * 生效的池额度：显式 engine.pools 优先；agent / program 未写时取缺省。
 * agent 缺省 = engine.concurrency（兼容旧配置），program 缺省 = 1。
 */
export function resolvePools(cfg: ResolvedConfig): Record<string, number> {
  const out: Record<string, number> = { ...cfg.engine.pools };
  if (out.agent === undefined) out.agent = Math.max(1, cfg.engine.concurrency);
  if (out.program === undefined) out.program = 1;
  return out;
}

/** 某组下可被消费的类型（受 --type 过滤）；空数组表示「没有要跑的类型」 */
export function typesOfGroup(cfg: ResolvedConfig, group: string, only?: string[]): string[] {
  return Object.entries(cfg.types)
    .filter(([name, t]) => t.enabled && (t.group || t.executor) === group
      && (only === undefined || only.includes(name)))
    .map(([name]) => name);
}
