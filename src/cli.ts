import { loadConfig, typeOf, type ResolvedConfig, type TypeConfig } from "./config.ts";
import { Logger } from "./log.ts";
import { Store, type TaskRow } from "./store.ts";
import { renderDedupe } from "./prompt.ts";
import { runConsume } from "./consumer.ts";
import { runTaskOnce } from "./runner.ts";
import { createReminder } from "./remind.ts";
import { parseTimeText } from "./time.ts";
import { isConsumerFresh, isPidAlive, isServeFresh, readConsumerInfo, readServeInfo, runDoctor, type Check } from "./doctor.ts";
import { OpenCodeRuntime, interruptBySavedServer, readServerInfo } from "./runtime/opencode.ts";
import { apiTokenPath, startApi } from "./api/server.ts";
import { spawn } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";

type Args = { pos: string[]; opts: Map<string, string[]> };

function parse(argv: string[]): Args {
  const pos: string[] = [];
  const opts = new Map<string, string[]>();
  const add = (k: string, v: string): void => {
    const cur = opts.get(k) ?? [];
    cur.push(v);
    opts.set(k, cur);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        add(body.slice(0, eq), body.slice(eq + 1));
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        add(body, next);
        i++;
      } else {
        add(body, "");
      }
      continue;
    }
    pos.push(a);
  }
  return { pos, opts };
}

function opt(args: Args, name: string): string | undefined {
  const v = args.opts.get(name);
  return v === undefined ? undefined : (v[v.length - 1] as string);
}

function has(args: Args, name: string): boolean {
  return args.opts.has(name);
}

function parseRunAt(raw: string): string {
  return parseTimeText(raw);
}

/** --group alert=2,program=1 → { alert: 2, program: 1 } */
function parseGroupPools(raw: string | undefined): Record<string, number> | undefined {
  if (!raw) return undefined;
  const out: Record<string, number> = {};
  for (const item of raw.split(",")) {
    const text = item.trim();
    if (!text) continue;
    const eq = text.indexOf("=");
    if (eq <= 0) throw new Error(`--group 需要 name=n 形式：${text}`);
    const name = text.slice(0, eq).trim();
    const n = Number(text.slice(eq + 1));
    if (!name) throw new Error(`--group 组名不能为空：${text}`);
    if (!Number.isFinite(n) || n < 1) throw new Error(`--group ${name} 的并发必须是 >=1 的数字`);
    out[name] = Math.floor(n);
  }
  return out;
}

