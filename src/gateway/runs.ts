import type { Session } from "./session.ts";

export type RunJob = (signal: AbortSignal) => Promise<void>;

export type RunTicket = {
  /** 前面是否还有正在跑或排队的任务 */
  queued: boolean;
  /** 前面还有几条（含正在跑的那条） */
  ahead: number;
};

/**
 * 单会话运行队列：
 *  - 同会话串行，不同会话各有一条链，天然并行
 *  - /stop 通过 generation 让排队任务跳过，并 abort 正在跑的那条
 *  - 不引队列库，保持与上一轮 enqueue 相同的语义
 */
export class SessionRuns {
  private readonly global: AbortSignal;

  constructor(global: AbortSignal) {
    this.global = global;
  }

  run(session: Session, job: RunJob): RunTicket {
    const gen = session.generation;
    const running = session.current !== undefined;
    const queuedBefore = session.pending;
    session.pending++;

    const exec = async (): Promise<void> => {
      // /stop 已经把 pending 清零，旧 generation 的排队任务不能再减
      if (gen !== session.generation) return;
      session.pending--;
      if (this.global.aborted) return;

      const ac = new AbortController();
      session.current = ac;
      const signal = AbortSignal.any([this.global, ac.signal]);
      try {
        await job(signal);
      } finally {
        if (session.current === ac) session.current = undefined;
      }
    };

    const next = session.chain.then(exec, exec).catch(() => {
      // 错误由 job 内部记录；这里只防止未处理的 rejection
    });
    session.chain = next;

    return {
      queued: running || queuedBefore > 0,
      ahead: queuedBefore + (running ? 1 : 0),
    };
  }

  stop(session: Session): { running: boolean; cleared: number } {
    const running = session.current !== undefined;
    const cleared = session.pending;
    session.generation++;
    session.current?.abort();
    session.pending = 0;
    return { running, cleared };
  }
}
