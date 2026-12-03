import { formatTime } from "./store.ts";

/**
 * 时间入参 → 本机时区的 "YYYY-MM-DD HH:mm:ss"（与 tasks.run_at 同格式）。
 * 支持 "+30m" / "+2h" / "2026-12-05 09:00" / ISO。
 */
export function parseTimeText(raw: string): string {
  const rel = raw.match(/^\+(\d+)([smhd])$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2] === "s" ? 1 : rel[2] === "m" ? 60 : rel[2] === "h" ? 3600 : 86400;
    return formatTime(new Date(Date.now() + n * unit * 1000));
  }
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    const text = raw.replace("T", " ");
    return text.length === 16 ? `${text}:00` : text;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`时间格式看不懂：${raw}（支持 "2026-12-01 09:00" / "+30m" / ISO）`);
  }
  return formatTime(d);
}

/** "YYYY-MM-DD HH:mm:ss"（本机时区）→ 毫秒；非法返回 NaN */
export function timeMs(at: string): number {
  return new Date(at.replace(" ", "T")).getTime();
}