function parsePayload(args: Args): Record<string, unknown> {
  const rawJson = opt(args, "payload-json");
  if (rawJson !== undefined) {
    let v: unknown;
    try {
      v = JSON.parse(rawJson);
    } catch (e) {
      throw new Error(`--payload-json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("--payload-json 必须是 JSON 对象");
    return v as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const item of args.opts.get("payload") ?? []) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`--payload 需要 k=v 形式：${item}`);
    const key = item.slice(0, eq);
    const raw = item.slice(eq + 1);
    try {
      out[key] = JSON.parse(raw) as unknown;
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function pad(s: string, n: number): string {
  const w = [...s].length;
  return w >= n ? s : s + " ".repeat(n - w);
}

function printTask(task: TaskRow): void {
  console.log(`${task.id}  ${task.type}  ${task.status}  attempts=${task.attempts}/${task.max_attempts}`);
  if (task.title) console.log(`  title     ${task.title}`);
  if (task.dedupe_key) console.log(`  dedupe    ${task.dedupe_key}`);
  console.log(`  run_at    ${task.run_at}`);
  console.log(`  created   ${task.created_at}`);
  if (task.started_at) console.log(`  started   ${task.started_at}`);
  if (task.finished_at) console.log(`  finished  ${task.finished_at}`);
  if (task.parent_id) console.log(`  parent    ${task.parent_id}`);
  if (task.session_id) console.log(`  session   ${task.session_id}`);
  if (task.result) console.log(`  result    ${task.result.replace(/\n/g, "\n            ")}`);
  if (task.error) console.log(`  error     ${task.error.replace(/\n/g, "\n            ")}`);
  const artifacts = JSON.parse(task.artifacts || "[]") as string[];
  if (artifacts.length > 0) console.log(`  artifacts ${artifacts.join(", ")}`);
  if (task.payload && task.payload !== "{}") console.log(`  payload   ${task.payload}`);
}

function help(): void {
  console.log(`pipeagent — 统一任务调度

用法：pipeagent <命令> [参数]   （全局：--config <file>  --local <file>）

  produce <type>            生产任务（唯一写入口）
      --payload k=v         可多次；值按 JSON 解析
      --payload-json '{...}'  整段入参
      --title "..."  --dedupe KEY  --run-at "+30m"  --priority N  --parent <id>
      --json                输出任务对象

  run <type>                直接执行（不走队列）：生产 + 认领 + 前台跑完，退出码反映成败
      参数同 produce（--run-at 忽略）；日报/周报这类准点任务用它，不依赖 consumer 存活
  run-one --task <id>       认领指定任务并执行（API / worker 用）

  remind --at <时间> --text <内容>   登记一次性提醒（到点推送；迟到超过宽限不补发）
      --at "2026-12-05 09:00" / "+2h"   --grace 120（分钟）  --title "..."  --dedupe KEY

  consume                   常驻消费（--once 跑一轮；--type a,b 只消费指定类型；
                            --group alert=2,program=1 覆盖分组额度；--concurrency N 覆盖 agent 池）
  ensure-consumer           不在跑就拉起消费者（给 cronn 每分钟守护用，幂等）
  serve                     HTTP API 服务（api.enabled=true 才启动；127.0.0.1:8787）
  ensure-serve              API 服务不在跑就拉起（给 cronn 每分钟守护用，幂等）
  mcp                       MCP stdio 服务：给 opencode agent 提供 会话列表 / 看回答 / 写 prompt
  gateway [平台]            IM 网关：前台常驻收消息（默认 opencode 对话；Ctrl+C 退出）
      --dir <目录>          临时覆盖会话默认目录（不写盘）
      --dry-run             只校验凭证与配置，不连接
  gateway start [平台]      后台常驻（不占终端；日志写 logDir）
  gateway status [平台]     查看后台运行状态（--json）
  gateway stop [平台]       优雅停止（最多等 10 秒）
  gateway restart [平台]    stop + start
  ensure-gateway            不在跑就拉起（给 cronn 每分钟守护用，幂等）
  list                      看任务（--status --type --limit --queue --json）
  show <id>                 任务详情 + 事件流 + 下游任务
  retry <id>                手动重跑
  cancel <id>               取消（running 会先中断会话）
  open <id>                 打印打开该任务会话的命令
  types                     已注册的任务类型
  doctor                    体检：必选项 + 消费者存活 + cronn 里的定时是否存在/启用
      --strict              有告警也返回非 0
      --json
  config                    打印解析后的配置路径与目录（含本机覆盖）

示例：
  pipeagent produce scan
  pipeagent produce analyze --payload bug=1122334 --title "排一下 1122334"
  pipeagent consume --once
  pipeagent list --status failed`);
}

function makeStore(cfg: ResolvedConfig): Store {
  return new Store(cfg.dbPath);
}

type ProduceInput = Parameters<Store["produce"]>[0];

/** produce / run 共用的入参构造（dedupe 模板解析等只在这一处） */
function buildProduceInput(cfg: ResolvedConfig, typeName: string, raw: Args): ProduceInput {
  const type = typeOf(cfg, typeName);
  const payload = parsePayload(raw);
  const tpl = opt(raw, "dedupe") ?? type.dedupe;
  const dedupeKey = tpl ? renderDedupe(tpl, payload) : "";
  const runAtRaw = opt(raw, "run-at");
  return {
    type: typeName,
    payload,
    title: opt(raw, "title") ?? "",
    dedupeKey,
    dedupeScope: type.dedupeScope,
    runAt: runAtRaw ? parseRunAt(runAtRaw) : undefined,
    priority: Number(opt(raw, "priority") ?? 0) || 0,
    parentId: opt(raw, "parent") ?? "",
    maxAttempts: type.maxAttempts,
  };
}

/** 一次性执行用的 runtime：用完只 detach，不关闭共享 serve */
function makeOneShotRuntime(cfg: ResolvedConfig, log: Logger): {
  get: () => Promise<OpenCodeRuntime>;
  detach: () => void;
} {
  let rt: OpenCodeRuntime | null = null;
  return {
    get: async () => {
      if (!rt) rt = new OpenCodeRuntime(cfg, log);
      await rt.ensure();
      return rt;
    },
    detach: () => {
      if (rt !== null && rt.owned) rt.detach();
    },
  };
}

async function main(): Promise<number> {
  const raw = parse(process.argv.slice(2));
  const cmd = raw.pos[0];

  if (!cmd || cmd === "help" || has(raw, "help")) {
    help();
    return 0;
  }

  let cfg: ResolvedConfig;
  try {
    cfg = loadConfig(opt(raw, "config"), opt(raw, "local"));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }

  const backgroundGateway = cmd === "gateway" && has(raw, "background");
  const needsConsole = cmd === "consume" || cmd === "run" || cmd === "run-one" || (cmd === "gateway" && !backgroundGateway);
  const log = new Logger(cfg.logDir, { quiet: !needsConsole, keepDays: cfg.log.keepDays });

  switch (cmd) {
    case "produce": {
      const typeName = raw.pos[1];
      if (!typeName) { console.error("用法：pipeagent produce <type> [--payload k=v]"); return 2; }
      let input: ProduceInput;
      try {
        input = buildProduceInput(cfg, typeName, raw);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        return 2;
      }
      const store = makeStore(cfg);
      try {
        const r = store.produce(input);
        if (has(raw, "json")) {
          console.log(JSON.stringify({ ...r.task, deduped: r.deduped }, null, 2));
        } else {
          console.log(r.deduped ? `${r.task.id}（已存在，幂等命中）` : r.task.id);
        }
        return 0;
      } finally {
        store.close();
      }
    }

    case "consume": {
      const typesRaw = opt(raw, "type");
      const concurrencyRaw = opt(raw, "concurrency");
      let pools: Record<string, number> | undefined;
      try {
        pools = parseGroupPools(opt(raw, "group"));
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        return 2;
      }
      return await runConsume({
        configPath: cfg.configPath,
        once: has(raw, "once"),
        types: typesRaw ? typesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        concurrency: concurrencyRaw ? Number(concurrencyRaw) : undefined,
        pools,
      }, log);
    }

    case "run": {
      const typeName = raw.pos[1];
      if (!typeName) { console.error("用法：pipeagent run <type> [--payload k=v]"); return 2; }
      let type: TypeConfig;
      let input: ProduceInput;
      try {
        type = typeOf(cfg, typeName);
        input = buildProduceInput(cfg, typeName, raw);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        return 2;
      }
      input.runAt = undefined; // 直跑：立刻执行，忽略未来的 run_at

      const store = makeStore(cfg);
      const runtime = makeOneShotRuntime(cfg, log);
      try {
        const r = store.produce(input);
        if (r.deduped) {
          if (r.task.status === "running") {
            console.log(`${r.task.id} 正在执行（幂等命中），不重复跑`);
            return 0;
          }
          if (r.task.status !== "pending" && r.task.status !== "failed") {
            console.log(`${r.task.id}（已存在，幂等命中，状态 ${r.task.status}）`);
            return 0;
          }
          console.log(`${r.task.id}（幂等命中，继续执行）`);
        } else {
          console.log(`已生产 ${r.task.id}`);
        }

        const worker = `${os.hostname()}#${process.pid}#run`;
        const task = store.claimById(r.task.id, {
          worker,
          leaseSec: type.timeoutSeconds + cfg.engine.leaseMarginSeconds,
        });
        if (!task) {
          console.log(`${r.task.id} 已被其它 worker 认领，跳过`);
          return 0;
        }
        const outcome = await runTaskOnce({ cfg, store, log, runtime: runtime.get }, task);
        const after = store.get(task.id);
        if (after?.result) console.log(after.result);
        if (after?.error) console.error(after.error);
        console.log(`${task.id} → ${outcome}`);
        return outcome === "done" ? 0 : 1;
      } finally {
        runtime.detach();
        store.close();
      }
    }

    case "run-one": {
      const id = opt(raw, "task") ?? raw.pos[1];
      if (!id) { console.error("用法：pipeagent run-one --task <id>"); return 2; }
      const store = makeStore(cfg);
      const runtime = makeOneShotRuntime(cfg, log);
      try {
        const row = store.get(id);
        if (!row) { console.error(`任务不存在：${id}`); return 1; }
        if (row.status === "running") { console.log(`${id} 正在执行，跳过`); return 0; }
        if (row.status !== "pending" && row.status !== "failed") {
          console.log(`${id} 状态 ${row.status}，跳过`);
          return 0;
        }
        const type = typeOf(cfg, row.type);
        const worker = `${os.hostname()}#${process.pid}#one`;
        const task = store.claimById(id, {
          worker,
          leaseSec: type.timeoutSeconds + cfg.engine.leaseMarginSeconds,
        });
        if (!task) { console.log(`${id} 认领失败（已被其它 worker 拿走）`); return 0; }
        const outcome = await runTaskOnce({ cfg, store, log, runtime: runtime.get }, task);
        console.log(`${id} → ${outcome}`);
        return outcome === "done" ? 0 : 1;
      } finally {
        runtime.detach();
        store.close();
      }
    }

    case "remind": {
      const at = opt(raw, "at");
      const text = opt(raw, "text");
      if (!at || !text) {
        console.error('用法：pipeagent remind --at "2026-12-05 09:00" --text "出去玩" [--grace 120]');
        return 2;
      }
      const graceRaw = opt(raw, "grace");
      const store = makeStore(cfg);
      try {
        const r = createReminder(cfg, store, {
          at,
          text,
          graceMinutes: graceRaw ? Number(graceRaw) : undefined,
          title: opt(raw, "title"),
          dedupe: opt(raw, "dedupe"),
        });
        console.log(r.deduped
          ? `${r.task.id}（已存在，幂等命中）`
          : `${r.task.id} 将在 ${r.task.run_at} 提醒`);
        return 0;
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        return 2;
      } finally {
        store.close();
      }
    }

    case "ensure-consumer": {
      const info = readConsumerInfo(cfg);
      if (info && isPidAlive(info.pid) && isConsumerFresh(info)) {
        console.log(`consumer 已在运行 pid=${info.pid}（心跳 ${info.at}）`);
        return 0;
      }
      const cliFile = fileURLToPath(import.meta.url);
      const args = ["--no-warnings", cliFile, "consume", "--config", cfg.configPath];
      if (cfg.localPath) args.push("--local", cfg.localPath);
      const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      console.log(`已拉起 consumer pid=${child.pid ?? "?"}`);
      return 0;
    }

    case "serve": {
      if (!cfg.api.enabled) {
        console.error("api.enabled=false：先在 config.yaml 里打开 api.enabled");
        return 2;
      }
      const store = makeStore(cfg);
      const api = await startApi({ cfg, store, log });
      const shownHost = api.host === "0.0.0.0" ? "127.0.0.1" : api.host;
      console.log(`API 已启动 http://${api.host}:${api.port}`);
      console.log(`控制台：http://${shownHost}:${api.port}/ui/`);
      if (api.uiPort) {
        console.log(`对话界面：http://${shownHost}:${api.uiPort}/（opencode 官方 UI，从控制台「对话」进入）`);
      }
      console.log(`token 文件：${apiTokenPath(cfg)}（请求头 Authorization: Bearer <token>）`);
      const shutdown = (): void => {
        void api.close().finally(() => {
          store.close();
          process.exit(0);
        });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      return await new Promise<number>(() => { /* 常驻，直到收到信号 */ });
    }

    case "ensure-serve": {
      if (!cfg.api.enabled) {
        console.log("api.enabled=false，跳过");
        return 0;
      }
      const info = readServeInfo(cfg);
      if (info && isPidAlive(info.pid) && isServeFresh(info)) {
        console.log(`serve 已在运行 pid=${info.pid}（http://${info.host}:${info.port}）`);
        return 0;
      }
      const cliFile = fileURLToPath(import.meta.url);
      const args = ["--no-warnings", cliFile, "serve", "--config", cfg.configPath];
      if (cfg.localPath) args.push("--local", cfg.localPath);
      const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      console.log(`已拉起 serve pid=${child.pid ?? "?"}`);
      return 0;
    }

    case "mcp": {
      const { runMcpServer } = await import("./mcp/server.ts");
      return await runMcpServer(cfg, log);
    }

    case "gateway": {
      const sub = raw.pos[1];
      if (sub === "start" || sub === "stop" || sub === "status" || sub === "restart") {
        const { runLifecycle } = await import("./gateway/lifecycle.ts");
        return await runLifecycle(cfg, sub, {
          platform: raw.pos[2],
          dir: opt(raw, "dir"),
          json: has(raw, "json"),
          cliFile: fileURLToPath(import.meta.url),
        }, log);
      }
      const { runGateway } = await import("./gateway/index.ts");
      return await runGateway(cfg, {
        platform: raw.pos[1],
        dir: opt(raw, "dir"),
        dryRun: has(raw, "dry-run"),
        background: backgroundGateway,
      }, log);
    }

    case "ensure-gateway": {
      const { runLifecycle } = await import("./gateway/lifecycle.ts");
      return await runLifecycle(cfg, "ensure", {
        cliFile: fileURLToPath(import.meta.url),
      }, log);
    }

    case "list": {
      const store = makeStore(cfg);
      try {
        const status = opt(raw, "status");
        const typeFilter = opt(raw, "type");
        const limit = Number(opt(raw, "limit") ?? 50) || 50;
        const rows = has(raw, "queue") ? store.queue(limit) : store.list({ status, type: typeFilter, limit });
        if (has(raw, "json")) {
          console.log(JSON.stringify(rows, null, 2));
          return 0;
        }
        if (rows.length === 0) {
          console.log("（没有任务）");
          return 0;
        }
        const counts = store.counts().map((c) => `${c.status}=${c.n}`).join(" ");
        console.log(`${pad("id", 22)}${pad("type", 14)}${pad("status", 11)}${pad("try", 7)}${pad("created", 20)}title`);
        for (const t of rows) {
          console.log(
            pad(t.id, 22) + pad(t.type, 14) + pad(t.status, 11)
            + pad(`${t.attempts}/${t.max_attempts}`, 7) + pad(t.created_at, 20) + (t.title || ""),
          );
        }
        console.log(`\n${rows.length} 条${counts ? `｜${counts}` : ""}`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "show": {
      const id = raw.pos[1];
      if (!id) { console.error("用法：pipeagent show <id>"); return 2; }
      const store = makeStore(cfg);
      try {
        const task = store.get(id);
        if (!task) { console.error(`任务不存在：${id}`); return 1; }
        if (has(raw, "json")) {
          console.log(JSON.stringify({ task, runs: store.runsOf(id), events: store.eventsOf(id), children: store.children(id) }, null, 2));
          return 0;
        }
        printTask(task);
        const runs = store.runsOf(id);
        if (runs.length > 0) {
          console.log(`\n执行记录（${runs.length} 次）：`);
          for (const r of runs) {
            const tokens = JSON.parse(r.tokens_json || "{}") as { input?: number; output?: number; reasoning?: number };
            console.log(
              `  #${r.attempt}  ${pad(r.status, 13)}${r.started_at} → ${r.finished_at || "-"}`
              + `  $${Number(r.cost_usd).toFixed(6)} / ¥${Number(r.cost_cny).toFixed(4)}`
              + `  in=${tokens.input ?? 0} out=${tokens.output ?? 0} reason=${tokens.reasoning ?? 0}`
              + (r.error ? `  ${r.error.slice(0, 80)}` : ""),
            );
          }
        }
        const children = store.children(id);
        if (children.length > 0) {
          console.log(`\n下游任务（${children.length}）：`);
          for (const c of children) console.log(`  ${c.id}  ${c.type}  ${c.status}`);
        }
        console.log("\n事件：");
        for (const e of store.eventsOf(id)) {
          console.log(`  ${e.at}  ${pad(e.kind, 16)}${e.message}`);
        }
        return 0;
      } finally {
        store.close();
      }
    }

    case "retry": {
      const id = raw.pos[1];
      if (!id) { console.error("用法：pipeagent retry <id>"); return 2; }
      const store = makeStore(cfg);
      try {
        const r = store.retry(id);
        if (!r.ok) { console.error(r.reason); return 1; }
        console.log(`已重新入队：${id}`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "cancel": {
      const id = raw.pos[1];
      if (!id) { console.error("用法：pipeagent cancel <id>"); return 2; }
      const store = makeStore(cfg);
      try {
        const task = store.get(id);
        if (!task) { console.error(`任务不存在：${id}`); return 1; }
        if (task.status === "running" && task.session_id) {
          const ok = await interruptBySavedServer(cfg, task.session_id);
          console.log(ok ? `已中断会话 ${task.session_id}` : `会话中断失败（服务可能没在跑），仍置为 cancelled`);
        }
        store.cancel(id);
        console.log(`已取消：${id}`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "open": {
      const id = raw.pos[1];
      if (!id) { console.error("用法：pipeagent open <id>"); return 2; }
      const store = makeStore(cfg);
      try {
        const task = store.get(id);
        if (!task) { console.error(`任务不存在：${id}`); return 1; }
        if (!task.session_id) { console.error(`${id} 没有会话（program 任务或尚未开始）`); return 1; }
        const info = readServerInfo(cfg);
        if (!info) { console.error("opencode serve 没在跑，先跑一次 consume"); return 1; }
        const cmdText = `opencode --server ${info.base}`;
        console.log(`会话：${task.session_id}`);
        console.log(`打开：${cmdText}`);
        if (has(raw, "run")) {
          const { spawnSync } = await import("node:child_process");
          spawnSync(cmdText, { shell: true, stdio: "inherit" });
        }
        return 0;
      } finally {
        store.close();
      }
    }

    case "types": {
      if (has(raw, "json")) {
        console.log(JSON.stringify(cfg.types, null, 2));
        return 0;
      }
      console.log(`${pad("type", 18)}${pad("executor", 11)}${pad("timeout", 9)}${pad("attempts", 10)}target`);
      for (const [name, t] of Object.entries(cfg.types)) {
        const target = t.executor === "program" ? t.entry : t.prompt;
        console.log(
          pad(name, 18) + pad(t.executor, 11) + pad(`${t.timeoutSeconds}s`, 9)
          + pad(String(t.maxAttempts), 10) + target + (t.enabled ? "" : "  (disabled)")
          + (t.requireArtifacts ? "  (requireArtifacts 已废弃，改用 artifacts.require)" : ""),
        );
      }
      return 0;
    }

    case "config": {
      console.log(JSON.stringify({
        configPath: cfg.configPath,
        localPath: cfg.localPath || null,
        workspace: cfg.workspace,
        data: cfg.data,
        dbPath: cfg.dbPath,
        logDir: cfg.logDir,
        cronn: cfg.cronn,
        required: cfg.required,
      }, null, 2));
      return 0;
    }

    case "doctor": {
      const checks: Check[] = await runDoctor(cfg);
      if (has(raw, "json")) {
        console.log(JSON.stringify(checks, null, 2));
      } else {
        for (const c of checks) {
          const tag = c.level === "ok" ? "[ok]  " : c.level === "warn" ? "[warn]" : "[FAIL]";
          console.log(`${tag}  ${c.title}：${c.detail}`);
          if (c.hint && c.level !== "ok") console.log(`         → ${c.hint}`);
        }
      }
      const fails = checks.filter((c) => c.level === "fail").length;
      const warns = checks.filter((c) => c.level === "warn").length;
      const oks = checks.filter((c) => c.level === "ok").length;
      if (!has(raw, "json")) console.log(`\n${checks.length} 项：ok=${oks} warn=${warns} fail=${fails}`);
      if (fails > 0) return 1;
      return has(raw, "strict") && warns > 0 ? 1 : 0;
    }

    default:
      console.error(`未知命令：${cmd}\n`);
      help();
      return 2;
  }
}

const code = await main();
process.exitCode = code;
