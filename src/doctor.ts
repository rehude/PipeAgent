import fs from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "./config.ts";

export type CheckLevel = "ok" | "warn" | "fail";

export type Check = {
  level: CheckLevel;
  title: string;
  detail: string;
  hint?: string;
};

export type ConsumerInfo = { pid: number; at: string; pollSeconds: number };

export type ServeInfo = { pid: number; at: string; host: string; port: number };

export type DoctorInput = {
  cfg: ResolvedConfig;
  consumer: ConsumerInfo | null;
  consumerAlive: boolean;
  cronnText: string | null;
  cronnJobs: Array<{ command: string; enabled?: boolean }> | null;
  fileExists: (abs: string) => boolean;
  /** API 服务心跳（api.enabled=false 时不要求） */
  serve?: ServeInfo | null;
  serveAlive?: boolean;
  now?: Date;
};

export function consumerInfoPath(cfg: ResolvedConfig): string {
  return path.join(cfg.data, "consumer.json");
}

export function readConsumerInfo(cfg: ResolvedConfig): ConsumerInfo | null {
  try {
    const j = JSON.parse(fs.readFileSync(consumerInfoPath(cfg), "utf8")) as Partial<ConsumerInfo>;
    if (j.pid && j.at) {
      return { pid: Number(j.pid), at: String(j.at), pollSeconds: Math.max(1, Number(j.pollSeconds ?? 5)) };
    }
  } catch { /* 没在跑 */ }
  return null;
}

/** 心跳是否足够新（默认 max(3×poll, 60s)） */
export function isConsumerFresh(info: ConsumerInfo, now = new Date()): boolean {
  const ageMs = now.getTime() - parseTime(info.at);
  const maxAgeMs = Math.max(info.pollSeconds * 3, 60) * 1000;
  return ageMs <= maxAgeMs;
}

export function serveInfoPath(cfg: ResolvedConfig): string {
  return path.join(cfg.data, "serve.json");
}

export function readServeInfo(cfg: ResolvedConfig): ServeInfo | null {
  try {
    const j = JSON.parse(fs.readFileSync(serveInfoPath(cfg), "utf8")) as Partial<ServeInfo>;
    if (j.pid && j.at && j.port) {
      return {
        pid: Number(j.pid),
        at: String(j.at),
        host: String(j.host ?? "127.0.0.1"),
        port: Number(j.port),
      };
    }
  } catch { /* 没在跑 */ }
  return null;
}

