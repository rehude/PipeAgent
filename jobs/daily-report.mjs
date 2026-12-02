import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.ts";
import { resolveFx } from "../src/fx.ts";
import { collectUsage, usageSection } from "./lib/usage.mjs";
import { sendEvent } from "./lib/notify/index.mjs";

/**
 * 日报（09 方案 N5）：任务数读 tasks，花费/token 读 task_runs，本机用量走 tokscale。
 * 产物：reports/{slot}-{date}.md；推送走 notify 三层（event=report）。
 */

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0);
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 0, 0, 0);

function windowOf(slot, now) {
  const today = midnight(now);
  if (slot === "yesterday") {
    const from = addDays(today, -1);
    return { from, to: today, label: `昨日 ${ymd(from)}` };
  }
  if (slot === "weekly") {
    const from = addDays(today, -6);
    return { from, to: now, label: `近 7 天（${ymd(from)} ~ ${ymd(now)}）` };
  }
  return { from: today, to: now, label: `今日 ${ymd(now)}` };
}

const fmtUsd = (v) => (v < 0.01 ? `$${v.toFixed(6)}` : `$${v.toFixed(4)}`);
const fmtCny = (v) => (v < 1 ? `¥${v.toFixed(4)}` : `¥${v.toFixed(2)}`);

export default async function dailyReport({ task, payload, workspace, data, notify, log }) {
  const slot = String(payload.slot ?? "yesterday");
  if (!["yesterday", "today", "weekly"].includes(slot)) {
    throw new Error(`payload.slot 只能是 yesterday / today / weekly，当前：${slot}`);
  }
  const now = new Date();
  const win = windowOf(slot, now);
  const from = stamp(win.from);
  const to = stamp(win.to);

  const db = new DatabaseSync(path.join(data, "pipeagent.db"));
  const store = new Store(path.join(data, "pipeagent.db"));

  const taskCounts = db.prepare(`
    SELECT COUNT(*) n,
           SUM(status='done') done,
           SUM(status='failed' AND attempts < max_attempts) retrying,
           SUM(status='failed' AND attempts >= max_attempts) failed_final,
           SUM(status='cancelled') cancelled
      FROM tasks
     WHERE COALESCE(NULLIF(finished_at,''), updated_at) >= ?
       AND COALESCE(NULLIF(finished_at,''), updated_at) < ?
  `).get(from, to);

  const runs = db.prepare(`
    SELECT COUNT(*) runs,
           SUM(status='done') runs_done,
           SUM(status='failed') runs_failed,
           SUM(status='rate_limited') runs_rate_limited,
           SUM(status='crashed') runs_crashed,
           COALESCE(SUM(cost_usd),0) usd,
           COALESCE(SUM(cost_cny),0) cny,
           COALESCE(SUM(json_extract(tokens_json,'$.input')),0) tin,
           COALESCE(SUM(json_extract(tokens_json,'$.output')),0) tout,
           COALESCE(SUM(json_extract(tokens_json,'$.reasoning')),0) treason
      FROM task_runs
     WHERE finished_at >= ? AND finished_at < ?
  `).get(from, to);

  const topTypes = db.prepare(`
    SELECT t.type, COALESCE(SUM(r.cost_usd),0) usd, COUNT(*) runs
      FROM task_runs r JOIN tasks t ON t.id = r.task_id
     WHERE r.finished_at >= ? AND r.finished_at < ?
     GROUP BY t.type
     ORDER BY usd DESC, runs DESC
     LIMIT 3
  `).all(from, to);

  const failed = db.prepare(`
    SELECT id, type, error, payload
      FROM tasks
     WHERE status='failed' AND attempts >= max_attempts
       AND COALESCE(NULLIF(finished_at,''), updated_at) >= ?
       AND COALESCE(NULLIF(finished_at,''), updated_at) < ?
     ORDER BY updated_at DESC
     LIMIT 10
  `).all(from, to);

  let fx = { rate: 7.2, source: "兜底" };
  try {
    fx = await resolveFx(store);
  } catch { /* 汇率失败不影响日报 */ }

  const usage = await collectUsage(slot, now, { log: { info: log, warn: log } });

  const lines = [];
  lines.push(`**${win.label}**`);
  lines.push("");
  lines.push(`任务：${taskCounts.n} 条（成功 ${taskCounts.done ?? 0} / 失败重试中 ${taskCounts.retrying ?? 0} / 终态失败 ${taskCounts.failed_final ?? 0} / 取消 ${taskCounts.cancelled ?? 0}）`);
  lines.push(`花费：${fmtUsd(Number(runs.usd))} / ${fmtCny(Number(runs.cny))}（汇率 ${fx.rate.toFixed(4)} · ${fx.source}）`);
  lines.push(`token：输入 ${runs.tin} / 输出 ${runs.tout} / 推理 ${runs.treason}`);
  lines.push(`执行：${runs.runs} 次（成功 ${runs.runs_done ?? 0} / 失败 ${runs.runs_failed ?? 0} / 限流 ${runs.runs_rate_limited ?? 0} / 崩溃 ${runs.runs_crashed ?? 0}）`);
  if (topTypes.length > 0) {
    lines.push("");
    lines.push("**最贵的类型**");
    for (const t of topTypes) {
      lines.push(`- ${t.type}：${fmtUsd(Number(t.usd))}（${t.runs} 次）`);
    }
  }
  if (failed.length > 0) {
    lines.push("");
    lines.push("**待人工处理（终态失败）**");
    for (const f of failed) {
      let bug = "";
      try { bug = String(JSON.parse(f.payload).id ?? ""); } catch { /* ignore */ }
      lines.push(`- ${f.id}${bug ? ` 缺陷 ${bug}` : ""}：${(f.error || "?").replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }
  lines.push("");
  lines.push(usageSection(usage, fx.rate));

  const markdown = lines.join("\n");
  const title = `pipeagent 日报 · ${slot}`;
  const rel = `reports/${slot}-${ymd(now)}.md`;
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `# ${title}\n\n${markdown}\n`, "utf8");

  const sent = await sendEvent({ notify, type: "report", event: "report", title, markdown, log });
  const at = stamp(now);
  const record = db.prepare(`
    INSERT INTO notifications(task_id, bug_id, event, channel, status, attempts, error, created_at, sent_at)
    VALUES (?, '', 'report', ?, ?, 1, ?, ?, ?)
    ON CONFLICT(task_id, event, channel) DO UPDATE SET
      status = excluded.status, attempts = notifications.attempts + 1,
      error = excluded.error, sent_at = excluded.sent_at
  `);

  if (sent.skipped) {
    record.run(task.id, "-", "skipped", "", at, "");
  } else {
    for (const r of sent.results) {
      record.run(task.id, r.channel, r.ok ? "sent" : "failed", r.ok ? "" : (r.error ?? "").slice(0, 500), at, r.ok ? at : "");
    }
  }
  db.close();
  store.close();

  const failedSends = sent.results.filter((r) => !r.ok);
  if (!sent.skipped && sent.results.length > 0 && failedSends.length === sent.results.length) {
    throw new Error(`日报已生成，但全部渠道发送失败：${failedSends.map((r) => `${r.channel}(${r.error})`).join("; ")}`);
  }

  return {
    result: `日报 ${win.label}：任务 ${taskCounts.n} 条，花费 ${fmtUsd(Number(runs.usd))}，执行 ${runs.runs} 次`
      + (sent.skipped ? "（未推送：notify 关闭）" : `（已推送：${sent.results.map((r) => r.channel).join(",")}）`),
    artifacts: [rel],
  };
}
