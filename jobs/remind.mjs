import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.ts";
import { sendEvent } from "./lib/notify/index.mjs";

/**
 * 一次性提醒：到点通过现有通知渠道推送。
 *
 * 入参（payload）：
 *   text         提醒内容（必填）
 *   at           计划时间 "YYYY-MM-DD HH:mm:ss"（与 task.run_at 一致）
 *   graceMinutes 迟到超过多少分钟就不再推送（默认 120）
 *
 * 迟到保护：电脑关机错过了时间，开机后不要补发一条"早上的提醒"。
 */

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
  + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export default async function remind({ task, payload, data, notify, log }) {
  const text = String(payload.text ?? "").trim();
  if (!text) throw new Error("payload.text 不能为空（提醒内容）");

  const at = String(payload.at ?? task.run_at ?? "");
  const atMs = new Date(at.replace(" ", "T")).getTime();
  if (!Number.isFinite(atMs)) throw new Error(`payload.at 时间格式错误：${at}`);

  const grace = Math.max(0, Number(payload.graceMinutes ?? 120));
  const lateMinutes = Math.round((Date.now() - atMs) / 60_000);
  if (lateMinutes > grace) {
    log(`提醒已过期 ${lateMinutes} 分钟（宽限 ${grace}），不推送`);
    return { result: `已过期 ${lateMinutes} 分钟（宽限 ${grace} 分钟），未发送`, artifacts: [] };
  }

  const title = `提醒 · ${at}`;
  const sent = await sendEvent({ notify, type: "remind", event: "remind", title, markdown: text, log });

  // 通知记录与日报同口径：按 (task_id, event, channel) 去重，补发只改状态
  const db = new DatabaseSync(path.join(data, "pipeagent.db"));
  const store = new Store(path.join(data, "pipeagent.db"));
  const at2 = stamp(new Date());
  const record = db.prepare(`
    INSERT INTO notifications(task_id, bug_id, event, channel, status, attempts, error, created_at, sent_at)
    VALUES (?, '', 'remind', ?, ?, 1, ?, ?, ?)
    ON CONFLICT(task_id, event, channel) DO UPDATE SET
      status = excluded.status, attempts = notifications.attempts + 1,
      error = excluded.error, sent_at = excluded.sent_at
  `);
  if (sent.skipped) {
    record.run(task.id, "-", "skipped", "notify 关闭或事件未启用", at2, "");
  } else {
    for (const r of sent.results) {
      record.run(task.id, r.channel, r.ok ? "sent" : "failed", r.ok ? "" : String(r.error ?? "").slice(0, 500), at2, r.ok ? at2 : "");
    }
  }
  db.close();
  store.close();

  const failed = sent.results.filter((r) => !r.ok);
  if (!sent.skipped && sent.results.length > 0 && failed.length === sent.results.length) {
    throw new Error(`提醒已到点，但全部渠道发送失败：${failed.map((r) => `${r.channel}(${r.error})`).join("; ")}`);
  }

  if (sent.skipped) {
    return { result: `提醒到点（未推送：notify 关闭）：${text}`, artifacts: [] };
  }
  return {
    result: `提醒已推送（${sent.results.map((r) => r.channel).join(",")}）：${text}`,
    artifacts: [],
  };
}