/** serve 每 15 秒写一次心跳，超过 60 秒算不新鲜 */
export function isServeFresh(info: ServeInfo, now = new Date()): boolean {
  return now.getTime() - parseTime(info.at) <= 60_000;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程存在但没权限
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseTime(text: string): number {
  const t = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(t) ? t : 0;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function produceRe(typeName: string): RegExp {
  return new RegExp(`produce\\s+${escapeRe(typeName)}(?![\\w.-])`);
}

/**
 * 纯函数：把「应该是什么样」与「采集到的事实」比对，产出检查项。
 * 不做 IO，方便测试。
 */
export function doctorChecks(input: DoctorInput): Check[] {
  const { cfg, consumer, consumerAlive, cronnText, cronnJobs } = input;
  const now = (input.now ?? new Date()).getTime();
  const checks: Check[] = [];

  checks.push({
    level: "ok",
    title: "配置",
    detail: `${cfg.configPath}${cfg.localPath ? ` + 本机覆盖 ${cfg.localPath}` : "（无本机覆盖）"}`,
  });

  checks.push({
    level: "ok",
    title: "目录",
    detail: `workspace=${cfg.workspace}  data=${cfg.data}`,
  });

  // ---- 类型与入口文件：缺失只告警（这台机器可能用不到该类型）----
  const missingFiles: string[] = [];
  for (const [name, t] of Object.entries(cfg.types)) {
    if (!t.enabled) continue;
    const target = t.executor === "program" ? t.entry : t.prompt;
    if (!target) continue;
    const abs = path.isAbsolute(target) ? target : path.resolve(cfg.rootDir, target);
    if (!input.fileExists(abs)) missingFiles.push(`${name} → ${target}`);
  }
  checks.push(missingFiles.length === 0
    ? { level: "ok", title: "类型入口", detail: `${Object.keys(cfg.types).length} 个类型，入口文件都在` }
    : {
        level: "warn",
        title: "类型入口",
        detail: `以下入口文件不存在：${missingFiles.join("；")}`,
        hint: "如果这台机器不跑这些类型可以忽略；要跑就先补文件",
      });

  // ---- 废弃写法 ----
  const legacy = Object.entries(cfg.types)
    .filter(([, t]) => t.requireArtifacts)
    .map(([name]) => name);
  if (legacy.length > 0) {
    checks.push({
      level: "warn",
      title: "产物校验写法",
      detail: `以下类型仍用 requireArtifacts=true：${legacy.join(", ")}`,
      hint: "改用 artifacts.require / artifacts.watch（工作区任一变化不再算产物）",
    });
  }

  // ---- 通知 ----
  if (!cfg.notify.enabled) {
    checks.push({ level: "ok", title: "通知", detail: "已关闭（notify.enabled=false）" });
  } else if (cfg.notify.channels.includes("wecom")) {
    const keyFile = cfg.notify.wecom.keyFile;
    let ok = false;
    let detail = keyFile;
    try {
      const j = JSON.parse(fs.readFileSync(keyFile, "utf8")) as { wecom?: string };
      ok = typeof j.wecom === "string" && j.wecom.trim().length > 0;
      if (!ok) detail = `${keyFile} 里没有 wecom 字段`;
    } catch (e) {
      detail = `读不到 ${keyFile}：${e instanceof Error ? e.message : String(e)}`;
    }
    checks.push(ok
      ? { level: "ok", title: "通知", detail: `渠道 ${cfg.notify.channels.join(",")}，密钥 ${keyFile}` }
      : {
          level: "warn",
          title: "通知",
          detail,
          hint: "写 {\"wecom\":\"https://qyapi.weixin.qq.com/...\"} 到该文件；或先用 channels: [console] 验证",
        });
  } else {
    checks.push({ level: "ok", title: "通知", detail: `渠道 ${cfg.notify.channels.join(",")}` });
  }

  // ---- 通知事件 ----
  // 解析层白名单一旦漏键，事件会静默消失（remind 踩过），所以把实际识别到的事件列出来。
  const evtNames = Object.keys(cfg.notify.events);
  checks.push({
    level: "ok",
    title: "通知事件",
    detail: `已识别 ${evtNames.length} 个：${evtNames.join(",") || "无"}`
      + (cfg.notify.enabled ? "" : "；通知总开关关闭"),
  });

  // 注册了 types.remind，但 notify 层发不出去 → 到点只会落一行 skipped，提前告警
  if (cfg.types.remind) {
    const evt = cfg.notify.events.remind;
    const deliverable = cfg.notify.enabled
      && evt?.enabled === true
      && (evt.types.includes("*") || evt.types.includes("remind"))
      && cfg.notify.channels.length > 0;
    if (!deliverable) {
      checks.push({
        level: "warn",
        title: "提醒可达性",
        detail: "注册了 types.remind，但 notify 层发不出去，到点只会记 skipped",
        hint: "检查 notify.enabled / notify.events.remind（enabled 与 types）/ notify.channels 三处",
      });
    }
  }

  // ---- 必须项 ----
  if (cfg.required.length === 0) {
    checks.push({
      level: "warn",
      title: "必选项",
      detail: "未配置 required，未校验「必须存在的定时/消费」",
      hint: "在 config.yaml 里加 required: [consume, \"produce scan\"]",
    });
  }

  for (const item of cfg.required) {
    if (item === "consume") {
      if (!consumer) {
        checks.push({
          level: "fail",
          title: "必选 consume",
          detail: "没有找到消费者心跳文件（consumer.json）",
          hint: "启动：pipeagent consume（或由 cronn 以 @reboot 拉起）",
        });
        continue;
      }
      const ageMs = now - parseTime(consumer.at);
      const maxAgeMs = Math.max(consumer.pollSeconds * 3, 60) * 1000;
      if (!consumerAlive) {
        checks.push({
          level: "fail",
          title: "必选 consume",
          detail: `心跳文件里的进程 ${consumer.pid} 已不存在（最后心跳 ${consumer.at}）`,
          hint: "消费者挂了：重新启动 pipeagent consume",
        });
      } else if (ageMs > maxAgeMs) {
        checks.push({
          level: "fail",
          title: "必选 consume",
          detail: `进程 ${consumer.pid} 在，但心跳已 ${Math.round(ageMs / 1000)}s 没更新（阈值 ${Math.round(maxAgeMs / 1000)}s）`,
          hint: "消费者可能卡住：pipeagent list 看队列，必要时重启",
        });
      } else {
        checks.push({
          level: "ok",
          title: "必选 consume",
          detail: `运行中 pid=${consumer.pid}，心跳 ${consumer.at}`,
        });
      }
      continue;
    }

    const typeName = item.replace(/^produce\s+/, "").trim();
    const type = cfg.types[typeName];
    if (!type || !type.enabled) {
      checks.push({
        level: "fail",
        title: `必选 ${item}`,
        detail: type ? `类型 ${typeName} 已停用（enabled=false）` : `类型 ${typeName} 未在 types 里注册`,
        hint: "检查 required 与 types 的名字是否一致",
      });
      continue;
    }

    if (!cfg.cronn.config) {
      checks.push({
        level: "fail",
        title: `必选 ${item}`,
        detail: "未配置 cronn.config，无法确认这条定时是否存在",
        hint: "在 config.yaml 里配 cronn.config: ../cronn/crontab.yml",
      });
      continue;
    }

    if (cronnText === null) {
      checks.push({
        level: "fail",
        title: `必选 ${item}`,
        detail: `读不到 cronn 配置：${cfg.cronn.config}`,
        hint: "检查路径，或去掉 required 里这一项",
      });
      continue;
    }

    const re = produceRe(typeName);
    if (!re.test(cronnText.replace(/\s+/g, " "))) {
      checks.push({
        level: "fail",
        title: `必选 ${item}`,
        detail: `cronn 配置里没有 \`produce ${typeName}\` 的定时任务：${cfg.cronn.config}`,
        hint: `在 crontab.yml 里加一条：command: 'pipeagent produce ${typeName}'`,
      });
      continue;
    }

    if (cronnJobs === null) {
      checks.push({
        level: "warn",
        title: `必选 ${item}`,
        detail: "cronn 配置里有这条任务，但 API 不可达，无法确认是否启用",
        hint: "cronn 没启动时这是正常的；启动后再跑一次 doctor",
      });
      continue;
    }

    const matched = cronnJobs.filter((j) => re.test(j.command.replace(/\s+/g, " ")));
    if (matched.length === 0) {
      checks.push({
        level: "warn",
        title: `必选 ${item}`,
        detail: "cronn 配置里有，但 cronn 运行时没加载到（可能刚改还没热加载）",
        hint: "等 10 秒再跑一次",
      });
      continue;
    }
    const enabled = matched.some((j) => j.enabled !== false);
    checks.push(enabled
      ? { level: "ok", title: `必选 ${item}`, detail: `cronn 中已加载并启用（${matched.length} 条匹配）` }
      : {
          level: "fail",
          title: `必选 ${item}`,
          detail: "cronn 中这条任务是停用状态",
          hint: '启用：cronn-admin.ps1 toggle "<任务名>"',
        });
  }

  // ---- API 服务（启用了才检查）----
  if (cfg.api.enabled) {
    const serve = input.serve ?? null;
    const alive = input.serveAlive ?? false;
    if (!serve) {
      checks.push({
        level: "fail",
        title: "API 服务",
        detail: "api.enabled=true，但没有找到 serve.json 心跳",
        hint: "启动：pipeagent serve（或让 cronn 的 ensure-serve 拉起）",
      });
    } else if (!alive) {
      checks.push({
        level: "fail",
        title: "API 服务",
        detail: `心跳文件里的进程 ${serve.pid} 已不存在（最后心跳 ${serve.at}）`,
        hint: "serve 挂了：pipeagent ensure-serve",
      });
    } else if (!isServeFresh(serve, new Date(now))) {
      checks.push({
        level: "fail",
        title: "API 服务",
        detail: `进程 ${serve.pid} 在，但心跳已 ${Math.round((now - parseTime(serve.at)) / 1000)}s 没更新`,
        hint: "serve 可能卡住：重启该进程",
      });
    } else {
      checks.push({
        level: "ok",
        title: "API 服务",
        detail: `运行中 http://${serve.host}:${serve.port}（pid=${serve.pid}）`,
      });
    }
  } else {
    checks.push({ level: "ok", title: "API 服务", detail: "未启用（api.enabled=false）" });
  }

  return checks;
}

export type DoctorOptions = { cronnApiTimeoutMs?: number };

/** 采集事实 + 断言；不启动/不修改任何东西 */
export async function runDoctor(cfg: ResolvedConfig, opts: DoctorOptions = {}): Promise<Check[]> {
  const consumer = readConsumerInfo(cfg);
  const serve = readServeInfo(cfg);

  let cronnText: string | null = null;
  if (cfg.cronn.config) {
    try { cronnText = fs.readFileSync(cfg.cronn.config, "utf8"); } catch { cronnText = null; }
  }

  let cronnJobs: Array<{ command: string; enabled?: boolean }> | null = null;
  if (cfg.cronn.api) {
    try {
      const res = await fetch(`${cfg.cronn.api.replace(/\/+$/, "")}/api/v1/status`, {
        signal: AbortSignal.timeout(opts.cronnApiTimeoutMs ?? 3000),
      });
      if (res.ok) {
        const body = (await res.json()) as { jobs?: Array<{ command?: string; enabled?: boolean }> };
        cronnJobs = (body.jobs ?? [])
          .filter((j) => typeof j.command === "string")
          .map((j) => ({ command: String(j.command), enabled: j.enabled }));
      }
    } catch { /* API 不可达 */ }
  }

  return doctorChecks({
    cfg,
    consumer,
    consumerAlive: consumer ? isPidAlive(consumer.pid) : false,
    serve,
    serveAlive: serve ? isPidAlive(serve.pid) : false,
    cronnText,
    cronnJobs,
    fileExists: (abs) => { try { return fs.existsSync(abs); } catch { return false; } },
  });
}
