/** 企微限流是「每会话 30 条/分钟」，所以桶按 chatId 建，不按进程 */
export type QuotaLane = "normal" | "control";

export type ChatQuotaOptions = {
  perMinute: number;
  /** 保留给收尾帧 / 错误提示 / 欢迎语，避免普通回复把关键帧堵住 */
  reserve?: number;
  windowMs?: number;
  now?: () => number;
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ChatQuota {
  readonly perMinute: number;
  readonly reserve: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(opts: ChatQuotaOptions) {
    this.perMinute = Math.max(2, Math.floor(opts.perMinute));
    const wanted = opts.reserve ?? Math.min(6, Math.floor(this.perMinute / 5));
    this.reserve = Math.min(this.perMinute - 1, Math.max(1, Math.floor(wanted)));
    this.windowMs = Math.max(1, opts.windowMs ?? 60_000);
    this.now = opts.now ?? Date.now;
  }

  capacity(lane: QuotaLane): number {
    return lane === "control" ? this.reserve : this.perMinute - this.reserve;
  }

  /** 拿一个令牌：返回 0 表示拿到了；>0 表示还需等待的毫秒数（不丢弃，只排队） */
  tryTake(chatId: string, lane: QuotaLane): number {
    const key = `${chatId}\u0000${lane}`;
    const now = this.now();
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length < this.capacity(lane)) {
      list.push(now);
      this.hits.set(key, list);
      return 0;
    }
    this.hits.set(key, list);
    const oldest = list[0] as number;
    return Math.max(1, oldest + this.windowMs - now);
  }

  async acquire(chatId: string, lane: QuotaLane): Promise<void> {
    for (;;) {
      const wait = this.tryTake(chatId, lane);
      if (wait <= 0) return;
      await sleep(wait);
    }
  }

  /** 已用条数（调试 / 日志用） */
  used(chatId: string, lane: QuotaLane): number {
    const list = this.hits.get(`${chatId}\u0000${lane}`) ?? [];
    const now = this.now();
    return list.filter((t) => t > now - this.windowMs).length;
  }
}
