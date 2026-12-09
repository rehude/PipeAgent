import type { ResolvedConfig, SourceConfig, NotifyConfig, TypeConfig } from "./config.ts";
import type { RootCauseConfig } from "./rootcause.ts";
import type { Logger } from "./log.ts";
import type { Store, TaskRow } from "./store.ts";
import type { OpenCodeRuntime } from "./runtime/opencode.ts";

export type TokenUsage = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export function zeroTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

/** 一次执行的花费与用量（失败也要带回来） */
export type ExecMetrics = {
  cost: number;
  tokens: TokenUsage;
  model: string;
};

export type ExecOutcome = {
  result: string;
  artifacts: string[];
  sessionId: string;
  cost: number;
  tokens: TokenUsage;
  model: string;
  rateLimited: boolean;
  retryable: boolean;
};

export type ExecContext = {
  task: TaskRow;
  cfg: ResolvedConfig;
  log: Logger;
  store: Store;
  runtime: () => Promise<OpenCodeRuntime>;
};

export type Executor = (ctx: ExecContext) => Promise<ExecOutcome>;

export function emptyOutcome(): ExecOutcome {
  return {
    result: "", artifacts: [], sessionId: "", cost: 0,
    tokens: zeroTokens(), model: "", rateLimited: false, retryable: true,
  };
}

/** 判断一段文本是否像 provider 限流（429），这类失败不计 attempts */
export function looksRateLimited(text: string): boolean {
  return /\b429\b|rate.?limit|too many requests/i.test(text);
}

export function clip(text: string, max = 2000): string {
  const s = (text ?? "").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export type ProgramResult =
  | string
  | {
      result?: string;
      artifacts?: string[];
      retryable?: boolean;
      rateLimited?: boolean;
    }
  | void;

export type ProgramFn = (ctx: {
  task: TaskRow;
  /** 当前任务类型配置（commitPaths / remote / branch 等在 jobs 里用） */
  typeConfig: TypeConfig;
  payload: Record<string, unknown>;
  title: string;
  workspace: string;
  data: string;
  code: { mirrors: string; repos: string };
  sources: SourceConfig[];
  firstRun: { mode: "since" | "all" | "none"; sinceDays: number };
  notify: NotifyConfig;
  /** 通知里「根因」怎么取（解析 + 必要时压缩） */
  rootCause: RootCauseConfig;
  /** 本机 API（文档查看器链接按它拼 host:port） */
  api: { enabled: boolean; host: string; port: number };
  meta: { get: (key: string) => string; set: (key: string, value: string) => void };
  produce: (input: {
    type: string;
    payload?: Record<string, unknown>;
    title?: string;
    dedupe?: string;
    runAt?: string;
    priority?: number;
    /** 覆盖 parent_id（默认是当前任务） */
    parentId?: string;
  }) => { id: string; deduped: boolean };
  log: (msg: string) => void;
}) => Promise<ProgramResult> | ProgramResult;
