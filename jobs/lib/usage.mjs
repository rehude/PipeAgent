#!/usr/bin/env node
/**
 * 本机 AI 用量取数（tokscale）—— 供 cronn/scripts/bugbot-report.mjs 复用，不单独注册任务。
 *
 * 口径（与 bugbot 报表完全对齐）：
 *   yesterday  昨天 00:00 ~ 23:59
 *   today      今天 00:00 ~ 23:59（tokscale 按天分桶，不含"截至"语义）
 *   weekly     本周一 00:00 ~ 今天
 *
 * 行为：
 *   - 固定版本 @tokscale/cli@4.23.0：npx 会顺带升级，JSON 列变了会悄悄算错
 *   - 查询一律 --offline（价目读本地缓存），避免每次等 models.dev 联网重试 30s+
 *   - 价目缓存超过 24h 才刷一次，且 24h 内最多尝试一次（litellm 常年超时，退出码 1 属正常）
 *   - 任何失败都不抛异常：返回 { ok:false, error }，由主报表降级成一行提示
 *   - 只读：不写 tokscale 数据，不 submit
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const TOKSCALE_PKG = "@tokscale/cli@4.23.0";
const QUERY_TIMEOUT_MS = 240_000; // 全客户端离线扫描实测 ~25s，留足余量
const REFRESH_TIMEOUT_MS = 90_000;
const PRICING_TTL_MS = 24 * 3600_000;

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

function midnight(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0);
}

function addDays(d, days) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, 0, 0);
}

/** 本周一 00:00（周一为一周开始），与 bugbot-report.mjs 一致 */
function weekStart(now) {
  const dow = (now.getDay() + 6) % 7;
  return addDays(midnight(now), -dow);
}

export function usageRange(slot, now) {
  if (slot === "yesterday") {
    const day = addDays(midnight(now), -1);
    return { from: day, to: day, label: ymd(day) };
  }
  if (slot === "today") {
    const day = midnight(now);
    return { from: day, to: day, label: `${ymd(day)} 截至 ${hm(now)}` };
  }
  const from = weekStart(now);
  return { from, to: midnight(now), label: `${ymd(from)} ~ ${ymd(now)}` };
}

function localDataDir() {
  const local = process.env.LOCALAPPDATA;
  if (!local) throw new Error("找不到 %LOCALAPPDATA%");
  return path.join(local, "tapd-bug-bot");
}

function pricingCacheFile() {
  const roaming = process.env.APPDATA;
  if (!roaming) return "";
  return path.join(roaming, "tokscale", "cache", "pricing-models-dev.json");
}

/** 24h 内最多尝试刷新一次价目表；失败也记一笔，避免每次报表都卡 90s */
function shouldRefreshPricing() {
  const pricing = pricingCacheFile();
  if (!pricing) return false;
  const stampFile = path.join(localDataDir(), "tokscale-refresh.json");
  try {
    const stamp = JSON.parse(fs.readFileSync(stampFile, "utf8"));
    const age = Date.now() - Date.parse(String(stamp.at));
    if (Number.isFinite(age) && age >= 0 && age < PRICING_TTL_MS) return false;
  } catch {
    /* 没戳或戳坏了，继续按价目 mtime 判断 */
  }
  try {
    const age = Date.now() - fs.statSync(pricing).mtimeMs;
    return !(Number.isFinite(age) && age >= 0 && age < PRICING_TTL_MS);
  } catch {
    return true;
  }
}

function stampRefresh() {
  try {
    fs.mkdirSync(localDataDir(), { recursive: true });
    fs.writeFileSync(
      path.join(localDataDir(), "tokscale-refresh.json"),
      JSON.stringify({ at: new Date().toISOString() }),
    );
  } catch {
    /* 记不上就算了 */
  }
}

/** Windows 上 npx 是 .cmd，必须经 cmd.exe 调用；参数全是日期常量，无注入面 */
function runNpx(args, timeoutMs) {
  const cmdline = ["npx", "--yes", TOKSCALE_PKG, ...args].join(" ");
  const opts = {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  };
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    if (process.platform === "win32") {
      execFile(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdline], opts, done);
    } else {
      execFile("npx", ["--yes", TOKSCALE_PKG, ...args], opts, done);
    }
  });
}

async function maybeRefreshPricing(log) {
  if (!shouldRefreshPricing()) return { refreshed: false };
  log?.info("tokscale 价目表超过 24h，先刷价（失败会沿用旧缓存）");
  const { err, stdout, stderr } = await runNpx(["pricing", "refresh", "--no-spinner"], REFRESH_TIMEOUT_MS);
  const tail = `${stdout}\n${stderr}`.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ");
  log?.warn(`刷价退出：${err ? err.code ?? "error" : 0}${tail ? `（${tail}）` : ""}`);
  stampRefresh();
  return { refreshed: true, ok: !err };
}

