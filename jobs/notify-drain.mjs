import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventEnabled, sendToChannel } from "./lib/notify/index.mjs";

/**
 * 通知分发（09 方案 N6/N8，A2 零引擎钩子）：
 *  - 扫「已完成 / 失败但未通知」的任务，按事件映射发消息并回写 notifications；
 *  - 同时补发 pending/failed 残留，处理崩溃留下的陈旧 sending；
 *  - 单条发送失败只记状态，整轮没有一条成功才让任务失败（由引擎重试）。
 */

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const MAX_ATTEMPTS = 3;

const fmtUsd = (v) => (v < 0.01 ? `$${Number(v).toFixed(6)}` : `$${Number(v).toFixed(4)}`);
const fmtCny = (v) => (Number(v) < 1 ? `¥${Number(v).toFixed(4)}` : `¥${Number(v).toFixed(2)}`);

function eventFor(task) {
  if (task.status === "done") return "done";
  if (task.status !== "failed") return "";
  if (task.attempts >= task.max_attempts) return "failed_final";
  if (task.attempts === 1 && task.max_attempts > 1) return "failed_first";
  return "";
}

export default async function notifyDrain({ data, notify, log }) {
  const db = new DatabaseSync(path.join(data, "pipeagent.db"));
  const now = new Date();
  const at = stamp(now);
  const todayStr = ymd(now);
  const windowStart = stamp(new Date(now.getTime() - notify.policy.windowHours * 3600_000));
  const staleBefore = stamp(new Date(now.getTime() - 5 * 60_000));

  const insertRow = db.prepare(`
    INSERT OR IGNORE INTO notifications(task_id, bug_id, event, channel, status, attempts, created_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?)
  `);
  const findRow = db.prepare(
    "SELECT * FROM notifications WHERE task_id = ? AND event = ? AND channel = ?",
  );
  const claimRow = db.prepare(`
    UPDATE notifications SET status='sending', attempts=attempts+1, error=''
     WHERE id = ? AND (status IN ('pending','failed')
        OR (status='sending' AND created_at < ?))
  `);
  const markSent = db.prepare("UPDATE notifications SET status='sent', sent_at=?, error='' WHERE id=?");
  const markFailed = db.prepare("UPDATE notifications SET status='failed', error=? WHERE id=?");
  const markSuppressed = db.prepare("UPDATE notifications SET status='suppressed', error=? WHERE id=?");

  const contextOf = (t) => {
    const runs = db.prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt ASC").all(t.id);
    const doneRun = [...runs].reverse().find((r) => r.status === "done");
    const total = runs.reduce((acc, r) => ({
      n: acc.n + 1,
      usd: acc.usd + Number(r.cost_usd ?? 0),
      cny: acc.cny + Number(r.cost_cny ?? 0),
    }), { n: 0, usd: 0, cny: 0 });
    let payload = {};
    try { payload = JSON.parse(t.payload); } catch { /* ignore */ }
    let artifacts = [];
    try { artifacts = JSON.parse(t.artifacts); } catch { /* ignore */ }
    const doc = artifacts.find((a) => /原因分析文档\.md$/.test(a)) ?? "";
    return {
      t,
      runs,
      doneRun,
      total,
      payload,
      bugId: String(payload.id ?? ""),
      doc,
    };
  };

  const build = (event, c) => {
    const bug = c.bugId ? `缺陷 ${c.bugId}` : "";
    if (event === "done") {
      return {
        title: `✅ ${c.t.type} 完成${bug ? ` · ${bug}` : ""}`,
        markdown: [
          bug,
          `根因：${c.doneRun?.root_cause || "未输出（见文档）"}`,
          `文档：${c.doc || "（无文档产物）"}`,
          `花费：${fmtUsd(c.total.usd)} / ${fmtCny(c.total.cny)}（累计 ${c.total.n} 次）`,
          `任务：${c.t.id}（open ${c.t.id} 可开会话）`,
        ].filter(Boolean).join("\n"),
      };
    }
    const title = event === "failed_final"
      ? `❌ ${c.t.type} 终态失败${bug ? ` · ${bug}` : ""}`
      : `⚠️ ${c.t.type} 失败${bug ? ` · ${bug}` : ""}`;
    const head = event === "failed_final"
      ? `已失败 ${c.t.attempts}/${c.t.max_attempts} 次，不再自动重试`
      : `第 ${c.t.attempts}/${c.t.max_attempts} 次失败，将自动重试`;
    const lines = [
      head,
      bug,
      `原因：${(c.t.error || "?").replace(/\s+/g, " ").slice(0, 160)}`,
      `累计：${c.total.n} 次 / ${fmtUsd(c.total.usd)}`,
      event === "failed_final"
        ? `处理：retry ${c.t.id} / open ${c.t.id}`
        : `会话：open ${c.t.id}`,
    ];
    return { title, markdown: lines.filter(Boolean).join("\n") };
  };

  const deliver = async (row, event, c) => {
    const claimed = claimRow.run(row.id, staleBefore);
    if (Number(claimed.changes) === 0) return { skipped: true };
    const { title, markdown } = build(event, c);
    let r;
    try {
      r = await sendToChannel(row.channel, { notify, title, markdown, log });
    } catch (e) {
      r = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (r.ok) {
      markSent.run(at, row.id);
      return { ok: true, channel: row.channel, event };
    }
    markFailed.run(String(r.error ?? "").slice(0, 500), row.id);
    log(`[notify-drain] ${row.channel} 发送失败（${event}）：${r.error}`);
    return { ok: false, channel: row.channel, event, error: r.error };
  };

  const sent = [];
  const failed = [];
  const suppressed = [];
  const handled = new Set();

  // 1) 新事件：按「事件允许的类型」分别取候选，避免被大量 scan 占满 limit
  const EVENT_CFG_KEY = { failed_first: "failedFirst", failed_final: "failedFinal" };
  const typeFilterFor = (events) => {
    const types = new Set();
    let all = false;
    for (const e of events) {
      const cfgEvt = notify.events?.[e] ?? notify.events?.[EVENT_CFG_KEY[e]];
      for (const t of cfgEvt?.types ?? []) {
        if (t === "*") all = true;
        else types.add(t);
      }
    }
    if (all || types.size === 0) return { sql: "1=1", params: [] };
    return { sql: `type IN (${[...types].map(() => "?").join(",")})`, params: [...types] };
  };

  const fetchCandidates = (status, events) => {
    const tf = typeFilterFor(events);
    const notExists = events.map((e) => "?").join(",");
    return db.prepare(`
      SELECT * FROM tasks
       WHERE status = ? AND ${tf.sql}
         AND COALESCE(NULLIF(finished_at,''), updated_at) >= ?
         AND NOT EXISTS (
           SELECT 1 FROM notifications n
            WHERE n.task_id = tasks.id AND n.event IN (${notExists})
         )
       ORDER BY updated_at ASC
       LIMIT 50
    `).all(status, ...tf.params, windowStart, ...events);
  };

  const candidates = [
    ...fetchCandidates("done", ["done"]),
    ...fetchCandidates("failed", ["failed_first", "failed_final"]),
  ];

  for (const t of candidates) {
    const event = eventFor(t);
    if (!event) continue;
    if (!eventEnabled(notify, event, t.type)) continue;
    const c = contextOf(t);

    if (event.startsWith("failed") && notify.policy.sameBugPerDay && c.bugId) {
      const dup = db.prepare(`
        SELECT 1 FROM notifications
         WHERE bug_id = ? AND event IN ('failed_first','failed_final')
           AND status IN ('sent','suppressed') AND substr(created_at,1,10) = ?
         LIMIT 1
      `).get(c.bugId, todayStr);
      if (dup) {
        for (const channel of notify.channels) {
          insertRow.run(t.id, c.bugId, event, channel, at);
          const row = findRow.get(t.id, event, channel);
          if (row) { markSuppressed.run("同一缺陷当天已提醒（sameBugPerDay）", row.id); suppressed.push(`${t.id}:${channel}`); }
        }
        continue;
      }
    }

    for (const channel of notify.channels) {
      insertRow.run(t.id, c.bugId, event, channel, at);
      const row = findRow.get(t.id, event, channel);
      if (!row || handled.has(row.id)) continue;
      handled.add(row.id);
      const r = await deliver(row, event, c);
      if (r.skipped) continue;
      (r.ok ? sent : failed).push(`${event}:${t.id}:${channel}`);
    }
  }

  // 2) 补发：pending/failed 残留 + 崩溃留下的陈旧 sending
  const pending = db.prepare(`
    SELECT n.*, t.type AS t_type
      FROM notifications n JOIN tasks t ON t.id = n.task_id
     WHERE n.event <> 'report'
       AND ( (n.status IN ('pending','failed') AND n.attempts < ?)
          OR (n.status='sending' AND n.created_at < ?) )
     ORDER BY n.id ASC
     LIMIT 50
  `).all(MAX_ATTEMPTS, staleBefore);

  for (const row of pending) {
    if (handled.has(row.id)) continue;
    handled.add(row.id);
    if (row.attempts >= MAX_ATTEMPTS) {
      log(`[notify-drain] 放弃 ${row.task_id} ${row.event}（attempts=${row.attempts}）`);
      continue;
    }
    const t = db.prepare("SELECT * FROM tasks WHERE id = ?").get(row.task_id);
    if (!t) {
      markFailed.run("任务已不存在", row.id);
      failed.push(`${row.event}:${row.task_id}:${row.channel}`);
      continue;
    }
    const c = contextOf(t);
    const r = await deliver(row, row.event, c);
    if (r.skipped) continue;
    (r.ok ? sent : failed).push(`${row.event}:${row.task_id}:${row.channel}`);
  }

  db.close();
  log(`[notify-drain] 新发 ${sent.length}，失败 ${failed.length}，去重抑制 ${suppressed.length}`);

  if (sent.length === 0 && failed.length > 0) {
    throw new Error(`本轮通知全部发送失败（${failed.length} 条）：${failed.slice(0, 3).join("; ")}`);
  }
  return {
    result: `通知：发出 ${sent.length} 条，失败 ${failed.length} 条，抑制 ${suppressed.length} 条`,
    artifacts: [],
  };
}
