/** 按 UTF-8 字节截断：企微单条上限 20480 字节，超了会整条失败，所以统一在出口处兜住 */
export function clampUtf8(text: string, maxBytes = 20000, suffix = "（内容过长已截断）"): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (used + n > budget) break;
    out += ch;
    used += n;
  }
  return out + suffix;
}

/** 日志里展示消息内容：脱敏换行 + 截断 */
export function preview(text: string, max = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 本机时区 YYYY-MM-DD HH:mm:ss，与 tasks.run_at 同格式；不引 store 以免把 sqlite 带进 gateway */
export function nowText(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