function extractJson(raw) {
  const clean = raw.replace(/\u001b\[[0-9;]*m/g, "");
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("tokscale 未返回 JSON");
  return JSON.parse(clean.slice(start, end + 1));
}

/**
 * @param {"yesterday"|"today"|"weekly"} slot
 * @param {Date} now
 * @param {{log?: {info:Function,warn:Function}}} [opts]
 * @returns {Promise<{ok:true, range:object, totals:object, entries:Array}|{ok:false, range:object, error:string}>}
 */
export async function collectUsage(slot, now, opts = {}) {
  const range = usageRange(slot, now);
  const log = opts.log;
  try {
    await maybeRefreshPricing(log);
    const args = [
      "models",
      "--json",
      "--since", ymd(range.from),
      "--until", ymd(range.to),
      "--offline",
      "--no-spinner",
    ];
    const { err, stdout, stderr } = await runNpx(args, QUERY_TIMEOUT_MS);
    if (err) {
      const why = err.killed ? `超时 ${QUERY_TIMEOUT_MS / 1000}s` : err.code ?? err.message;
      const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" | ");
      throw new Error(`tokscale 查询失败（${why}）${tail ? `: ${tail}` : ""}`);
    }
    const json = extractJson(stdout);
    const entries = Array.isArray(json.entries) ? json.entries : [];
    return {
      ok: true,
      range,
      totals: {
        messages: Number(json.totalMessages ?? 0),
        input: Number(json.totalInput ?? 0),
        output: Number(json.totalOutput ?? 0),
        cacheRead: Number(json.totalCacheRead ?? 0),
        cacheWrite: Number(json.totalCacheWrite ?? 0),
        cost: Number(json.totalCost ?? 0),
      },
      entries: entries.map((e) => ({
        client: String(e.client ?? ""),
        model: String(e.model ?? ""),
        messages: Number(e.messageCount ?? 0),
        cost: Number(e.cost ?? 0),
        input: Number(e.input ?? 0),
        output: Number(e.output ?? 0),
        cacheRead: Number(e.cacheRead ?? 0),
      })),
    };
  } catch (e) {
    return { ok: false, range, error: e instanceof Error ? e.message : String(e) };
  }
}

const fmtTokens = (v) => {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
};

const fmtUsd = (v) => (v === 0 ? "$0" : `$${v.toFixed(4)}`);

/**
 * 生成企微 markdown 段落（不含标题层的空行处理，由主报表拼接）
 */
export function usageSection(usage, rate) {
  if (!usage.ok) {
    return ["**本机 AI 用量（全客户端 · tokscale）**", `获取失败：${usage.error}`].join("\n");
  }
  const t = usage.totals;
  if (t.messages === 0) {
    return ["**本机 AI 用量（全客户端 · tokscale）**", `${usage.range.label} 无用量记录`].join("\n");
  }
  const totalTokens = t.input + t.output + t.cacheRead + t.cacheWrite;
  const cachePct = totalTokens > 0 ? (t.cacheRead / totalTokens) * 100 : 0;
  const cny = (usd) => `¥${(usd * rate).toFixed(2)}`;
  const clients = [...new Set(usage.entries.map((e) => e.client).filter(Boolean))].sort();

  const lines = [
    `**本机 AI 用量（${clients.length ? clients.join("/") : "全客户端"} · tokscale）**`,
    `${usage.range.label} · 消息 ${t.messages} 条`,
    `token ${fmtTokens(totalTokens)}（输入 ${fmtTokens(t.input)} / 输出 ${fmtTokens(t.output)} / cache read ${fmtTokens(t.cacheRead)}，占 ${cachePct.toFixed(1)}%）`,
    `费用 ${fmtUsd(t.cost)} ≈ ${cny(t.cost)}`,
  ];

  const ranked = [...usage.entries].sort((a, b) => b.cost - a.cost);
  const top = ranked.slice(0, 3);
  const rest = ranked.slice(3);
  if (top.length > 0) {
    lines.push("Top 模型：");
    for (const e of top) {
      const name = [e.model || "(未知模型)", e.client].filter(Boolean).join(" · ");
      lines.push(`  ${name}  ${fmtUsd(e.cost)}（${e.messages} 条）`);
    }
  }
  if (rest.length > 0) {
    const restCost = rest.reduce((s, e) => s + e.cost, 0);
    lines.push(`  其余 ${rest.length} 个模型合计 ${fmtUsd(restCost)}`);
  }
  return lines.join("\n");
}
