import os from "node:os";
import path from "node:path";

export type DmPolicy = "open" | "allowlist";
export type GroupPolicy = "mention" | "open" | "off";

export type WecomPlatformConfig = {
  enabled: boolean;
  botId: string;
  secret: string;
  /** 私有部署才需要改；空 = SDK 内置地址 */
  wsUrl: string;
  dmPolicy: DmPolicy;
  groupPolicy: GroupPolicy;
  /** 仅 dmPolicy=allowlist 时生效 */
  allowFrom: string[];
  /** 每会话每分钟条数（企微侧约 30/分钟） */
  rateLimitPerMinute: number;
};

export type GatewayOpenCodeConfig = {
  /** 空 = 用 runtime.model */
  model: string;
  /** 同 serve 内的专用权限 agent；启动时校验存在 */
  agent: string;
  timeoutSeconds: number;
  progressIntervalSeconds: number;
  progressWindowMinutes: number;
  longTaskNoticeMinutes: number;
};

export type GatewayConfig = {
  enabled: boolean;
  defaultDir: string;
  /** defaultDir 是否来自配置；false = 落到 workspace，启动日志要明示 */
  defaultDirExplicit: boolean;
  handler: string;
  /** 锁文件目录（<data>）；具体文件名按平台生成 */
  lockDir: string;
  opencode: GatewayOpenCodeConfig;
  platforms: {
    wecom: WecomPlatformConfig;
  };
};

export type GatewayConfigContext = {
  rootDir: string;
  workspace: string;
  data: string;
};

const DEFAULTS = {
  enabled: true,
  handler: "echo",
  dmPolicy: "open" as DmPolicy,
  groupPolicy: "mention" as GroupPolicy,
  rateLimitPerMinute: 30,
  opencodeAgent: "gateway",
  opencodeTimeoutSeconds: 1800,
  progressIntervalSeconds: 15,
  progressWindowMinutes: 5,
  longTaskNoticeMinutes: 10,
};

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 与 config.ts 的 expandPath 同义，但相对路径按配置文件目录解析（这里不依赖 src/config.ts，避免循环引用） */
function expand(p: string, base: string): string {
  let s = p.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, key: string) => process.env[key] ?? "");
  if (s === "~") s = os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) s = path.join(os.homedir(), s.slice(2));
  return path.resolve(base, s);
}

function parseDmPolicy(v: unknown): DmPolicy {
  const s = str(v, DEFAULTS.dmPolicy);
  if (s !== "open" && s !== "allowlist") throw new Error(`gateway.platforms.wecom.dmPolicy 只能是 open / allowlist，当前是：${s}`);
  return s;
}

function parseGroupPolicy(v: unknown): GroupPolicy {
  const s = str(v, DEFAULTS.groupPolicy);
  if (s !== "mention" && s !== "open" && s !== "off") {
    throw new Error(`gateway.platforms.wecom.groupPolicy 只能是 mention / open / off，当前是：${s}`);
  }
  return s;
}

/**
 * 解析 gateway 段。只有 defaultDir / botId / secret 有意义，其余全部有默认值。
 * 凭证优先级：env > config.local.yaml（loadConfig 已合并）> config.yaml。
 */
export function parseGatewayConfig(raw: unknown, ctx: GatewayConfigContext): GatewayConfig {
  const root = isPlainObject(raw) ? raw : {};
  const envBotId = (process.env.WECOM_BOT_ID ?? "").trim();
  const envSecret = (process.env.WECOM_SECRET ?? "").trim();

  const dirRaw = str(root.defaultDir).trim();
  const defaultDir = dirRaw ? expand(dirRaw, ctx.rootDir) : ctx.workspace;

  const platformsRaw = isPlainObject(root.platforms) ? root.platforms : {};
  const wecomRaw = isPlainObject(platformsRaw.wecom) ? platformsRaw.wecom : {};
  const opencodeRaw = isPlainObject(root.opencode) ? root.opencode : {};

  const limit = Math.max(2, Math.floor(num(wecomRaw.rateLimitPerMinute, DEFAULTS.rateLimitPerMinute)));
  const positiveInt = (v: unknown, fallback: number): number => Math.max(1, Math.floor(num(v, fallback)));

  return {
    enabled: root.enabled !== false,
    defaultDir,
    defaultDirExplicit: dirRaw.length > 0,
    handler: str(root.handler, DEFAULTS.handler).trim() || DEFAULTS.handler,
    lockDir: ctx.data,
    opencode: {
      model: str(opencodeRaw.model).trim(),
      agent: str(opencodeRaw.agent, DEFAULTS.opencodeAgent).trim() || DEFAULTS.opencodeAgent,
      timeoutSeconds: positiveInt(opencodeRaw.timeoutSeconds, DEFAULTS.opencodeTimeoutSeconds),
      progressIntervalSeconds: positiveInt(opencodeRaw.progressIntervalSeconds, DEFAULTS.progressIntervalSeconds),
      progressWindowMinutes: positiveInt(opencodeRaw.progressWindowMinutes, DEFAULTS.progressWindowMinutes),
      longTaskNoticeMinutes: positiveInt(opencodeRaw.longTaskNoticeMinutes, DEFAULTS.longTaskNoticeMinutes),
    },
    platforms: {
      wecom: {
        enabled: wecomRaw.enabled !== false,
        botId: envBotId || str(wecomRaw.botId).trim(),
        secret: envSecret || str(wecomRaw.secret).trim(),
        wsUrl: str(wecomRaw.wsUrl).trim(),
        dmPolicy: parseDmPolicy(wecomRaw.dmPolicy),
        groupPolicy: parseGroupPolicy(wecomRaw.groupPolicy),
        allowFrom: Array.isArray(wecomRaw.allowFrom) ? wecomRaw.allowFrom.map((x) => String(x).trim()).filter(Boolean) : [],
        rateLimitPerMinute: limit,
      },
    },
  };
}

/** 无配置时的默认值（测试与 `gateway fake` 常用） */
export function defaultGatewayConfig(opts: { workspace: string; data: string; rootDir?: string }): GatewayConfig {
  return parseGatewayConfig(undefined, { rootDir: opts.rootDir ?? opts.workspace, workspace: opts.workspace, data: opts.data });
}

/** 平台自身需要的凭证缺了什么（fake 不需要） */
export function missingCredentials(gw: GatewayConfig, kind: string): string[] {
  if (kind !== "wecom") return [];
  const missing: string[] = [];
  if (!gw.platforms.wecom.botId) missing.push("WECOM_BOT_ID");
  if (!gw.platforms.wecom.secret) missing.push("WECOM_SECRET");
  return missing;
}

/** 只留尾部 4 位；太短直接打码 */
export function maskSecret(s: string): string {
  if (!s) return "（未配置）";
  if (s.length <= 8) return "***";
  return `***${s.slice(-4)}`;
}

export function tailOf(s: string, n = 4): string {
  if (!s) return "（空）";
  return s.length <= n ? s : s.slice(-n);
}

/** 选平台：显式指定优先；否则取配置里 enabled 的第一个（当前只有 wecom） */
export function resolvePlatformKind(gw: GatewayConfig, requested?: string): string {
  if (requested) {
    if (requested === "wecom" && !gw.platforms.wecom.enabled) {
      throw new Error("platforms.wecom.enabled=false，不能用 wecom 启动");
    }
    return requested;
  }
  if (gw.platforms.wecom.enabled) return "wecom";
  throw new Error("没有启用的平台：请设置 gateway.platforms.wecom.enabled=true，或执行 gateway fake");
}
