/**
 * 假渠道：只打到日志，用来验证事件/策略/文案，不依赖任何外部账号。
 */

export const name = "console";

export async function send({ log, title, markdown }) {
  try {
    log?.(`[notify:console] ${title || ""}\n${markdown}`);
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
