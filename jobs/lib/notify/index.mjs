import * as wecom from "./channels/wecom.mjs";
import * as consoleChannel from "./channels/console.mjs";

/**
 * 通知三层里的「事件 → 策略 → 渠道」入口。
 *  sendEvent({ notify, type, event, title, markdown, log })
 *   - 总开关 / 事件开关 / 任务类型白名单 全部在策略层判断；
 *   - 渠道只负责发，失败返回 {ok:false,error}，由调用方决定是否算任务失败。
 */

const CHANNELS = {
  wecom,
  console: consoleChannel,
};

const EVENT_ALIAS = { failed_first: "failedFirst", failed_final: "failedFinal" };

export function eventEnabled(notify, event, type) {
  if (!notify?.enabled) return false;
  const evt = notify.events?.[event] ?? notify.events?.[EVENT_ALIAS[event]];
  if (!evt?.enabled) return false;
  const types = evt.types ?? [];
  return types.includes("*") || types.includes(type);
}

export async function sendEvent({ notify, type, event, title, markdown, log }) {
  if (!eventEnabled(notify, event, type)) {
    return { skipped: true, results: [] };
  }
  const wanted = (notify.channels ?? []).filter((c) => CHANNELS[c] !== undefined);
  if (wanted.length === 0) {
    return { skipped: false, results: [{ channel: "(none)", ok: false, error: "没有可用渠道" }] };
  }
  const results = [];
  for (const channel of wanted) {
    const impl = CHANNELS[channel];
    const r = await impl.send({ notify, title, markdown, log });
    results.push({ channel, ...r });
    if (!r.ok) log?.(`[notify] ${channel} 发送失败：${r.error}`);
  }
  return { skipped: false, results };
}

/** 单渠道发送（补发用）：渠道不存在返回失败，不抛 */
export async function sendToChannel(channel, { notify, title, markdown, log }) {
  const impl = CHANNELS[channel];
  if (!impl) return { ok: false, error: `未知渠道：${channel}` };
  return impl.send({ notify, title, markdown, log });
}
