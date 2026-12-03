import { typeOf, type ResolvedConfig } from "./config.ts";
import { renderDedupe } from "./prompt.ts";
import type { Store, TaskRow } from "./store.ts";
import { parseTimeText } from "./time.ts";

export type ReminderInput = {
  /** 提醒内容 */
  text: string;
  /** "2026-12-05 09:00" / "+2h"（本机时区） */
  at: string;
  /** 迟到超过多少分钟就不再推送；默认 120 */
  graceMinutes?: number;
  /** 列表里显示的名称；默认 `提醒 <at>` */
  title?: string;
  /** 显式幂等键；默认用类型配置里的模板 */
  dedupe?: string;
};

/**
 * 登记前先确认「到点真的发得出去」。
 * 原先只在执行时判断，配置没开也会先入库，到点静默跳过一行 skipped——
 * 用户只会觉得「没收到」，任务状态还是 done。
 */
function assertRemindDeliverable(cfg: ResolvedConfig): void {
  const { notify } = cfg;
  if (!notify.enabled) {
    throw new Error("通知总开关关闭（notify.enabled=false），提醒不会送达；先开通知再登记");
  }
  const evt = notify.events.remind;
  if (!evt?.enabled) {
    throw new Error(
      "notify.events.remind 未启用，提醒不会送达；"
      + "在 config.yaml 的 notify.events 下加 remind: { enabled: true, types: [remind] }",
    );
  }
  if (!evt.types.includes("*") && !evt.types.includes("remind")) {
    throw new Error(
      `notify.events.remind.types 不含 remind（当前：${evt.types.join(",") || "空"}），提醒不会送达`,
    );
  }
  if (notify.channels.length === 0) {
    throw new Error("notify.channels 为空，提醒没有可用渠道");
  }
}

/**
 * 登记一条一次性提醒：产 `remind` 任务，`run_at = at`。
 * 到点由 consumer 认领执行；CLI 与 HTTP API 共用这一处，避免两套口径。
 */
export function createReminder(
  cfg: ResolvedConfig,
  store: Store,
  input: ReminderInput,
): { task: TaskRow; deduped: boolean } {
  const type = typeOf(cfg, "remind");
  const text = input.text.trim();
  if (!text) throw new Error("提醒内容不能为空");
  const at = parseTimeText(input.at);
  assertRemindDeliverable(cfg);
  const payload = {
    text,
    at,
    graceMinutes: Math.max(0, Math.floor(input.graceMinutes ?? 120)),
  };
  const key = input.dedupe ?? (type.dedupe ? renderDedupe(type.dedupe, payload) : "");
  return store.produce({
    type: "remind",
    payload,
    title: (input.title ?? `提醒 ${at}`).slice(0, 80),
    dedupeKey: key,
    dedupeScope: type.dedupeScope,
    runAt: at,
    maxAttempts: type.maxAttempts,
  });
}
